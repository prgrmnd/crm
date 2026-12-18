import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import pg from "pg";
import { GET as getHistory } from "../src/app/api/messages/history/route.ts";
import { GET as getHistoryDetail } from "../src/app/api/messages/history/[id]/route.ts";

const { Client } = pg;
const DB_URL = process.env.DATABASE_URL_TEST;
const SESSION_COOKIE = "luz_crm_session";
const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

describe(
  "Issue #84 [PB-032]: Integração PostgreSQL do Histórico Consolidado",
  { skip: !DB_URL },
  () => {
    it("valida 401, 400, 503, exclusão PB-002/transacional, ordenação, paginação e groupBy", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();

      const originalDatabaseUrl = process.env.DATABASE_URL;
      const runTag = `pb032-${randomUUID().slice(0, 8)}`;

      try {
        process.env.DATABASE_URL = DB_URL;

        // 1) Seed mínimo compatível com a DDL da #73 (PB-065) e triggers append-only
        const {
          rows: [usuario],
        } = await client.query(
          `INSERT INTO usuarios (nome, email, senha_hash, perfil)
           VALUES ('Operador Histórico', $1, $2, 'operador_captacao')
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
        const sessionCookie = `${SESSION_COOKIE}=${sessionToken}`;

        const {
          rows: [contato],
        } = await client.query(
          `INSERT INTO contatos
             (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
              responsavel_id, data_cadastro, criado_por)
           VALUES ('PF', 'Destinatário Teste', $1,
             (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
             (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
           RETURNING id, email`,
          [`${randomUUID()}@luz.example`, usuario.id],
        );

        const {
          rows: [campanha],
        } = await client.query(
          `INSERT INTO campanhas (criada_por, tipo, assunto, corpo, status)
           VALUES ($1, 'recorrente', $2, 'Corpo teste', 'ativa')
           RETURNING id`,
          [usuario.id, `Boletim Mensal ${runTag}`],
        );

        // Evento de domínio real para testar FK evento_dominio_id preenchido em PB-002
        const {
          rows: [eventoDominio],
        } = await client.query(
          `INSERT INTO eventos_dominio
             (tipo, agregado_tipo, agregado_id, contato_id, ator_tipo, ator_id, payload, correlacao_id)
           VALUES ('acesso.recuperacao_solicitada', 'usuario', $1, $2, 'usuario', $1, '{}'::jsonb, $3)
           RETURNING id`,
          [usuario.id, contato.id, randomUUID()],
        );

        const insertEnvio = async (params: {
          origemTipo: string;
          assunto: string;
          estado: string;
          criadoEm: string;
          chaveIdempotencia?: string | null;
          eventoDominioId?: string | null;
          motivoFalha?: string | null;
        }) => {
          const isEntregue = params.estado === "entregue";
          const isFalha = params.estado === "falha";
          const {
            rows: [row],
          } = await client.query(
            `INSERT INTO envios
               (origem_tipo, canal, estado, assunto, email_destino, contato_id,
                campanha_id, solicitado_por, criado_em, chave_idempotencia,
                evento_dominio_id, motivo_falha, provedor, mensagem_provedor_id,
                total_tentativas, aceito_em, entregue_em, falhou_em, ultima_tentativa_em)
             VALUES ($1, 'email', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING id`,
            [
              params.origemTipo,
              params.estado,
              params.assunto,
              contato.email,
              contato.id,
              params.origemTipo === "campanha" ? campanha.id : null,
              usuario.id,
              params.criadoEm,
              params.chaveIdempotencia ?? null,
              params.eventoDominioId ?? null,
              params.motivoFalha ?? null,
              isEntregue || isFalha ? "smtp" : null,
              isEntregue ? `msg-${randomUUID()}` : null,
              isEntregue || isFalha ? 1 : 0,
              isEntregue ? params.criadoEm : null,
              isEntregue ? params.criadoEm : null,
              isFalha ? params.criadoEm : null,
              isEntregue || isFalha ? params.criadoEm : null,
            ],
          );
          return row.id as string;
        };

        // Envios operacionais válidos com mesmo criado_em nos 2 mais recentes (testa desempate id DESC)
        const olderId = await insertEnvio({
          origemTipo: "campanha",
          assunto: `Campanha Antiga ${runTag}`,
          estado: "entregue",
          criadoEm: "2026-12-01T10:00:00.000Z",
        });
        const tieTimestamp = "2026-12-02T10:00:00.000Z";
        const tieIdA = await insertEnvio({
          origemTipo: "manual",
          assunto: `Envio Manual Empate A ${runTag}`,
          estado: "falha",
          criadoEm: tieTimestamp,
          motivoFalha: "SMTP error Authorization: Bearer segredo123",
        });
        const tieIdB = await insertEnvio({
          origemTipo: "manual",
          assunto: `Envio Manual Empate B ${runTag}`,
          estado: "entregue",
          criadoEm: tieTimestamp,
        });
        const [firstExpectedId, secondExpectedId] = [tieIdA, tieIdB].sort(
          (a, b) => b.localeCompare(a),
        );

        // Envios excluídos (mesmo runTag para provar que o groupBy os ignora)
        const transacionalId = await insertEnvio({
          origemTipo: "transacional",
          assunto: `Comprovante Transacional ${runTag}`,
          estado: "entregue",
          criadoEm: "2026-12-03T10:00:00.000Z",
        });
        const pb002NullsId = await insertEnvio({
          origemTipo: "manual",
          assunto: `Recuperação de senha ${runTag}`,
          estado: "entregue",
          criadoEm: "2026-12-03T11:00:00.000Z",
          chaveIdempotencia: null,
          eventoDominioId: null,
        });
        const pb002FilledId = await insertEnvio({
          origemTipo: "manual",
          assunto: `Redefinição de senha ${runTag}`,
          estado: "entregue",
          criadoEm: "2026-12-03T12:00:00.000Z",
          chaveIdempotencia: `recuperacao-senha:${randomUUID()}`,
          eventoDominioId: eventoDominio.id,
        });

        // 2) 401 sem sessão
        const unauthRes = await getHistory(
          new NextRequest("http://localhost:3000/api/messages/history"),
        );
        assert.equal(unauthRes.status, 401);

        // 3) 503 DATABASE_NOT_CONFIGURED quando DATABASE_URL está ausente
        delete process.env.DATABASE_URL;
        const noDbRes = await getHistory(
          new NextRequest("http://localhost:3000/api/messages/history"),
        );
        const noDbBody = await noDbRes.json();
        assert.equal(noDbRes.status, 503);
        assert.equal(noDbBody.code, "DATABASE_NOT_CONFIGURED");
        process.env.DATABASE_URL = DB_URL;

        // 4) 400 estrito para origem inválida e paginação parcialmente numérica
        const invalidOriginRes = await getHistory(
          new NextRequest(
            "http://localhost:3000/api/messages/history?origin=transacional",
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.equal(invalidOriginRes.status, 400);

        const invalidPageRes = await getHistory(
          new NextRequest(
            "http://localhost:3000/api/messages/history?page=1abc",
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.equal(invalidPageRes.status, 400);

        // 5) Página 1 (pageSize=1): desempate (criado_em DESC, id DESC) + groupBy exato
        const page1Res = await getHistory(
          new NextRequest(
            `http://localhost:3000/api/messages/history?q=${encodeURIComponent(runTag)}&page=1&pageSize=1`,
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.equal(page1Res.status, 200);
        const page1Body = await page1Res.json();
        assert.equal(page1Body.pagination.page, 1);
        assert.equal(page1Body.pagination.pageSize, 1);
        assert.equal(page1Body.pagination.total, 3);
        assert.equal(page1Body.pagination.totalPages, 3);
        assert.equal(page1Body.items.length, 1);
        assert.equal(page1Body.items[0].id, firstExpectedId);
        assert.deepEqual(page1Body.totals, {
          total: 3,
          pendente: 0,
          aceito: 0,
          entregue: 2,
          bloqueado: 0,
          falha: 1,
        });

        // 6) Página 2 (pageSize=1): próximo item no desempate
        const page2Res = await getHistory(
          new NextRequest(
            `http://localhost:3000/api/messages/history?q=${encodeURIComponent(runTag)}&page=2&pageSize=1`,
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.equal(page2Res.status, 200);
        const page2Body = await page2Res.json();
        assert.equal(page2Body.pagination.page, 2);
        assert.equal(page2Body.items.length, 1);
        assert.equal(page2Body.items[0].id, secondExpectedId);

        // 7) Detalhe 200 com sanitização de segredo no envio com falha
        const falhaDetailRes = await getHistoryDetail(
          new NextRequest(
            `http://localhost:3000/api/messages/history/${tieIdA}`,
            { headers: { cookie: sessionCookie } },
          ),
          { params: Promise.resolve({ id: tieIdA }) },
        );
        assert.equal(falhaDetailRes.status, 200);
        const falhaDetailBody = await falhaDetailRes.json();
        assert.doesNotMatch(
          falhaDetailBody.item.failureReason ?? "",
          /segredo123/i,
        );
        assert.ok(olderId !== tieIdA);

        // 8) Detalhe 404 estrito para transacional e PB-002 (com e sem evento_dominio_id)
        for (const excludedId of [
          transacionalId,
          pb002NullsId,
          pb002FilledId,
        ]) {
          const detailRes = await getHistoryDetail(
            new NextRequest(
              `http://localhost:3000/api/messages/history/${excludedId}`,
              { headers: { cookie: sessionCookie } },
            ),
            { params: Promise.resolve({ id: excludedId }) },
          );
          assert.equal(detailRes.status, 404);
        }
      } finally {
        process.env.DATABASE_URL = originalDatabaseUrl;
        await client.end();
      }
    });
  },
);
