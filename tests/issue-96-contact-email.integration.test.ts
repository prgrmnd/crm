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

    it("cobre contrato HTTP (401, 503, 400 UUID, x-correlation-id, idempotência e 502) e bordas de opt-out (PB-058)", async () => {
      const client = new Client({ connectionString: DB_URL });
      await client.connect();

      const originalDatabaseUrl = process.env.DATABASE_URL;
      const originalEmailDriver = process.env.CRM_EMAIL_DRIVER;
      const originalApiUrl = process.env.CRM_EMAIL_API_URL;
      const originalApiKey = process.env.CRM_EMAIL_API_KEY;

      try {
        process.env.DATABASE_URL = DB_URL;
        process.env.CRM_EMAIL_DRIVER = "dev";

        const {
          rows: [usuario],
        } = await client.query(
          `INSERT INTO usuarios (nome, email, senha_hash, perfil)
           VALUES ('Operador Contrato 96', $1, $2, 'operador_captacao')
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

        const createContact = async (email: string | null) => {
          const {
            rows: [row],
          } = await client.query(
            `INSERT INTO contatos
               (tipo_pessoa, nome, email, origem_id, classificacao, etapa_captacao_id,
                responsavel_id, data_cadastro, criado_por)
             VALUES ('PF', 'Contato Borda', $1,
               (SELECT id FROM origens WHERE codigo = 'site'), 'inbound',
               (SELECT id FROM etapas_captacao WHERE ordem = 1), $2, CURRENT_TIMESTAMP, $2)
             RETURNING id`,
            [email, usuario.id],
          );
          return row.id as string;
        };

        const contactValidId = await createContact(`${randomUUID()}@luz.example`);
        const contactMotivoNullId = await createContact(
          `${randomUUID()}@luz.example`,
        );
        const contactFutureVigenteAteId = await createContact(
          `${randomUUID()}@luz.example`,
        );
        const contactSoftDeletedId = await createContact(
          `${randomUUID()}@luz.example`,
        );
        const contactConcurrentId = await createContact(
          `${randomUUID()}@luz.example`,
        );

        // 1) 401 sem sessão (mesmo sem DATABASE_URL) + x-correlation-id
        delete process.env.DATABASE_URL;
        const corr401 = randomUUID();
        const res401 = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-correlation-id": corr401,
            },
            body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(res401.status, 401);
        assert.equal(res401.headers.get("x-correlation-id"), corr401);

        // 2) 503 DATABASE_NOT_CONFIGURED com cookie e sem DATABASE_URL + x-correlation-id
        const corr503 = randomUUID();
        const res503 = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corr503,
            },
            body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(res503.status, 503);
        assert.equal(res503.headers.get("x-correlation-id"), corr503);
        const json503 = await res503.json();
        assert.equal(json503.code, "DATABASE_NOT_CONFIGURED");

        process.env.DATABASE_URL = DB_URL;

        // 3) 400 para UUID inválido + x-correlation-id
        const corrBadUuid = randomUUID();
        const resBadUuid = await postContactEmail(
          new NextRequest("http://localhost/api/contacts/nao-e-uuid/email", {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corrBadUuid,
            },
            body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
          }),
          { params: Promise.resolve({ id: "nao-e-uuid" }) },
        );
        assert.equal(resBadUuid.status, 400);
        assert.equal(resBadUuid.headers.get("x-correlation-id"), corrBadUuid);

        // 4) Idempotency-Key inválido (retorno direto de withIdempotency) + x-correlation-id
        const corrBadIdemp = randomUUID();
        const resBadIdemp = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corrBadIdemp,
              "idempotency-key": "chave-invalida",
            },
            body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(resBadIdemp.status, 400);
        assert.equal(resBadIdemp.headers.get("x-correlation-id"), corrBadIdemp);

        // 5) Replay e conflito de Idempotency-Key + x-correlation-id
        const idempKey = randomUUID();
        const corrFirst = randomUUID();
        const firstRes = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corrFirst,
              "idempotency-key": idempKey,
            },
            body: JSON.stringify({
              assunto: "Assunto Idempotente",
              mensagem: "Mensagem Idempotente",
            }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(firstRes.status, 201);
        assert.equal(firstRes.headers.get("x-correlation-id"), corrFirst);
        const firstJson = await firstRes.json();

        const replayRes = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": randomUUID(),
              "idempotency-key": idempKey,
            },
            body: JSON.stringify({
              assunto: "Assunto Idempotente",
              mensagem: "Mensagem Idempotente",
            }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(replayRes.status, 201);
        assert.equal(replayRes.headers.get("x-correlation-id"), corrFirst);
        const replayJson = await replayRes.json();
        assert.equal(replayJson.delivery.envioId, firstJson.delivery.envioId);

        const corrConflict = randomUUID();
        const conflictRes = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corrConflict,
              "idempotency-key": idempKey,
            },
            body: JSON.stringify({
              assunto: "Outro Assunto",
              mensagem: "Mensagem Idempotente",
            }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(conflictRes.status, 409);
        assert.equal(conflictRes.headers.get("x-correlation-id"), corrConflict);

        // 6) 502 quando provedor está mal configurado (sem vazar segredos)
        process.env.CRM_EMAIL_DRIVER = "api";
        delete process.env.CRM_EMAIL_API_URL;
        delete process.env.CRM_EMAIL_API_KEY;
        const corr502 = randomUUID();
        const res502 = await postContactEmail(
          new NextRequest(`http://localhost/api/contacts/${contactValidId}/email`, {
            method: "POST",
            headers: {
              cookie: sessionCookie,
              "content-type": "application/json",
              "x-correlation-id": corr502,
              "idempotency-key": randomUUID(),
            },
            body: JSON.stringify({ assunto: "Teste 502", mensagem: "Corpo" }),
          }),
          { params: Promise.resolve({ id: contactValidId }) },
        );
        assert.equal(res502.status, 502);
        assert.equal(res502.headers.get("x-correlation-id"), corr502);
        const json502 = await res502.json();
        assert.equal(json502.code, "EMAIL_CONFIG_INVALID");
        assert.doesNotMatch(json502.error, /CRM_EMAIL_API_KEY/i);
        process.env.CRM_EMAIL_DRIVER = "dev";

        // 7) Bordas PB-058: motivo IS NULL
        await client.query(
          `UPDATE preferencias_comunicacao
              SET vigente_ate = clock_timestamp()
            WHERE contato_id = $1 AND canal = 'email' AND vigente_ate IS NULL`,
          [contactMotivoNullId],
        );
        await client.query(
          `INSERT INTO preferencias_comunicacao
             (contato_id, canal, situacao, vigente_desde, motivo, autor_id)
           VALUES ($1, 'email', 'descadastrado', clock_timestamp(), NULL, $2)`,
          [contactMotivoNullId, usuario.id],
        );
        const resMotivoNull = await postContactEmail(
          new NextRequest(
            `http://localhost/api/contacts/${contactMotivoNullId}/email`,
            {
              method: "POST",
              headers: {
                cookie: sessionCookie,
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
            },
          ),
          { params: Promise.resolve({ id: contactMotivoNullId }) },
        );
        assert.equal(resMotivoNull.status, 409);
        assert.equal((await resMotivoNull.json()).code, "CONTACT_OPT_OUT");

        // 8) Bordas PB-058: vigente_ate > NOW()
        await client.query(
          `UPDATE preferencias_comunicacao
              SET vigente_ate = clock_timestamp()
            WHERE contato_id = $1 AND canal = 'email' AND vigente_ate IS NULL`,
          [contactFutureVigenteAteId],
        );
        await client.query(
          `INSERT INTO preferencias_comunicacao
             (contato_id, canal, situacao, vigente_desde, vigente_ate, motivo, autor_id)
           VALUES ($1, 'email', 'descadastrado', clock_timestamp(),
                   clock_timestamp() + INTERVAL '1 hour', 'Opt-out temporário', $2)`,
          [contactFutureVigenteAteId, usuario.id],
        );
        const resFutureAte = await postContactEmail(
          new NextRequest(
            `http://localhost/api/contacts/${contactFutureVigenteAteId}/email`,
            {
              method: "POST",
              headers: {
                cookie: sessionCookie,
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
            },
          ),
          { params: Promise.resolve({ id: contactFutureVigenteAteId }) },
        );
        assert.equal(resFutureAte.status, 409);
        assert.equal((await resFutureAte.json()).code, "CONTACT_OPT_OUT");

        // 9) Contato soft-deleted (excluido_em IS NOT NULL) -> 404
        await client.query(
          `UPDATE contatos SET excluido_em = NOW() WHERE id = $1`,
          [contactSoftDeletedId],
        );
        const corr404 = randomUUID();
        const resDeleted = await postContactEmail(
          new NextRequest(
            `http://localhost/api/contacts/${contactSoftDeletedId}/email`,
            {
              method: "POST",
              headers: {
                cookie: sessionCookie,
                "content-type": "application/json",
                "x-correlation-id": corr404,
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify({ assunto: "Oi", mensagem: "Teste" }),
            },
          ),
          { params: Promise.resolve({ id: contactSoftDeletedId }) },
        );
        assert.equal(resDeleted.status, 404);
        assert.equal(resDeleted.headers.get("x-correlation-id"), corr404);

        // 10) Concorrência / FOR SHARE: descadastro em transação aberta bloqueia
        //     a leitura FOR SHARE até o commit e então retorna 409 CONTACT_OPT_OUT.
        const lockClient = new Client({ connectionString: DB_URL });
        await lockClient.connect();
        try {
          await lockClient.query("BEGIN");
          await lockClient.query(
            `INSERT INTO respostas_contato (contato_id, autor_id, classificacao, conteudo)
             VALUES ($1, $2, 'descadastro', 'Remover meu e-mail')`,
            [contactConcurrentId, usuario.id],
          );

          const concurrentPromise = postContactEmail(
            new NextRequest(
              `http://localhost/api/contacts/${contactConcurrentId}/email`,
              {
                method: "POST",
                headers: {
                  cookie: sessionCookie,
                  "content-type": "application/json",
                  "idempotency-key": randomUUID(),
                },
                body: JSON.stringify({
                  assunto: "Concorrência",
                  mensagem: "Deve aguardar lock e recusar",
                }),
              },
            ),
            { params: Promise.resolve({ id: contactConcurrentId }) },
          );

          await new Promise((r) => setTimeout(r, 80));
          await lockClient.query("COMMIT");

          const concurrentRes = await concurrentPromise;
          assert.equal(concurrentRes.status, 409);
          assert.equal((await concurrentRes.json()).code, "CONTACT_OPT_OUT");
        } finally {
          await lockClient.query("ROLLBACK").catch(() => {});
          await lockClient.end();
        }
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
        if (originalApiUrl === undefined) {
          delete process.env.CRM_EMAIL_API_URL;
        } else {
          process.env.CRM_EMAIL_API_URL = originalApiUrl;
        }
        if (originalApiKey === undefined) {
          delete process.env.CRM_EMAIL_API_KEY;
        } else {
          process.env.CRM_EMAIL_API_KEY = originalApiKey;
        }
        await client.end();
      }
    });
  },
);
