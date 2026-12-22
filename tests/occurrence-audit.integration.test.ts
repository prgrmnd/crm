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

        const authedRequest = (url: string) =>
          new NextRequest(url, {
            headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
          });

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

        // 4. Falha (provedor)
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

        // 401 sem sessão
        const res401 = await getOccurrenceRecipients(
          new NextRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res401.status, 401);

        // 400 UUID inválido
        const res400Id = await getOccurrenceRecipients(
          authedRequest(
            "http://localhost/api/messages/occurrences/invalido/recipients",
          ),
          { params: Promise.resolve({ id: "invalido" }) },
        );
        assert.equal(res400Id.status, 400);

        // 400 estado inválido
        const res400Status = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=invalido`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res400Status.status, 400);

        // 404 ocorrência inexistente
        const missingId = randomUUID();
        const res404 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${missingId}/recipients`,
          ),
          { params: Promise.resolve({ id: missingId }) },
        );
        assert.equal(res404.status, 404);

        // 200 listagem completa + totals groupBy
        const resAll = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?page=1&pageSize=2`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resAll.status, 200);
        const bodyAll = await resAll.json();
        assert.equal(bodyAll.occurrence.id, ocorrencia.id);
        assert.deepEqual(bodyAll.totals, {
          total: 4,
          pendente: 0,
          aceito: 1,
          entregue: 1,
          bloqueado: 1,
          falha: 1,
        });
        assert.equal(bodyAll.pagination.total, 4);
        assert.equal(bodyAll.pagination.totalPages, 2);
        assert.equal(bodyAll.items.length, 2);

        // Página 2 com desempate determinístico (criado_em DESC, id DESC)
        const resPage2 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?page=2&pageSize=2`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resPage2.status, 200);
        const bodyPage2 = await resPage2.json();
        assert.equal(bodyPage2.items.length, 2);
        const combinedIds = [
          ...bodyAll.items.map((i: any) => i.id),
          ...bodyPage2.items.map((i: any) => i.id),
        ];
        assert.equal(new Set(combinedIds).size, 4);

        // Filtro por estado bloqueado + justificativa formal de opt-out
        const resBlocked = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=bloqueado`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resBlocked.status, 200);
        const bodyBlocked = await resBlocked.json();
        assert.equal(bodyBlocked.pagination.total, 1);
        assert.equal(bodyBlocked.totals.total, 4);
        assert.equal(bodyBlocked.items[0].status, "bloqueado");
        assert.equal(bodyBlocked.items[0].justificationType, "bloqueio");
        assert.match(
          bodyBlocked.items[0].formalJustification,
          /Opt-out vigente/i,
        );

        // Filtro por estado falha + justificativa formal do provedor
        const resFailed = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients?status=falha`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(resFailed.status, 200);
        const bodyFailed = await resFailed.json();
        assert.equal(bodyFailed.pagination.total, 1);
        assert.equal(bodyFailed.items[0].status, "falha");
        assert.equal(bodyFailed.items[0].providerErrorCode, "SMTP_550");
        assert.match(
          bodyFailed.items[0].formalJustification,
          /550 5\.1\.1 Mailbox does not exist \(código SMTP_550\)/,
        );

        // 503 quando DATABASE_URL não configurado
        delete process.env.DATABASE_URL;
        const res503 = await getOccurrenceRecipients(
          authedRequest(
            `http://localhost/api/messages/occurrences/${ocorrencia.id}/recipients`,
          ),
          { params: Promise.resolve({ id: ocorrencia.id }) },
        );
        assert.equal(res503.status, 503);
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
