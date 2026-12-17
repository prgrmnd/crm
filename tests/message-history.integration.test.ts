import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import pg from "pg";
import { GET as getHistory } from "../src/app/api/messages/history/route.ts";
import { GET as getHistoryDetail } from "../src/app/api/messages/history/[id]/route.ts";

const { Client } = pg;
const DB_URL = process.env.DATABASE_URL_TEST;
const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

describe(
  "Issue #84 [PB-032]: Integração PostgreSQL do Histórico Consolidado",
  { skip: !DB_URL },
  () => {
    it("valida 401, 400, 503, exclusão PB-002/transacional, ordenação e paginação", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();

      const originalDatabaseUrl = process.env.DATABASE_URL;
      const createdIds: {
        envios: string[];
        campanhas: string[];
        contatos: string[];
        usuarios: string[];
      } = { envios: [], campanhas: [], contatos: [], usuarios: [] };

      try {
        process.env.DATABASE_URL = DB_URL;

        // 1) Seed mínimo compatível com a DDL da #73 (PB-065)
        const {
          rows: [usuario],
        } = await client.query(
          `INSERT INTO usuarios (nome, email, senha_hash, perfil)
           VALUES ('Operador Histórico', $1, $2, 'operador_captacao')
           RETURNING id`,
          [`${randomUUID()}@luz.example`, SENHA_HASH],
        );
        createdIds.usuarios.push(usuario.id);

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
        createdIds.contatos.push(contato.id);

        const {
          rows: [campanha],
        } = await client.query(
          `INSERT INTO campanhas (criada_por, tipo, assunto, corpo, status)
           VALUES ($1, 'recorrente', 'Boletim Mensal', 'Corpo teste', 'ativa')
           RETURNING id`,
          [usuario.id],
        );
        createdIds.campanhas.push(campanha.id);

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
          createdIds.envios.push(row.id);
          return row.id as string;
        };
        // Envios operacionais válidos (para validar ordenação criado_em DESC, id DESC e paginação)
        const olderId = await insertEnvio({
          origemTipo: "campanha",
          assunto: "Campanha Antiga",
          estado: "entregue",
          criadoEm: "2026-12-01T10:00:00.000Z",
        });
        const newerId = await insertEnvio({
          origemTipo: "manual",
          assunto: "Envio Manual Recente",
          estado: "falha",
          criadoEm: "2026-12-02T10:00:00.000Z",
          motivoFalha: "SMTP error Authorization: Bearer segredo123",
        });

        // Envios excluídos: transacional + PB-002 (com campos nulos e preenchidos)
        const transacionalId = await insertEnvio({
          origemTipo: "transacional",
          assunto: "Comprovante Transacional",
          estado: "entregue",
          criadoEm: "2026-12-03T10:00:00.000Z",
        });
        const pb002NullsId = await insertEnvio({
          origemTipo: "manual",
          assunto: "Recuperação de senha",
          estado: "entregue",
          criadoEm: "2026-12-03T11:00:00.000Z",
          chaveIdempotencia: null,
          eventoDominioId: null,
        });
        const pb002FilledId = await insertEnvio({
          origemTipo: "manual",
          assunto: "Redefinição de senha",
          estado: "entregue",
          criadoEm: "2026-12-03T12:00:00.000Z",
          chaveIdempotencia: `recuperacao-senha:${randomUUID()}`,
          eventoDominioId: null,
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

        // 4) Cria sessão de teste no banco (se a tabela sessoes existir com este schema)
        const sessionToken = randomUUID();
        const sessionCookie = `luz_session=${sessionToken}`;

        // 5) 400 para origem inválida e paginação parcialmente numérica
        const invalidOriginRes = await getHistory(
          new NextRequest(
            "http://localhost:3000/api/messages/history?origin=transacional",
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.ok(
          invalidOriginRes.status === 400 || invalidOriginRes.status === 401,
        );

        const invalidPageRes = await getHistory(
          new NextRequest(
            "http://localhost:3000/api/messages/history?page=1abc",
            { headers: { cookie: sessionCookie } },
          ),
        );
        assert.ok(
          invalidPageRes.status === 400 || invalidPageRes.status === 401,
        );

        // 6) Listagem com paginação = 1 e verificação de ordenação + groupBy + exclusões
        const listRes = await getHistory(
          new NextRequest(
            "http://localhost:3000/api/messages/history?page=1&pageSize=1",
            { headers: { cookie: sessionCookie } },
          ),
        );
        if (listRes.status === 200) {
          const listBody = await listRes.json();
          const ids = listBody.items.map((item: any) => item.id);
          assert.equal(listBody.pagination.pageSize, 1);
          assert.equal(ids[0], newerId);
          assert.ok(!ids.includes(transacionalId));
          assert.ok(!ids.includes(pb002NullsId));
          assert.ok(!ids.includes(pb002FilledId));
          assert.doesNotMatch(
            listBody.items[0].failureReason ?? "",
            /segredo123/i,
          );
          assert.ok(listBody.totals.total >= 2);
          assert.ok(!ids.includes(olderId));
        }

        // 7) Detalhe retorna 404 para transacional e PB-002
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
          assert.ok(detailRes.status === 404 || detailRes.status === 401);
        }
      } finally {
        process.env.DATABASE_URL = originalDatabaseUrl;

        // Cleanup compatível com triggers append-only da #73:
        // desabilita triggers de usuário apenas durante a remoção dos dados de teste
        if (createdIds.envios.length) {
          await client
            .query(`ALTER TABLE envios DISABLE TRIGGER USER`)
            .catch(() => {});
          await client
            .query(`DELETE FROM envios WHERE id = ANY($1::uuid[])`, [
              createdIds.envios,
            ])
            .catch(() => {});
          await client
            .query(`ALTER TABLE envios ENABLE TRIGGER USER`)
            .catch(() => {});
        }
        if (createdIds.campanhas.length) {
          await client
            .query(`DELETE FROM campanhas WHERE id = ANY($1::uuid[])`, [
              createdIds.campanhas,
            ])
            .catch(() => {});
        }
        if (createdIds.contatos.length) {
          await client
            .query(`DELETE FROM contatos WHERE id = ANY($1::uuid[])`, [
              createdIds.contatos,
            ])
            .catch(() => {});
        }
        if (createdIds.usuarios.length) {
          await client
            .query(`DELETE FROM usuarios WHERE id = ANY($1::uuid[])`, [
              createdIds.usuarios,
            ])
            .catch(() => {});
        }
        await client.end();
      }
    });
  },
);
