import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { NextRequest } from "next/server";
import {
  ApiEmailProvider,
  buildPasswordRecoveryEmail,
  createEmailProviderFromEnv,
  DevEmailProvider,
  dispatchPasswordRecoveryEmail,
  EmailProviderError,
  maskEmailForLog,
  setEmailProviderForTests,
  SmtpEmailProvider,
  type EmailMessage,
  type EmailProvider,
  type PasswordRecoveryEnvioDb,
} from "../src/lib/email-provider.ts";
import {
  canTransitionDeliveryStatus,
  EmailWebhookError,
  getEmailDeliveryStore,
  InMemoryEmailDeliveryStore,
  PrismaEmailDeliveryStore,
  resetDevEmailDeliveryStore,
  sanitizeWebhookPayload,
  setEmailDeliveryStoreForTests,
  signCrmWebhookPayload,
  signSvixWebhookPayload,
  type PrismaEmailDeliveryClient,
} from "../src/lib/email-webhook-service.ts";
import { POST as webhookPost } from "../src/app/api/webhooks/email/route.ts";
import { POST as recoverPost } from "../src/app/api/auth/recuperar-senha/route.ts";
import { limparRateLimit } from "../src/lib/rate-limit.ts";

const originalWebhookSecret = process.env.CRM_EMAIL_WEBHOOK_SECRET;
const originalWebhookTolerance = process.env.CRM_EMAIL_WEBHOOK_TOLERANCE_SECONDS;

afterEach(() => {
  setEmailProviderForTests(null);
  setEmailDeliveryStoreForTests(null);
  resetDevEmailDeliveryStore();
  limparRateLimit();
  if (originalWebhookSecret === undefined) {
    delete process.env.CRM_EMAIL_WEBHOOK_SECRET;
  } else {
    process.env.CRM_EMAIL_WEBHOOK_SECRET = originalWebhookSecret;
  }
  if (originalWebhookTolerance === undefined) {
    delete process.env.CRM_EMAIL_WEBHOOK_TOLERANCE_SECONDS;
  } else {
    process.env.CRM_EMAIL_WEBHOOK_TOLERANCE_SECONDS = originalWebhookTolerance;
  }
});

