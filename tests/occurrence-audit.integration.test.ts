import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import pg from "pg";
import { GET as getOccurrenceRecipients } from "../src/app/api/messages/occurrences/[id]/recipients/route.ts";

const { Client } = pg;
const DB_URL = process.env.DATABASE_URL_TEST;
const SESSION_COOKIE = "luz_crm_session";
const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

describe(
  "Issue #85 [PB-033]: Integração PostgreSQL da Auditoria da Ocorrência por Destinatário",
  { skip: !DB_URL },
  () => {
    it("valida 401, 400, 404, 503, estados individuais, justificativas formais, filtros, paginação e groupBy", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();

      const originalDatabaseUrl = process.env.DATABASE_URL;
      const runTag = `pb033-${randomUUID().slice(0, 8)}`;
      const contentHash = createHash("sha256").update(runTag).digest("hex");

      try {
        process.env.DATABASE_URL = DB_URL;

        const {
          rows: [usuario],
        } = await client.query(
          `INSERT INTO usuarios (nome, email, senha_hash, perfil)
           VALUES ('Auditor Ocorrência', $1, $2, 'operador_captacao')
           RETURNING id`,
          [`${randomUUID()}@luz.example`, SENHA_HASH],
        );

        const sessionToken = randomBytes(32).toString("base64url");
        const tokenHash = createHash("sha256")
          .update(sessionToken)
          .digest("hex");
        await client.query(
          `INSERT INTO sessoes (usuario_id, token_hash, expira_em)
           VALUES ($1, $2, NOW() + INTERVAL '30 minutes')`,
          [usuario.id, tokenHash],
        );

        const authedRequest = (url: string, correlationId?: string) =>
          new NextRequest(url, {
            headers: {
              cookie: `${SESSION_COOKIE}=${sessionToken}`,
              ...(correlationId ? { "x-correlation-id": correlationId } : {}),
            },
          });

        const assertCorrelationAndNoStore = (
          res: Response,
          expectedCorrelationId?: string,
        ) => {
          const cid = res.headers.get("x-correlation-id");
          assert.ok(cid, "Header x-correlation-id deve estar presente");
          if (expectedCorrelationId) {
            assert.equal(cid, expectedCorrelationId);
          }
          assert.equal(res.headers.get("cache-control"), "no-store");
        };

        const {
          rows: [campanha],
        } = await client.query(
          `INSERT INTO campanhas (criada_por, tipo, assunto, corpo, status)
           VALUES ($1, 'unica', $2, 'Corpo de teste auditoria', 'ativa')
           RETURNING id`,
          [usuario.id, `Campanha Auditoria ${runTag}`],
        );

        const {
          rows: [versao],
        } = await client.query(
          `INSERT INTO campanha_versoes (
             campanha_id, numero_versao, assunto, corpo, status,
             congelada_em, congelada_por, hash_conteudo, hash_destinatarios,
             total_destinatarios, criada_por
           )
           VALUES ($1, 1, $2, 'Corpo de teste auditoria', 'ativa', NOW(), $3, $4, $4, 4, $3)
           RETURNING id`,
          [
            campanha.id,
            `Campanha Auditoria ${runTag}`,
            usuario.id,
            contentHash,
          ],
        );

        const {
          rows: [agenda],
        } = await client.query(
          `INSERT INTO campanha_agendas (
             campanha_id, versao_id, tipo_agenda, fuso_horario,
             agendado_para, proxima_execucao_em, status, criada_por
           )
           VALUES ($1, $2, 'unico', 'America/Sao_Paulo', NOW(), NOW(), 'ativa', $3)
           RETURNING id`,
          [campanha.id, versao.id, usuario.id],
        );

        const {
          rows: [ocorrencia],
        } = await client.query(
          `INSERT INTO campanha_ocorrencias (
             agenda_id, campanha_id, versao_id, competencia_local,
             agendada_para, status, executada_em, tentativas
           )
           VALUES ($1, $2, $3, '2026-12-21 11:00', NOW(), 'executada', NOW(), 1)
           RETURNING id`,
          [agenda.id, campanha.id, versao.id],
        );
        const baseTs = new Date("2026-12-21T14:00:00.000Z");

        // 1. Entregue
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             provedor, mensagem_provedor_id, total_tentativas, aceito_em, entregue_em
           )
           VALUES ($1, 'campanha', 'email', $2, $3, $4, $5, $6, 'Carla Entregue', $7, 'entregue',
                   'resend', $8, 1, $1, $9)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `carla-${runTag}@luz.example`,
            `Campanha Auditoria ${runTag}`,
            `msg-ent-${runTag}`,
            new Date(baseTs.getTime() + 60_000),
          ],
        );

        // 2. Aceito
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             provedor, mensagem_provedor_id, total_tentativas, aceito_em
           )
           VALUES ($1, 'campanha', 'email', $2, $3, $4, $5, $6, 'Diego Aceito', $7, 'aceito',
                   'resend', $8, 1, $1)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `diego-${runTag}@luz.example`,
            `Campanha Auditoria ${runTag}`,
            `msg-ace-${runTag}`,
          ],
        );

        // 3. Bloqueado (opt_out)
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             motivo_bloqueio, bloqueado_em
           )
           VALUES ($1, 'campanha', 'email', $2, $3, $4, $5, $6, 'Elena OptOut', $7, 'bloqueado',
                   'opt_out', $1)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `elena-${runTag}@luz.example`,
            `Campanha Auditoria ${runTag}`,
          ],
        );

        // 4. Falha (provedor sem segredo)
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             provedor, motivo_falha, codigo_erro_provedor, total_tentativas, falhou_em
           )
           VALUES ($1, 'campanha', 'email', $2, $3, $4, $5, $6, 'Fabio Falha', $7, 'falha',
                   'resend', '550 5.1.1 Mailbox does not exist', 'SMTP_550', 2, $1)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `fabio-${runTag}@luz.example`,
            `Campanha Auditoria ${runTag}`,
          ],
        );

        // 5. Falha com segredos do provedor (sanitização + bloqueio de oráculo em q)
        const secretFailureText =
          "HTTP 401 Bearer secret_tok_999 x-api-key re_live_abc12345 SG.def456.ghi789 sk_live_xyz999 smtps://mailer:superpass99@smtp.luz.example:465";
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             provedor, motivo_falha, codigo_erro_provedor, total_tentativas, falhou_em
           )
           VALUES ($1, 'campanha', 'email', $2, $3, $4, $5, $6, 'Gabriel Segredo', $7, 'falha',
                   'resend', $8, 'PROVIDER_AUTH', 1, $1)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `gabriel-${runTag}@luz.example`,
            `Campanha Auditoria ${runTag}`,
            secretFailureText,
          ],
        );

        // 6 e 7. Mensagens PB-002 vinculadas à mesma ocorrência — devem ser excluídas via SQL NULL-safe
        await client.query(
          `INSERT INTO envios (
             criado_em, origem_tipo, canal, campanha_id, versao_id, ocorrencia_id,
             solicitado_por, email_destino, nome_destino, assunto, estado,
             chave_idempotencia, total_tentativas
           )
           VALUES
             ($1, 'transacional', 'email', $2, $3, $4, $5, $6, 'Reset Transacional', 'Recuperação de senha', 'entregue', $7, 1),
             ($1, 'campanha', 'email', $2, $3, $4, $5, $8, 'Reset Campanha', 'Redefinição de senha', 'bloqueado', $9, 0)`,
          [
            baseTs,
            campanha.id,
            versao.id,
            ocorrencia.id,
            usuario.id,
            `pb002-trans-${runTag}@luz.example`,
            `pb-002-trans-${runTag}`,
            `pb002-camp-${runTag}@luz.example`,
            `pb-002-camp-${runTag}`,
          ],
        );

        // 401 sem cookie de sessão (com x-correlation-id e cache-control: no-store)
        const cid401 = randomUUID();
        const res401 = await getOccurrenceRecipients(
          new NextRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
            { headers: { "x-correlation-id": cid401 } },
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res401.status, 401);
        assertCorrelationAndNoStore(res401, cid401);

        // 401 com cookie inválido (via requireSession) também devolve x-correlation-id e no-store
        const cid401Invalid = randomUUID();
        const res401Invalid = await getOccurrenceRecipients(
          new NextRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
            {
              headers: {
                cookie: `${SESSION_COOKIE}=sessao-invalida`,
                "x-correlation-id": cid401Invalid,
              },
            },
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res401Invalid.status, 401);
        assertCorrelationAndNoStore(res401Invalid, cid401Invalid);

        // 400 UUID inválido
        const cid400Id = randomUUID();
        const res400Id = await getOccurrenceRecipients(
          authedRequest(
            "http://localhost/api/messages/occurrences/invalido/recipients",
            cid400Id,
          ),
          { params: Promise.resolve({ id: "invalido" }) },
        );
        assert.equal(res400Id.status, 400);
        assertCorrelationAndNoStore(res400Id, cid400Id);

        // 400 estado inválido
        const cid400Status = randomUUID();
        const res400Status = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=invalido`,
            cid400Status,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res400Status.status, 400);
        assertCorrelationAndNoStore(res400Status, cid400Status);

        // 404 ocorrência inexistente
        const missingId = randomUUID();
        const cid404 = randomUUID();
        const res404 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${missingId}/recipients`,
            cid404,
          ),
          { params: Promise.resolve({ id: missingId }) },
        );
        assert.equal(res404.status, 404);
        assertCorrelationAndNoStore(res404, cid404);

        // 200 listagem completa + totals groupBy (PB-002 excluído via SQL NULL-safe)
        const cid200 = randomUUID();
        const resAll = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?page=1&pageSize=2`,
            cid200,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resAll.status, 200);
        assertCorrelationAndNoStore(resAll, cid200);
        const bodyAll = await resAll.json();
        assert.equal(bodyAll.occurrence.id, ocorrencia.id);
        assert.deepEqual(bodyAll.totals, {
          total: 5,
          pendente: 0,
          aceito: 1,
          entregue: 1,
          bloqueado: 1,
          falha: 2,
        });
        assert.equal(bodyAll.pagination.total, 5);
        assert.equal(bodyAll.pagination.totalPages, 3);
        assert.equal(bodyAll.items.length, 2);

        // Páginas 2 e 3 com desempate determinístico (criado_em DESC, id DESC) e sem PB-002
        const resPage2 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?page=2&pageSize=2`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resPage2.status, 200);
        assertCorrelationAndNoStore(resPage2);
        const bodyPage2 = await resPage2.json();
        assert.equal(bodyPage2.items.length, 2);

        const resPage3 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?page=3&pageSize=2`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resPage3.status, 200);
        assertCorrelationAndNoStore(resPage3);
        const bodyPage3 = await resPage3.json();
        assert.equal(bodyPage3.items.length, 1);

        const allItems = [
          ...bodyAll.items,
          ...bodyPage2.items,
          ...bodyPage3.items,
        ];
        assert.equal(new Set(allItems.map((i: any) => i.id)).size, 5);
        assert.ok(
          allItems.every(
            (i: any) => !String(i.recipientEmail).startsWith("pb002-"),
          ),
          "Nenhum envio PB-002 deve aparecer na auditoria",
        );

        // Filtro por estado bloqueado + justificativa formal de opt-out
        const resBlocked = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=bloqueado`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resBlocked.status, 200);
        assertCorrelationAndNoStore(resBlocked);
        const bodyBlocked = await resBlocked.json();
        assert.equal(bodyBlocked.pagination.total, 1);
        assert.equal(bodyBlocked.totals.total, 5);
        assert.equal(bodyBlocked.items[0].status, "bloqueado");
        assert.equal(bodyBlocked.items[0].justificationType, "bloqueio");
        assert.match(
          bodyBlocked.items[0].formalJustification,
          /Opt-out vigente/i,
        );

        // Filtro por estado falha + justificativa formal do provedor + redação dos novos padrões de segredos
        const resFailed = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=falha`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resFailed.status, 200);
        assertCorrelationAndNoStore(resFailed);
        const bodyFailed = await resFailed.json();
        assert.equal(bodyFailed.pagination.total, 2);

        const fabioItem = bodyFailed.items.find((i: any) =>
          String(i.recipientEmail).startsWith(`fabio-${runTag}`),
        );
        assert.ok(fabioItem);
        assert.equal(fabioItem.status, "falha");
        assert.equal(fabioItem.providerErrorCode, "SMTP_550");
        assert.match(
          fabioItem.formalJustification,
          /550 5\.1\.1 Mailbox does not exist \(código SMTP_550\)/,
        );

        const gabrielItem = bodyFailed.items.find((i: any) =>
          String(i.recipientEmail).startsWith(`gabriel-${runTag}`),
        );
        assert.ok(gabrielItem);
        assert.equal(gabrielItem.failureReason, "Detalhe omitido por segurança.");
        assert.match(
          gabrielItem.formalJustification,
          /Detalhe omitido por segurança\./,
        );
        assert.doesNotMatch(
          JSON.stringify(gabrielItem),
          /secret_tok_999|re_live_abc12345|SG\.def456|sk_live_xyz999|superpass99/,
        );

        // Busca q sem oráculo no PostgreSQL real
        for (const secretProbe of [
          "secret_tok_999",
          "re_live_abc12345",
          "SG.def456",
          "sk_live_xyz999",
          "superpass99",
        ]) {
          const resOracle = await getOccurrenceRecipients(
            authedRequest(
              `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?q=${encodeURIComponent(secretProbe)}`,
            ),
            { params: Promise.resolve({ id: ocorrencia.id }) },
          );
          assert.equal(resOracle.status, 200);
          assertCorrelationAndNoStore(resOracle);
          const bodyOracle = await resOracle.json();
          assert.equal(
            bodyOracle.items.length,
            0,
            `Busca q=${secretProbe} não pode atuar como oráculo`,
          );
          assert.equal(bodyOracle.totals.total, 0);
          assert.equal(bodyOracle.pagination.total, 0);
        }

        // Busca q por campo não sensível encontra o destinatário (inclusive falha pública)
        const resSafeQuery = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?q=Mailbox`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resSafeQuery.status, 200);
        assertCorrelationAndNoStore(resSafeQuery);
        const bodySafeQuery = await resSafeQuery.json();
        assert.equal(bodySafeQuery.items.length, 1);
        assert.equal(bodySafeQuery.totals.total, 1);
        assert.equal(
          bodySafeQuery.items[0].recipientEmail,
          `fabio-${runTag}@luz.example`,
        );

        // Ordem estrita 401 -> 503 quando DATABASE_URL não está configurado
        delete process.env.DATABASE_URL;

        // Sem cookie + sem DATABASE_URL -> 401 com x-correlation-id e cache-control: no-store
        const cid401NoDb = randomUUID();
        const res401NoDb = await getOccurrenceRecipients(
          new NextRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
            { headers: { "x-correlation-id": cid401NoDb } },
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res401NoDb.status, 401);
        assertCorrelationAndNoStore(res401NoDb, cid401NoDb);

        // Com cookie + sem DATABASE_URL -> 503 DATABASE_NOT_CONFIGURED com x-correlation-id e cache-control: no-store
        const cid503 = randomUUID();
        const res503 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
            cid503,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res503.status, 503);
        assertCorrelationAndNoStore(res503, cid503);
        const body503 = await res503.json();
        assert.equal(body503.code, "DATABASE_NOT_CONFIGURED");
      } finally {
        if (originalDatabaseUrl === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = originalDatabaseUrl;
        }
        await client.end();
      }
    });
  },
);
