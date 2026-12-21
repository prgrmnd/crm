import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server.js";
import pg from "pg";
import { POST as postContactEmail } from "../src/app/api/contacts/[id]/email/route.ts";
import { GET as getContact360 } from "../src/app/api/contacts/[id]/route.ts";
import { GET as getMessageHistory } from "../src/app/api/messages/history/route.ts";

const { Client } = pg;
const DB_URL = process.env.DATABASE_URL_TEST;
const SESSION_COOKIE = "luz_crm_session";
const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

describe(
  "Issue #96 [WBS 8.5]: Integração PostgreSQL do envio individual na Ficha 360°",
  { skip: !DB_URL },
  () => {
    it("persiste envio manual no Hub (PB-065), reflete na timeline da Ficha 360° e bloqueia opt-out", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();

      const originalDatabaseUrl = process.env.DATABASE_URL;
      const originalEmailDriver = process.env.CRM_EMAIL_DRIVER;

      try {
        process.env.DATABASE_URL = DB_URL;
        process.env.CRM_EMAIL_DRIVER = "dev";

        const {
          rows: [usuario],
        } = await client.query(
          `INSERT INTO usuarios (nome, email, senha_hash, perfil)
           VALUES ('Operador Ficha 360', $1, $2, 'operador_captacao')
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
          rows: [contatoElegivel],
        } = await client.query(
          `INSERT INTO contatos
             (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
              responsavel_id, data_cadastro, criado_por)
           VALUES ('PF', 'Contato Elegível', $1,
             (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
             (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
           RETURNING id, email`,
          [`${randomUUID()}@luz.example`, usuario.id],
        );

        const {
          rows: [contatoOptOut],
        } = await client.query(
          `INSERT INTO contatos
             (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
              responsavel_id, data_cadastro, criado_por)
           VALUES ('PF', 'Contato OptOut', $1,
             (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
             (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
           RETURNING id, email`,
          [`${randomUUID()}@luz.example`, usuario.id],
        );

        await client.query(
          `UPDATE preferencias_comunicacao
              SET vigente_ate = CURRENT_TIMESTAMP
            WHERE contato_id = $1 AND canal = 'email' AND vigente_ate IS NULL`,
          [contatoOptOut.id],
        );
        await client.query(
          `INSERT INTO preferencias_comunicacao
             (contato_id, canal, situacao, vigente_desde, motivo, autor_id)
           VALUES ($1, 'email', 'descadastrado', CURRENT_TIMESTAMP, 'Pedido do contato', $2)`,
          [contatoOptOut.id, usuario.id],
        );

        // 1) Envio individual para contato elegível
        const idempotencyKey = randomUUID();
        const sendReq = new NextRequest(
          `http://localhost/api/contacts/${contatoElegivel.id}/email`,
          {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "idempotency-key": idempotencyKey,
            },
            body: JSON.stringify({
              assunto: "Acompanhamento individual",
              mensagem: "Olá! Seguimos à disposição para conversar.",
            }),
          },
        );
        const sendRes = await postContactEmail(sendReq, {
          params: Promise.resolve({ id: contatoElegivel.id }),
        });
        assert.equal(sendRes.status, 201);
        const sendJson = await sendRes.json();
        assert.equal(sendJson.delivery.dispatched, true);
        assert.equal(sendJson.delivery.estado, "aceito");

        // Verifica registro em envios e envio_tentativas (PB-065)
        const { rows: enviosRows } = await client.query(
          `SELECT id, origem_tipo, canal, contato_id, estado, total_tentativas, assunto
             FROM envios WHERE id = $1`,
          [sendJson.delivery.envioId],
        );
        assert.equal(enviosRows.length, 1);
        assert.equal(enviosRows[0].origem_tipo, "manual");
        assert.equal(enviosRows[0].contato_id, contatoElegivel.id);
        assert.equal(enviosRows[0].estado, "aceito");
        assert.equal(enviosRows[0].total_tentativas, 1);

        // Verifica visibilidade no Hub Central de Envios (/api/messages/history)
        const hubReq = new NextRequest(
          "http://localhost/api/messages/history?origin=manual",
          { headers: { cookie: sessionCookie } },
        );
        const hubRes = await getMessageHistory(hubReq);
        assert.equal(hubRes.status, 200);
        const hubJson = await hubRes.json();
        assert.ok(
          hubJson.items.some((item: any) => item.id === sendJson.delivery.envioId),
        );

        // Verifica reflexão na linha do tempo da Ficha 360° (/api/contacts/:id)
        const profileReq = new NextRequest(
          `http://localhost/api/contacts/${contatoElegivel.id}`,
          { headers: { cookie: sessionCookie } },
        );
        const profileRes = await getContact360(profileReq, {
          params: Promise.resolve({ id: contatoElegivel.id }),
        });
        assert.equal(profileRes.status, 200);
        const profileJson = await profileRes.json();
        assert.ok(
          profileJson.contact.history.some(
            (ev: any) =>
              ev.action === "E-mail individual enviado" &&
              ev.details.includes("Acompanhamento individual"),
          ),
        );

        // 2) Recusa obrigatória para contato com opt-out ativo
        const optOutReq = new NextRequest(
          `http://localhost/api/contacts/${contatoOptOut.id}/email`,
          {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "idempotency-key": randomUUID(),
            },
            body: JSON.stringify({
              assunto: "Não deve enviar",
              mensagem: "Bloqueado por opt-out",
            }),
          },
        );
        const optOutRes = await postContactEmail(optOutReq, {
          params: Promise.resolve({ id: contatoOptOut.id }),
        });
        assert.equal(optOutRes.status, 409);
        const optOutJson = await optOutRes.json();
        assert.equal(optOutJson.code, "CONTACT_OPT_OUT");

        const { rows: blockedEnvios } = await client.query(
          `SELECT id FROM envios WHERE contato_id = $1`,
          [contatoOptOut.id],
        );
        assert.equal(blockedEnvios.length, 0);
      } finally {
        if (originalDatabaseUrl === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = originalDatabaseUrl;
        }
        if (originalEmailDriver === undefined) {
          delete process.env.CRM_EMAIL_DRIVER;
        } else {
          process.env.CRM_EMAIL_DRIVER = originalEmailDriver;
        }
        await client.end();
      }
    });
  },
);