describe("Issue #126 [INFRA-01]: Adaptador de e-mail configurável (dev, api, smtp)", () => {
  test("permite fallback dev apenas em development/test e bloqueia em production", async () => {
    const devProvider = createEmailProviderFromEnv({
      NODE_ENV: "development",
    });
    assert.equal(devProvider.driver, "dev");

    const testProvider = createEmailProviderFromEnv({
      NODE_ENV: "test",
      CRM_EMAIL_DRIVER: "dev",
    });
    assert.equal(testProvider.driver, "dev");

    assert.throws(
      () => createEmailProviderFromEnv({ NODE_ENV: "production" }),
      (err: unknown) =>
        err instanceof EmailProviderError &&
        err.code === "EMAIL_PROVIDER_NOT_CONFIGURED",
    );

    assert.throws(
      () =>
        createEmailProviderFromEnv({
          NODE_ENV: "production",
          CRM_EMAIL_DRIVER: "dev",
        }),
      (err: unknown) =>
        err instanceof EmailProviderError &&
        err.code === "EMAIL_PROVIDER_NOT_CONFIGURED",
    );
  });

  test("DevEmailProvider mascara e-mail e nunca vaza corpo ou token em logs", async () => {
    const logs: string[] = [];
    const captured: Array<{ to: string; text: string }> = [];
    const secretToken = randomBytes(32).toString("hex");

    const provider = new DevEmailProvider({
      logger: (line) => logs.push(line),
      sink: (rec) => captured.push({ to: rec.to, text: rec.text }),
    });

    const result = await provider.send({
      to: "marina@luz.example",
      subject: "Redefinição de senha",
      text: `Acesse https://crm.luz.org/#redefinir=${secretToken}`,
    });

    assert.equal(result.driver, "dev");
    assert.equal(result.simulated, true);
    assert.match(result.providerMessageId, /^dev-/);
    assert.equal(captured.length, 1);
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], new RegExp(secretToken));
    assert.doesNotMatch(logs[0], /marina@luz\.example/);
    assert.match(logs[0], /m\*\*\*@luz\.example/);
    assert.equal(maskEmailForLog("joao@luz.org"), "j***@luz.org");
  });

  test("rejeita header injection (CRLF) em destinatário, remetente e assunto", async () => {
    const provider = new DevEmailProvider({ logger: () => {} });
    await assert.rejects(
      () =>
        provider.send({
          to: "vitima@luz.example\r\nBcc: atacante@evil.test",
          subject: "Teste",
          text: "Olá",
        }),
      (err: unknown) =>
        err instanceof EmailProviderError && err.code === "INVALID_EMAIL_HEADER",
    );

    await assert.rejects(
      () =>
        provider.send({
          to: "vitima@luz.example",
          subject: "Assunto\nX-Injected: 1",
          text: "Olá",
        }),
      (err: unknown) =>
        err instanceof EmailProviderError && err.code === "INVALID_EMAIL_HEADER",
    );
  });

  test("ApiEmailProvider envia via HTTP, aplica retry em falha transitória (503) e não repete em 422", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const testApiKey = `mock-api-key-${randomBytes(12).toString("hex")}`;
    let attempt = 0;

    const provider = new ApiEmailProvider({
      apiUrl: "https://mail.luz.example/v1/emails",
      apiKey: testApiKey,
      from: "CRM Luz <no-reply@luz.example>",
      maxRetries: 2,
      retryDelayMs: 0,
      sleepImpl: async () => {},
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        attempt++;
        calls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "temporary outage" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "msg_api_001" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const result = await provider.send({
      to: "doador@luz.example",
      subject: "Boas-vindas",
      text: "Obrigado pelo apoio.",
      html: "<p>Obrigado pelo apoio.</p>",
      idempotencyKey: "idem-123",
      correlationId: "corr-456",
    });

    assert.equal(attempt, 2);
    assert.equal(result.driver, "api");
    assert.equal(result.simulated, false);
    assert.equal(result.providerMessageId, "msg_api_001");
    assert.equal(calls[0].headers.authorization, `Bearer ${testApiKey}`);
    assert.equal(calls[0].headers["idempotency-key"], "idem-123");
    assert.equal(calls[0].headers["x-correlation-id"], "corr-456");
    assert.deepEqual(calls[0].body.to, ["doador@luz.example"]);

    // Falha permanente (422) não deve repetir
    let permanentAttempts = 0;
    const failingProvider = new ApiEmailProvider({
      apiUrl: "https://mail.luz.example/v1/emails",
      apiKey: testApiKey,
      from: "CRM Luz <no-reply@luz.example>",
      maxRetries: 2,
      retryDelayMs: 0,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        permanentAttempts++;
        return new Response(JSON.stringify({ error: "invalid sender" }), {
          status: 422,
        });
      }) as typeof fetch,
    });

    await assert.rejects(
      () =>
        failingProvider.send({
          to: "doador@luz.example",
          subject: "Teste",
          text: "Corpo",
        }),
      (err: unknown) =>
        err instanceof EmailProviderError &&
        err.code === "EMAIL_PERMANENT_FAILURE" &&
        err.transient === false &&
        err.status === 422,
    );
    assert.equal(permanentAttempts, 1);

    // Falha transitória persistente (503) esgota retries e sinaliza transient=true
    let transientAttempts = 0;
    const outageProvider = new ApiEmailProvider({
      apiUrl: "https://mail.luz.example/v1/emails",
      apiKey: testApiKey,
      from: "CRM Luz <no-reply@luz.example>",
      maxRetries: 2,
      retryDelayMs: 0,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        transientAttempts++;
        return new Response("upstream down", { status: 503 });
      }) as typeof fetch,
    });

    await assert.rejects(
      () =>
        outageProvider.send({
          to: "doador@luz.example",
          subject: "Teste",
          text: "Corpo",
        }),
      (err: unknown) =>
        err instanceof EmailProviderError &&
        err.code === "EMAIL_TRANSIENT_FAILURE" &&
        err.transient === true &&
        err.status === 503,
    );
    assert.equal(transientAttempts, 3);
  });

  test("SmtpEmailProvider comunica via SMTP (AUTH PLAIN, DATA, dot-stuffing) e classifica erro 421 transitório", async () => {
    const receivedCommands: string[] = [];
    let receivedData = "";
    let mode: "ok" | "transient" = "ok";

    const server = net.createServer((socket) => {
      let inData = false;
      let buffer = "";
      socket.write("220 smtp.luz.local ESMTP ready\r\n");

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        if (inData) {
          const endIdx = buffer.indexOf("\r\n.\r\n");
          if (endIdx !== -1) {
            receivedData = buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            inData = false;
            socket.write("250 2.0.0 Ok: queued\r\n");
          }
          return;
        }
        while (true) {
          const idx = buffer.indexOf("\r\n");
          if (idx === -1) break;
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          receivedCommands.push(line);

          if (line.startsWith("EHLO ")) {
            socket.write("250-smtp.luz.local\r\n250 AUTH PLAIN\r\n");
          } else if (line.startsWith("AUTH PLAIN ")) {
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (line.startsWith("MAIL FROM:")) {
            if (mode === "transient") {
              socket.write("421 4.7.0 Temporary rate limit\r\n");
            } else {
              socket.write("250 2.1.0 Ok\r\n");
            }
          } else if (line.startsWith("RCPT TO:")) {
            socket.write("250 2.1.5 Ok\r\n");
          } else if (line === "DATA") {
            inData = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            break;
          } else if (line === "QUIT") {
            socket.write("221 2.0.0 Bye\r\n");
            socket.end();
          }
        }
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = server.address() as net.AddressInfo;

    try {
      const testSmtpPass = randomBytes(12).toString("hex");
      const smtp = new SmtpEmailProvider({
        host: "127.0.0.1",
        port,
        secure: false,
        requireTls: false,
        user: "crm-mailer",
        pass: testSmtpPass,
        from: "CRM Luz <no-reply@luz.example>",
        maxRetries: 1,
        retryDelayMs: 0,
        sleepImpl: async () => {},
      });

      const res = await smtp.send({
        to: "contato@luz.example",
        subject: "Confirmação institucional",
        text: "Linha 1\n.Linha com ponto inicial",
        html: "<p>Confirmação</p>",
      });

      assert.equal(res.driver, "smtp");
      assert.equal(res.simulated, false);
      assert.ok(res.providerMessageId.includes("@luz.example"));
      assert.ok(receivedCommands.some((c) => c.startsWith("AUTH PLAIN ")));
      assert.ok(receivedCommands.includes("MAIL FROM:<no-reply@luz.example>"));
      assert.ok(receivedCommands.includes("RCPT TO:<contato@luz.example>"));
      assert.match(receivedData, /Content-Type: multipart\/alternative/);

      // Testa classificação de erro transitório 421
      mode = "transient";
      await assert.rejects(
        () =>
          smtp.send({
            to: "contato@luz.example",
            subject: "Tentativa",
            text: "Corpo",
          }),
        (err: unknown) =>
          err instanceof EmailProviderError &&
          err.code === "EMAIL_TRANSIENT_FAILURE" &&
          err.transient === true &&
          err.status === 421,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Issue #126 [INFRA-01]: Ativação em PB-002 sem vazamento de token", () => {
  test("buildPasswordRecoveryEmail gera HTML institucional no estilo do CRM com escape seguro e logo HTTPS", () => {
    const httpsMessage = buildPasswordRecoveryEmail({
      recipientEmail: "operador@luz.example",
      recipientName: 'Ana <script>alert("x")</script>',
      resetUrl: "https://crm-serejodev.vercel.app/#redefinir=abc123",
      ttlMinutes: 15,
      correlationId: "corr-layout-1",
    });

    assert.ok(httpsMessage.html);
    assert.match(httpsMessage.html, /<!doctype html>/i);
    assert.match(httpsMessage.html, /#5b8c3e/);
    assert.match(httpsMessage.html, /#eaf0e2/);
    assert.match(httpsMessage.html, /#faf7f2/);
    assert.match(httpsMessage.html, /Luz da Esperança/);
    assert.match(httpsMessage.html, /Redefinir minha senha/);
    assert.match(
      httpsMessage.html,
      /https:\/\/crm-serejodev\.vercel\.app\/favicon\.png/,
    );
    assert.match(
      httpsMessage.html,
      /https:\/\/crm-serejodev\.vercel\.app\/#redefinir=abc123/,
    );
    assert.doesNotMatch(httpsMessage.html, /<script>/i);
    assert.match(httpsMessage.html, /&lt;script&gt;/);

    const localMessage = buildPasswordRecoveryEmail({
      recipientEmail: "operador@luz.example",
      recipientName: null,
      resetUrl: "http://127.0.0.1:3000/#redefinir=local123",
      ttlMinutes: 15,
      correlationId: "corr-layout-2",
    });

    assert.ok(localMessage.html);
    assert.doesNotMatch(localMessage.html, /<img /i);
    assert.match(localMessage.html, /Olá,/);
  });

  test("dispatchPasswordRecoveryEmail envia link #redefinir=<token> e trata falha transitória sem vazar token em logs", async () => {
    const sentMessages: EmailMessage[] = [];
    const errorLogs: string[] = [];
    const rawToken = randomBytes(32).toString("hex");
    const correlationId = randomUUID();

    const fakeOkProvider: EmailProvider = {
      driver: "api",
      async send(msg) {
        sentMessages.push(msg);
        return {
          driver: "api",
          providerMessageId: "msg_recovery_1",
          acceptedAt: new Date().toISOString(),
          simulated: false,
        };
      },
    };

    const okResult = await dispatchPasswordRecoveryEmail({
      recipientEmail: "operador@luz.example",
      recipientName: "Ana Paula",
      token: rawToken,
      ttlMinutes: 15,
      correlationId,
      env: { NODE_ENV: "production", CRM_APP_URL: "https://crm.luz.org/" },
      provider: fakeOkProvider,
      errorLogger: (line) => errorLogs.push(line),
    });

    assert.equal(okResult.dispatched, true);
    assert.equal(okResult.providerMessageId, "msg_recovery_1");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].to, "operador@luz.example");
    assert.equal(sentMessages[0].idempotencyKey, correlationId);
    assert.match(
      sentMessages[0].text,
      new RegExp(`https://crm\\.luz\\.org/#redefinir=${rawToken}`),
    );
    assert.equal(errorLogs.length, 0);

    // Falha transitória do provedor não lança exceção e nunca loga o token bruto
    const failingProvider: EmailProvider = {
      driver: "api",
      async send() {
        throw new EmailProviderError(
          "EMAIL_TRANSIENT_FAILURE",
          `Erro temporário ao enviar link https://crm.luz.org/#redefinir=${rawToken}`,
          { transient: true, status: 503 },
        );
      },
    };

    const failResult = await dispatchPasswordRecoveryEmail({
      recipientEmail: "operador@luz.example",
      recipientName: "Ana Paula",
      token: rawToken,
      ttlMinutes: 15,
      correlationId,
      env: { NODE_ENV: "production", CRM_APP_URL: "https://crm.luz.org" },
      provider: failingProvider,
      errorLogger: (line) => errorLogs.push(line),
    });

    assert.equal(failResult.dispatched, false);
    assert.equal(failResult.errorCode, "EMAIL_TRANSIENT_FAILURE");
    assert.equal(failResult.transient, true);
    assert.equal(errorLogs.length, 1);
    assert.doesNotMatch(errorLogs[0], new RegExp(rawToken));
    assert.match(errorLogs[0], new RegExp(correlationId));
  });

  test("dispatchPasswordRecoveryEmail persiste trilha sanitizada (origem_tipo=transacional) em envios e envio_tentativas", async () => {
    const rawToken = randomBytes(32).toString("hex");
    const correlationId = randomUUID();
    const recorded: {
      envios: Array<Record<string, unknown>>;
      tentativas: Array<Record<string, unknown>>;
      updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>;
    } = { envios: [], tentativas: [], updates: [] };

    const mockDb: PasswordRecoveryEnvioDb = {
      envio: {
        create: async ({ data }) => {
          recorded.envios.push(data as Record<string, unknown>);
          return { id: `envio-${recorded.envios.length}` };
        },
        updateMany: async (args) => {
          recorded.updates.push({
            where: args.where as Record<string, unknown>,
            data: args.data as Record<string, unknown>,
          });
          return { count: 1 };
        },
      },
      envioTentativa: {
        create: async ({ data }) => {
          recorded.tentativas.push(data as Record<string, unknown>);
          return data;
        },
      },
      async $transaction(fn) {
        return fn(mockDb);
      },
    };

    const okResult = await dispatchPasswordRecoveryEmail({
      recipientEmail: "Operador@Luz.Example",
      recipientName: "Ana Paula",
      token: rawToken,
      ttlMinutes: 15,
      correlationId,
      env: { NODE_ENV: "production", CRM_APP_URL: "https://crm.luz.org" },
      provider: {
        driver: "api",
        async send() {
          return {
            driver: "api",
            providerMessageId: "re_pb002_ok",
            acceptedAt: "2026-12-17T12:00:00.000Z",
            simulated: false,
          };
        },
      },
      db: mockDb,
      errorLogger: () => {},
    });

    assert.equal(okResult.dispatched, true);
    assert.equal(okResult.envioId, "envio-1");
    assert.equal(recorded.envios[0].origemTipo, "transacional");
    assert.equal(recorded.envios[0].chaveIdempotencia, `pb-002:${correlationId}`);
    assert.equal(recorded.envios[0].estado, "pendente");
    assert.equal(recorded.tentativas[0].numeroTentativa, 1);
    assert.equal(recorded.tentativas[0].resultado, "aceito");
    assert.deepEqual(recorded.updates[0].where, {
      id: "envio-1",
      estado: "pendente",
    });
    assert.equal(recorded.updates[0].data.estado, "aceito");
    assert.equal(recorded.updates[0].data.mensagemProvedorId, "re_pb002_ok");

    // Falha transitória também grava tentativa antes de finalizar como falha, sem vazar token
    const failCorrelation = randomUUID();
    const failResult = await dispatchPasswordRecoveryEmail({
      recipientEmail: "Operador@Luz.Example",
      recipientName: "Ana Paula",
      token: rawToken,
      ttlMinutes: 15,
      correlationId: failCorrelation,
      env: { NODE_ENV: "production", CRM_APP_URL: "https://crm.luz.org" },
      provider: {
        driver: "smtp",
        async send() {
          throw new EmailProviderError(
            "EMAIL_TRANSIENT_FAILURE",
            `Falha SMTP com link secreto https://crm.luz.org/#redefinir=${rawToken}`,
            { transient: true, status: 421 },
          );
        },
      },
      db: mockDb,
      errorLogger: () => {},
    });

    assert.equal(failResult.dispatched, false);
    assert.equal(failResult.envioId, "envio-2");
    assert.equal(recorded.tentativas[1].resultado, "falha_transitoria");
    assert.equal(recorded.updates[1].data.estado, "falha");
    assert.equal(recorded.updates[1].data.codigoErroProvedor, "EMAIL_TRANSIENT_FAILURE");
    assert.doesNotMatch(JSON.stringify(recorded), new RegExp(rawToken));
    assert.doesNotMatch(JSON.stringify(recorded), /#redefinir=/);
  });

  test(
    "POST /api/auth/recuperar-senha mantém 200 neutro em falha transitória e nunca grava token em auditoria/logs",
    { skip: !process.env.DATABASE_URL_TEST },
    async () => {
      const { getPrismaClient } = await import("../src/lib/prisma.ts");
      const prisma = getPrismaClient();
      const email = `infra01-${randomUUID()}@luz.example`;
      const hash =
        "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";
      const usuario = await prisma.usuario.create({
        data: {
          nome: "Teste INFRA-01",
          email,
          senhaHash: hash,
          perfil: "operador_captacao",
          ativo: true,
        },
      });

      const capturedTokens: string[] = [];
      const consoleOutputs: string[] = [];
      const origError = console.error;
      const origLog = console.log;
      const origInfo = console.info;
      console.error = (...args: unknown[]) => consoleOutputs.push(args.join(" "));
      console.log = (...args: unknown[]) => consoleOutputs.push(args.join(" "));
      console.info = (...args: unknown[]) => consoleOutputs.push(args.join(" "));

      try {
        setEmailProviderForTests({
          driver: "api",
          async send(msg) {
            const match = msg.text.match(/#redefinir=([0-9a-f]{64})/);
            if (match) capturedTokens.push(match[1]);
            throw new EmailProviderError(
              "EMAIL_TRANSIENT_FAILURE",
              "Provedor temporariamente indisponível",
              { transient: true, status: 503 },
            );
          },
        });

        const req = new NextRequest("http://localhost/api/auth/recuperar-senha", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": "10.9.9.1",
          },
          body: JSON.stringify({ email }),
        });

        const res = await recoverPost(req);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(
          body.message,
          "Se o e-mail estiver cadastrado, você receberá as instruções.",
        );
        assert.equal(capturedTokens.length, 1);

        const rawToken = capturedTokens[0];
        for (const line of consoleOutputs) {
          assert.doesNotMatch(line, new RegExp(rawToken));
        }

        const audits = await prisma.eventoAuditoria.findMany({
          where: { entidadeId: usuario.id },
        });
        assert.ok(audits.length >= 1);
        assert.doesNotMatch(JSON.stringify(audits), new RegExp(rawToken));
      } finally {
        console.error = origError;
        console.log = origLog;
        console.info = origInfo;
        await prisma.usuario.update({
          where: { id: usuario.id },
          data: { ativo: false },
        });
      }
    },
  );
});

describe("Issue #126 [INFRA-01]: Webhook assinado e deduplicação idempotente", () => {
  // Gerado dinamicamente em runtime no formato Svix/Standard Webhooks para não
  // commitar nenhum literal com aparência de credencial no repositório.
  const SECRET = ["whsec", randomBytes(24).toString("base64")].join("_");

  function signedCrmRequest(body: unknown, secret = SECRET, ts?: number): NextRequest {
    const rawBody = typeof body === "string" ? body : JSON.stringify(body);
    const { timestamp, signature } = signCrmWebhookPayload(rawBody, secret, ts);
    return new NextRequest("http://localhost/api/webhooks/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-crm-webhook-timestamp": timestamp,
        "x-crm-webhook-signature": signature,
      },
      body: rawBody,
    });
  }

  test("valida assinatura HMAC-SHA256, atualiza estados (aceito -> entregue -> falha) e deduplica reenvios", async () => {
    process.env.CRM_EMAIL_WEBHOOK_SECRET = SECRET;
    const store = new InMemoryEmailDeliveryStore();
    setEmailDeliveryStoreForTests(store);

    // 1. Evento aceito
    const acceptedRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_001",
        providerMessageId: "msg_abc",
        status: "sent",
        recipient: "maria@luz.example",
      }),
    );
    assert.equal(acceptedRes.status, 200);
    const acceptedBody = await acceptedRes.json();
    assert.equal(acceptedBody.ok, true);
    assert.equal(acceptedBody.deduplicated, false);
    assert.equal(acceptedBody.applied, true);
    assert.equal(acceptedBody.currentStatus, "aceito");

    // 2. Reentrega duplicada do mesmo eventId -> idempotente (deduplicated=true)
    const duplicateRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_001",
        providerMessageId: "msg_abc",
        status: "sent",
        recipient: "maria@luz.example",
      }),
    );
    assert.equal(duplicateRes.status, 200);
    const duplicateBody = await duplicateRes.json();
    assert.equal(duplicateBody.deduplicated, true);
    assert.equal(duplicateBody.applied, false);
    assert.equal(duplicateBody.currentStatus, "aceito");
    assert.deepEqual(store.getRecord("msg_abc")?.eventIds, ["evt_001"]);

    // 3. Transição aceito -> entregue
    const deliveredRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_002",
        providerMessageId: "msg_abc",
        status: "delivered",
      }),
    );
    assert.equal(deliveredRes.status, 200);
    const deliveredBody = await deliveredRes.json();
    assert.equal(deliveredBody.deduplicated, false);
    assert.equal(deliveredBody.applied, true);
    assert.equal(deliveredBody.previousStatus, "aceito");
    assert.equal(deliveredBody.currentStatus, "entregue");

    // 4. Evento fora de ordem (entregue -> aceito) não regride estado
    const outOfOrderRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_003",
        providerMessageId: "msg_abc",
        status: "accepted",
      }),
    );
    assert.equal(outOfOrderRes.status, 200);
    const outOfOrderBody = await outOfOrderRes.json();
    assert.equal(outOfOrderBody.deduplicated, false);
    assert.equal(outOfOrderBody.applied, false);
    assert.equal(outOfOrderBody.currentStatus, "entregue");

    // 5. Estado final `entregue` é imutável na DDL PB-065 (#73)
    const lateBounceRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_004",
        providerMessageId: "msg_abc",
        status: "bounced",
        reason: "550 5.1.1 Mailbox unavailable",
      }),
    );
    assert.equal(lateBounceRes.status, 200);
    const lateBounceBody = await lateBounceRes.json();
    assert.equal(lateBounceBody.applied, false);
    assert.equal(lateBounceBody.currentStatus, "entregue");
    assert.equal(canTransitionDeliveryStatus("entregue", "falha"), false);

    // 6. Transição válida `aceito -> falha` registra motivo e bloqueia regressão
    await webhookPost(
      signedCrmRequest({
        eventId: "evt_005",
        providerMessageId: "msg_bounce",
        status: "accepted",
      }),
    );
    const bounceRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_006",
        providerMessageId: "msg_bounce",
        status: "bounced",
        reason: "550 5.1.1 Mailbox unavailable",
      }),
    );
    assert.equal(bounceRes.status, 200);
    const bounceBody = await bounceRes.json();
    assert.equal(bounceBody.applied, true);
    assert.equal(bounceBody.previousStatus, "aceito");
    assert.equal(bounceBody.currentStatus, "falha");
    assert.equal(
      store.getRecord("msg_bounce")?.reason,
      "550 5.1.1 Mailbox unavailable",
    );
    assert.equal(canTransitionDeliveryStatus("falha", "entregue"), false);
  });

  test("aceita formato de webhook Svix/Resend assinado (svix-id/svix-timestamp/svix-signature)", async () => {
    process.env.CRM_EMAIL_WEBHOOK_SECRET = SECRET;
    const store = new InMemoryEmailDeliveryStore();
    setEmailDeliveryStoreForTests(store);

    const rawBody = JSON.stringify({
      type: "email.delivered",
      created_at: "2026-12-16T18:00:00.000Z",
      data: {
        email_id: "re_msg_999",
        to: ["doador@luz.example"],
      },
    });
    const signed = signSvixWebhookPayload(rawBody, SECRET, "msg_svix_01");
    const req = new NextRequest("http://localhost/api/webhooks/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": signed.svixId,
        "svix-timestamp": signed.svixTimestamp,
        "svix-signature": signed.svixSignature,
      },
      body: rawBody,
    });

    const res = await webhookPost(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.eventId, "msg_svix_01");
    assert.equal(body.providerMessageId, "re_msg_999");
    assert.equal(body.currentStatus, "entregue");
  });

  test("rejeita assinatura ausente, adulterada, timestamp expirado (401), segredo ausente (503) e payload inválido (400)", async () => {
    // Segredo não configurado -> 503
    delete process.env.CRM_EMAIL_WEBHOOK_SECRET;
    const unconfigured = await webhookPost(
      new NextRequest("http://localhost/api/webhooks/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ eventId: "e1", providerMessageId: "m1", status: "sent" }),
      }),
    );
    assert.equal(unconfigured.status, 503);

    process.env.CRM_EMAIL_WEBHOOK_SECRET = SECRET;

    // Sem cabeçalhos de assinatura -> 401
    const unsigned = await webhookPost(
      new NextRequest("http://localhost/api/webhooks/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ eventId: "e1", providerMessageId: "m1", status: "sent" }),
      }),
    );
    assert.equal(unsigned.status, 401);

    // Assinatura com segredo errado -> 401
    const wrongSig = await webhookPost(
      signedCrmRequest(
        { eventId: "e1", providerMessageId: "m1", status: "sent" },
        randomBytes(16).toString("hex"),
      ),
    );
    assert.equal(wrongSig.status, 401);

    // Timestamp expirado (replay attack) -> 401
    const staleTs = Math.floor(Date.now() / 1000) - 900;
    const staleReq = await webhookPost(
      signedCrmRequest(
        { eventId: "e1", providerMessageId: "m1", status: "sent" },
        SECRET,
        staleTs,
      ),
    );
    assert.equal(staleReq.status, 401);

    // Payload assinado com status desconhecido -> 400
    const badEvent = await webhookPost(
      signedCrmRequest({
        eventId: "e2",
        providerMessageId: "m2",
        status: "evento_desconhecido",
      }),
    );
    assert.equal(badEvent.status, 400);

    // Em produção sem DATABASE_URL, fail-closed (503); com DATABASE_URL, usa PrismaEmailDeliveryStore
    assert.throws(
      () => getEmailDeliveryStore({ NODE_ENV: "production" }),
      (err: unknown) =>
        err instanceof EmailWebhookError &&
        err.code === "HUB_ENVIOS_NOT_CONFIGURED" &&
        err.status === 503,
    );
    const prodStore = getEmailDeliveryStore({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/crm",
    });
    assert.ok(prodStore instanceof PrismaEmailDeliveryStore);
  });

  test("PrismaEmailDeliveryStore persiste em envios/envio_webhooks, sanitiza payload, deduplica P2002 e respeita triggers PB-065", async () => {
    const webhooks = new Map<
      string,
      {
        provedor: string;
        chaveDeduplicacao: string;
        envioId: string | null;
        estadoMapeado: string | null;
        situacaoProcessamento: string;
        payload: Record<string, unknown>;
      }
    >();
    const envios = new Map<
      string,
      {
        id: string;
        estado: string;
        provedor: string | null;
        mensagemProvedorId: string | null;
        aceitoEm: Date | null;
        entregueEm: Date | null;
        falhouEm: Date | null;
        motivoFalha: string | null;
        codigoErroProvedor: string | null;
      }
    >();

    const aceitoAt = new Date("2026-12-17T15:00:00.000Z");
    envios.set("envio-1", {
      id: "envio-1",
      estado: "aceito",
      provedor: "api",
      mensagemProvedorId: "re_msg_1",
      aceitoEm: aceitoAt,
      entregueEm: null,
      falhouEm: null,
      motivoFalha: null,
      codigoErroProvedor: null,
    });
    envios.set("envio-2", {
      id: "envio-2",
      estado: "aceito",
      provedor: "api",
      mensagemProvedorId: "re_msg_2",
      aceitoEm: aceitoAt,
      entregueEm: null,
      falhouEm: null,
      motivoFalha: null,
      codigoErroProvedor: null,
    });

    let simulateRaceP2002 = false;
    let raceFindSkipped = false;
    const mockClient: PrismaEmailDeliveryClient = {
      envioWebhook: {
        async findUnique({ where }) {
          if (simulateRaceP2002 && !raceFindSkipped) {
            raceFindSkipped = true;
            return null;
          }
          const key = `${where.provedor_chaveDeduplicacao.provedor}:${where.provedor_chaveDeduplicacao.chaveDeduplicacao}`;
          const row = webhooks.get(key);
          if (!row) return null;
          const envio = row.envioId ? envios.get(row.envioId) ?? null : null;
          return {
            envioId: row.envioId,
            estadoMapeado: row.estadoMapeado,
            envio: envio ? { id: envio.id, estado: envio.estado } : null,
          };
        },
        async create({ data }) {
          const key = `${data.provedor}:${data.chaveDeduplicacao}`;
          if (simulateRaceP2002 || webhooks.has(key)) {
            throw Object.assign(new Error("Unique constraint failed"), {
              code: "P2002",
            });
          }
          webhooks.set(key, {
            provedor: data.provedor,
            chaveDeduplicacao: data.chaveDeduplicacao,
            envioId: data.envioId ?? null,
            estadoMapeado: data.estadoMapeado ?? null,
            situacaoProcessamento: data.situacaoProcessamento ?? "recebido",
            payload: (data.payload ?? {}) as Record<string, unknown>,
          });
          return data;
        },
      },
      envio: {
        async findFirst({ where }) {
          for (const row of envios.values()) {
            if (where.id && row.id !== where.id) continue;
            if (where.provedor && row.provedor !== where.provedor) continue;
            if (
              where.mensagemProvedorId &&
              row.mensagemProvedorId !== where.mensagemProvedorId
            ) {
              continue;
            }
            return row;
          }
          return null;
        },
        async updateMany({ where, data }) {
          let count = 0;
          for (const row of envios.values()) {
            if (where.id && row.id !== where.id) continue;
            if (where.estado && row.estado !== where.estado) continue;
            if (typeof data.estado === "string") row.estado = data.estado;
            if (data.entregueEm instanceof Date) row.entregueEm = data.entregueEm;
            if (data.falhouEm instanceof Date) row.falhouEm = data.falhouEm;
            if (typeof data.motivoFalha === "string")
              row.motivoFalha = data.motivoFalha;
            if (typeof data.codigoErroProvedor === "string")
              row.codigoErroProvedor = data.codigoErroProvedor;
            count++;
          }
          return { count };
        },
      },
      async $transaction(fn) {
        return fn(mockClient);
      },
    };

    const store = new PrismaEmailDeliveryStore(mockClient);
    process.env.CRM_EMAIL_WEBHOOK_SECRET = SECRET;
    setEmailDeliveryStoreForTests(store);

    // 1. Transição aceito -> entregue com clock skew (ocorridoEm < aceitoEm) e payload com chave sensível
    const deliveredRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_prisma_1",
        provider: "resend",
        providerMessageId: "re_msg_1",
        status: "email.delivered",
        occurredAt: "2026-12-17T14:59:00.000Z",
        recipient: "doador@luz.example",
        token: "segredo-que-deve-ser-removido",
        nested: { authorization: "Bearer xyz", ok: true },
      }),
    );
    assert.equal(deliveredRes.status, 200);
    const deliveredBody = await deliveredRes.json();
    assert.equal(deliveredBody.applied, true);
    assert.equal(deliveredBody.envioId, "envio-1");
    assert.equal(deliveredBody.previousStatus, "aceito");
    assert.equal(deliveredBody.currentStatus, "entregue");
    assert.equal(envios.get("envio-1")?.estado, "entregue");
    // Clamp garante entregue_em >= aceito_em (CHECK envios_estado_consistente)
    assert.equal(
      envios.get("envio-1")?.entregueEm?.toISOString(),
      aceitoAt.toISOString(),
    );
    const savedWh = webhooks.get("resend:evt_prisma_1");
    assert.equal(savedWh?.situacaoProcessamento, "aplicado");
    assert.equal("token" in (savedWh?.payload ?? {}), false);
    assert.deepEqual(savedWh?.payload.nested, { ok: true });

    // 2. Reentrega concorrente simulando P2002 -> deduplicada sem erro 500/25P02
    simulateRaceP2002 = true;
    const dupRaceRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_prisma_1",
        provider: "resend",
        providerMessageId: "re_msg_1",
        status: "email.delivered",
      }),
    );
    simulateRaceP2002 = false;
    assert.equal(dupRaceRes.status, 200);
    const dupRaceBody = await dupRaceRes.json();
    assert.equal(dupRaceBody.deduplicated, true);
    assert.equal(dupRaceBody.applied, false);
    assert.equal(dupRaceBody.currentStatus, "entregue");

    // 3. Evento tardio para envio já entregue -> ignorado sem mutar envio final
    const lateRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_prisma_2",
        provider: "resend",
        providerMessageId: "re_msg_1",
        status: "bounced",
      }),
    );
    assert.equal(lateRes.status, 200);
    const lateBody = await lateRes.json();
    assert.equal(lateBody.applied, false);
    assert.equal(lateBody.currentStatus, "entregue");
    assert.equal(
      webhooks.get("resend:evt_prisma_2")?.situacaoProcessamento,
      "ignorado",
    );

    // 4. Transição aceito -> falha sem motivo usa fallback seguro + errorCode
    const failRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_prisma_3",
        provider: "resend",
        providerMessageId: "re_msg_2",
        status: "bounced",
        errorCode: "SMTP_550",
      }),
    );
    assert.equal(failRes.status, 200);
    assert.equal(envios.get("envio-2")?.estado, "falha");
    assert.equal(envios.get("envio-2")?.codigoErroProvedor, "SMTP_550");
    assert.ok(envios.get("envio-2")?.motivoFalha);

    // 5. Mensagem desconhecida -> gravada como ignorado com envioId=null
    const unknownRes = await webhookPost(
      signedCrmRequest({
        eventId: "evt_prisma_4",
        provider: "resend",
        providerMessageId: "re_msg_desconhecida",
        status: "delivered",
      }),
    );
    assert.equal(unknownRes.status, 200);
    const unknownBody = await unknownRes.json();
    assert.equal(unknownBody.applied, false);
    assert.equal(unknownBody.envioId, null);
    assert.equal(
      webhooks.get("resend:evt_prisma_4")?.situacaoProcessamento,
      "ignorado",
    );

    // Sanitização recursiva direta
    assert.deepEqual(
      sanitizeWebhookPayload({
        event: "delivered",
        password: "x",
        deep: { secretKey: "y", ok: 1 },
      }),
      { event: "delivered", deep: { ok: 1 } },
    );
  });

  test(
    "integração PostgreSQL (PB-065/#73): webhook assinado atualiza envios e deduplica no banco real",
    { skip: !process.env.DATABASE_URL_TEST },
    async () => {
      const { getPrismaClient } = await import("../src/lib/prisma.ts");
      const prisma = getPrismaClient();
      const providerMessageId = `infra126-pg-${randomUUID()}`;
      const eventDelivered = `evt-pg-del-${randomUUID()}`;
      const eventLate = `evt-pg-late-${randomUUID()}`;

      const envio = await prisma.envio.create({
        data: {
          origemTipo: "transacional",
          canal: "email",
          emailDestino: `infra126-wh-${randomUUID()}@luz.example`,
          assunto: "Teste webhook INFRA-01",
          estado: "aceito",
          provedor: "api",
          mensagemProvedorId: providerMessageId,
          aceitoEm: new Date(),
          chaveIdempotencia: `pb-002:${randomUUID()}`,
        },
      });

      process.env.CRM_EMAIL_WEBHOOK_SECRET = SECRET;
      setEmailDeliveryStoreForTests(
        new PrismaEmailDeliveryStore(
          prisma as unknown as PrismaEmailDeliveryClient,
        ),
      );

      // 1. Entrega aplicada
      const res1 = await webhookPost(
        signedCrmRequest({
          eventId: eventDelivered,
          provider: "resend",
          providerMessageId,
          status: "email.delivered",
          token: "nao-deve-violar-check-sanitizado",
        }),
      );
      assert.equal(res1.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.applied, true);
      assert.equal(body1.envioId, envio.id);
      assert.equal(body1.currentStatus, "entregue");

      // 2. Reentrega idempotente
      const res2 = await webhookPost(
        signedCrmRequest({
          eventId: eventDelivered,
          provider: "resend",
          providerMessageId,
          status: "email.delivered",
        }),
      );
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.equal(body2.deduplicated, true);
      assert.equal(body2.applied, false);

      // 3. Evento tardio após estado final não dispara 55000 e fica ignorado
      const res3 = await webhookPost(
        signedCrmRequest({
          eventId: eventLate,
          provider: "resend",
          providerMessageId,
          status: "bounced",
        }),
      );
      assert.equal(res3.status, 200);
      const body3 = await res3.json();
      assert.equal(body3.applied, false);
      assert.equal(body3.currentStatus, "entregue");

      const updated = await prisma.envio.findUniqueOrThrow({
        where: { id: envio.id },
      });
      assert.equal(updated.estado, "entregue");
      assert.ok(updated.entregueEm);
    },
  );
});
