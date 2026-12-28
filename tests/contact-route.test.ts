import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { NextRequest } from "next/server";
import { GET as listContactsRoute, POST as createContactRoute } from "../src/app/api/contacts/route.ts";
import {
  GET as getContactRoute,
  PATCH as updateContactRoute,
  DELETE as deleteContactRoute,
  POST as legacyOptOutRoute,
} from "../src/app/api/contacts/[id]/route.ts";
import {
  GET as listInteractionsRoute,
  POST as createInteractionRoute,
} from "../src/app/api/contacts/[id]/interacoes/route.ts";
import {
  GET as listResponsesRoute,
  POST as createResponseRoute,
} from "../src/app/api/contacts/[id]/respostas/route.ts";
import { GET as listUsersRoute } from "../src/app/api/users/route.ts";
import {
  softDeleteContactInDatabase,
  ContactServiceError,
  STRICT_UUID_REGEX,
} from "../src/lib/contact-service.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

async function createSession(
  profile: "administrador" | "operador_captacao" = "administrador",
  nome = "Usuário Teste",
) {
  const prisma = getPrismaClient();
  const actorId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  await prisma.usuario.create({
    data: {
      id: actorId,
      nome,
      email: `${actorId}@luz.example`,
      senhaHash: SENHA_HASH,
      perfil: profile,
    },
  });
  await prisma.sessao.create({
    data: {
      usuarioId: actorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiraEm: new Date(Date.now() + 30 * 60 * 1000),
    },
  });
  return { actorId, token };
}

function makeRequest(
  url: string,
  method: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("POST /api/contacts — segurança sem banco (401 -> 503 DATABASE_NOT_CONFIGURED e x-correlation-id)", () => {
  test("retorna 401 antes de checar DATABASE_URL quando não há cookie de sessão e sempre anexa x-correlation-id", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const requestedCorrelationId = randomUUID();
      const unauthWithHeader = await createContactRoute(
        makeRequest(
          "http://localhost/api/contacts",
          "POST",
          undefined,
          { name: "Sem Sessão", email: "semsessao@luz.example", origin: "Site" },
          { "x-correlation-id": requestedCorrelationId },
        ),
      );
      assert.equal(unauthWithHeader.status, 401);
      assert.equal(
        unauthWithHeader.headers.get("x-correlation-id"),
        requestedCorrelationId,
      );

      const unauthAuto = await createContactRoute(
        makeRequest("http://localhost/api/contacts", "POST", undefined, {
          name: "Sem Sessão",
          email: "semsessao@luz.example",
          origin: "Site",
        }),
      );
      assert.equal(unauthAuto.status, 401);
      assert.match(
        unauthAuto.headers.get("x-correlation-id") ?? "",
        STRICT_UUID_REGEX,
      );
    } finally {
      if (previousDatabaseUrl !== undefined) {
        process.env.DATABASE_URL = previousDatabaseUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    }
  });

  test("retorna 503 DATABASE_NOT_CONFIGURED com x-correlation-id quando há cookie mas DATABASE_URL está ausente", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const correlationId = randomUUID();
      const fakeToken = randomBytes(32).toString("base64url");
      const res = await createContactRoute(
        makeRequest(
          "http://localhost/api/contacts",
          "POST",
          fakeToken,
          { name: "Sem Banco", email: "sembanco@luz.example", origin: "Site" },
          { "x-correlation-id": correlationId },
        ),
      );
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("x-correlation-id"), correlationId);
      const body = await res.json();
      assert.equal(body.code, "DATABASE_NOT_CONFIGURED");
    } finally {
      if (previousDatabaseUrl !== undefined) {
        process.env.DATABASE_URL = previousDatabaseUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    }
  });
});

describe(
  "Integração Sprint 1 → PostgreSQL (Contatos, Ficha 360°, Interações, Opt-out e Operadores)",
  { skip: !process.env.DATABASE_URL_TEST },
  () => {
    after(async () => {
      await getPrismaClient().$disconnect();
    });
  test("GET /api/users exige sessão e retorna operadores ativos do PostgreSQL", async () => {
    const unauth = await listUsersRoute(
      makeRequest("http://localhost/api/users", "GET"),
    );
    assert.equal(unauth.status, 401);

    const { actorId, token } = await createSession(
      "administrador",
      "Operadora Maria",
    );
    const res = await listUsersRoute(
      makeRequest("http://localhost/api/users?ativo=true", "GET", token),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.users));
    assert.ok(body.users.some((u: any) => u.id === actorId && u.name === "Operadora Maria"));
  });

  test("POST /api/contacts cria contato no PostgreSQL com idempotência, regra Inbound e bloqueio de duplicidade (409)", async () => {
    const unauth = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", undefined, {
        name: "Sem Sessão",
        email: "semsessao@luz.example",
        origin: "Site",
      }),
    );
    assert.equal(unauth.status, 401);

    const { actorId, token } = await createSession("administrador", "Admin Cadastro");

    // Site + Outbound deve ser rejeitado (400)
    const badInbound = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Regra Inbound",
        email: `inbound-${randomUUID()}@luz.example`,
        origin: "Site",
        funnel: "Outbound",
      }),
    );
    assert.equal(badInbound.status, 400);

    // Sem e-mail e sem telefone deve ser rejeitado (400)
    const noChannel = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Sem Meio",
        origin: "WhatsApp",
        funnel: "Outbound",
      }),
    );
    assert.equal(noChannel.status, 400);

    const email = `contato-${randomUUID()}@luz.example`;
    const idempotencyKey = randomUUID();
    const correlationId = randomUUID();
    const payload = {
      name: "Ana Esperança",
      type: "PF",
      email: `  ${email.toUpperCase()}  `,
      phone: "(86) 99988-7766",
      document: "529.982.247-25",
      origin: "Site",
      funnel: "Inbound",
      stage: 1,
    };

    const res1 = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, payload, {
        "idempotency-key": idempotencyKey,
        "x-correlation-id": correlationId,
      }),
    );
    assert.equal(res1.status, 201);
    assert.equal(res1.headers.get("x-correlation-id"), correlationId);
    const body1 = await res1.json();
    assert.equal(body1.contact.name, "Ana Esperança");
    assert.equal(body1.contact.email, email);
    assert.equal(body1.contact.phone, "86999887766");
    assert.equal(body1.contact.document, "52998224725");
    assert.equal(body1.contact.origin, "Site");
    assert.equal(body1.contact.funnel, "Inbound");
    assert.equal(body1.contact.stage, 1);
    assert.equal(body1.contact.owner, actorId);
    assert.equal(body1.contact.ownerName, "Admin Cadastro");
    assert.equal(body1.contact.version, 1);
    assert.equal(body1.contact.optOut, false);

    // Repetição com mesma Idempotency-Key devolve mesma resposta sem duplicar
    const resReplay = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, payload, {
        "idempotency-key": idempotencyKey,
      }),
    );
    assert.equal(resReplay.status, 201);
    const bodyReplay = await resReplay.json();
    assert.equal(bodyReplay.contact.id, body1.contact.id);

    // Duplicidade de e-mail com outra requisição retorna 409
    const dupEmail = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Duplicado Email",
        email,
        origin: "WhatsApp",
        funnel: "Outbound",
      }),
    );
    assert.equal(dupEmail.status, 409);

    // Duplicidade de documento retorna 409
    const dupDoc = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Duplicado Doc",
        email: `outro-${randomUUID()}@luz.example`,
        document: "52998224725",
        origin: "WhatsApp",
        funnel: "Outbound",
      }),
    );
    assert.equal(dupDoc.status, 409);

    // Verifica auditoria gravada no PostgreSQL
    const prisma = getPrismaClient();
    const audits = await prisma.eventoAuditoria.findMany({
      where: { correlacaoId: correlationId, contatoId: body1.contact.id },
    });
    assert.equal(audits.length, 2);
    assert.deepEqual(
      new Set(audits.map((audit) => audit.acao)),
      new Set(["Contato cadastrado", "captacao.pos_cadastro_sem_regra"]),
    );
  });

  test("POST /api/contacts executa triagem completa uma única vez e PATCH não reaplica", async () => {
    const prisma = getPrismaClient();
    const { actorId, token } = await createSession(
      "administrador",
      "Admin Triagem",
    );
    const fixedOwnerId = randomUUID();
    await prisma.usuario.create({
      data: {
        id: fixedOwnerId,
        nome: "Operador Triagem",
        email: `${fixedOwnerId}@luz.example`,
        senhaHash: SENHA_HASH,
        perfil: "operador_captacao",
      },
    });
    const originSuffix = randomUUID().replace(/-/g, "").slice(0, 12);
    const origin = await prisma.origem.findUniqueOrThrow({
      where: { codigo: "email" },
    });
    const targetStage = await prisma.etapaCaptacao.findFirstOrThrow({
      where: { ordem: 3 },
    });
    const list = await prisma.listaContato.create({
      data: {
        nome: `Lista Triagem ${originSuffix}`,
        categoria: "Triagem",
        criadoPorId: actorId,
      },
    });
    const rule = await prisma.postCadastroRegra.create({
      data: {
        nome: "Triagem completa",
        origemId: origin.id,
        classificacao: "inbound",
        etapaInicialId: targetStage.id,
        responsavelId: fixedOwnerId,
        listaId: list.id,
        tarefaTexto: "Apresentar as obras sociais",
        tarefaPrazoDias: 2,
        ativa: true,
        versao: 1,
      },
    });
    try {
      const idempotencyKey = randomUUID();
      const correlationId = randomUUID();
      const payload = {
        name: "Pessoa Triagem API",
        email: `triagem-${randomUUID()}@luz.example`,
        origin: origin.codigo,
        funnel: "Inbound",
        stage: 0,
      };

      const created = await createContactRoute(
        makeRequest("http://localhost/api/contacts", "POST", token, payload, {
          "idempotency-key": idempotencyKey,
          "x-correlation-id": correlationId,
        }),
      );
      assert.equal(created.status, 201);
      const body = await created.json();
      assert.equal(body.contact.stage, 2);
      assert.equal(body.contact.owner, fixedOwnerId);
      assert.equal(body.contact.ownerName, "Operador Triagem");
      assert.equal(body.contact.version, 2);

      const countEffects = () =>
        Promise.all([
          prisma.contatoEtapa.count({ where: { contatoId: body.contact.id } }),
          prisma.listaContatoVinculo.count({
            where: { contatoId: body.contact.id, removidoEm: null },
          }),
          prisma.tarefaOperacional.count({
            where: { contatoId: body.contact.id },
          }),
          prisma.postCadastroExecucao.count({
            where: { contatoId: body.contact.id },
          }),
          prisma.eventoDominio.count({ where: { contatoId: body.contact.id } }),
        ]);

      assert.deepEqual(await countEffects(), [1, 1, 1, 1, 1]);
      const [execution] = await prisma.postCadastroExecucao.findMany({
        where: { contatoId: body.contact.id },
      });
      const [task] = await prisma.tarefaOperacional.findMany({
        where: { contatoId: body.contact.id },
      });
      assert.equal(execution.regraId, rule.id);
      assert.equal(execution.correlacaoId, correlationId);
      assert.equal(
        task.chaveOrigem,
        `pos_cadastro:${body.contact.id}:${rule.id}:1:acompanhamento`,
      );

      const replay = await createContactRoute(
        makeRequest("http://localhost/api/contacts", "POST", token, payload, {
          "idempotency-key": idempotencyKey,
        }),
      );
      assert.equal(replay.status, 201);
      const replayed = await replay.json();
      assert.equal(replayed.contact.id, body.contact.id);
      assert.deepEqual(await countEffects(), [1, 1, 1, 1, 1]);

      const patched = await updateContactRoute(
        makeRequest(
          `http://localhost/api/contacts/${body.contact.id}`,
          "PATCH",
          token,
          {
            version: body.contact.version,
            name: "Pessoa Triagem API Editada",
          },
        ),
        { params: Promise.resolve({ id: body.contact.id }) },
      );
      assert.equal(patched.status, 200);
      assert.deepEqual(await countEffects(), [1, 1, 1, 1, 1]);
    } finally {
      await prisma.postCadastroRegra.update({
        where: { id: rule.id },
        data: { ativa: false },
      });
    }
  });

  test("POST /api/contacts retorna 409 de triagem e faz rollback integral (inclusive com Idempotency-Key) quando responsável está inativo", async () => {
    const prisma = getPrismaClient();
    const { actorId, token } = await createSession(
      "administrador",
      "Admin Triagem Inválida",
    );
    const inactiveOwnerId = randomUUID();
    await prisma.usuario.create({
      data: {
        id: inactiveOwnerId,
        nome: "Operador Inativo",
        email: `${inactiveOwnerId}@luz.example`,
        senhaHash: SENHA_HASH,
        perfil: "operador_captacao",
        ativo: false,
      },
    });
    const origin = await prisma.origem.findUniqueOrThrow({
      where: { codigo: "indicacao" },
    });
    const rule = await prisma.postCadastroRegra.create({
      data: {
        nome: "Triagem com responsável inativo",
        origemId: origin.id,
        classificacao: "outbound",
        responsavelId: inactiveOwnerId,
        ativa: true,
        versao: 1,
      },
    });
    const email = `triagem-invalida-${randomUUID()}@luz.example`;
    const idempotencyKey = randomUUID();
    const correlationId = randomUUID();
    const payload = {
      name: "Pessoa Triagem Inválida",
      email,
      origin: origin.codigo,
      funnel: "Outbound",
      stage: 0,
    };
    try {
      const response = await createContactRoute(
        makeRequest("http://localhost/api/contacts", "POST", token, payload, {
          "idempotency-key": idempotencyKey,
          "x-correlation-id": correlationId,
        }),
      );
      assert.equal(response.status, 409);
      assert.equal(response.headers.get("x-correlation-id"), correlationId);
      const body = await response.json();
      assert.equal(body.code, "TRIAGE_INVALID_OWNER");
      assert.equal(await prisma.contato.count({ where: { email } }), 0);
      assert.equal(
        await prisma.eventoAuditoria.count({
          where: { correlacaoId: correlationId },
        }),
        0,
      );
      assert.equal(
        await prisma.postCadastroExecucao.count({
          where: { correlacaoId: correlationId },
        }),
        0,
      );
      assert.equal(
        await prisma.eventoDominio.count({
          where: { correlacaoId: correlationId },
        }),
        0,
      );
      assert.equal(
        await prisma.requisicaoIdempotente.count({
          where: { usuarioId: actorId, chave: idempotencyKey },
        }),
        0,
      );

      // Após desativar a regra inválida, repetir a mesma Idempotency-Key deve
      // criar o contato normalmente (409 anterior não ficou cacheado).
      await prisma.postCadastroRegra.update({
        where: { id: rule.id },
        data: { ativa: false },
      });
      const retry = await createContactRoute(
        makeRequest("http://localhost/api/contacts", "POST", token, payload, {
          "idempotency-key": idempotencyKey,
          "x-correlation-id": correlationId,
        }),
      );
      assert.equal(retry.status, 201);
      assert.equal(retry.headers.get("x-correlation-id"), correlationId);
      assert.equal(await prisma.contato.count({ where: { email } }), 1);
    } finally {
      await prisma.postCadastroRegra.update({
        where: { id: rule.id },
        data: { ativa: false },
      });
    }
  });

  test("POST /api/contacts anexa x-correlation-id em erros de sessão, JSON inválido e retornos diretos de withIdempotency", async () => {
    const { token } = await createSession("administrador", "Admin Correlação");

    // 401 sessão inválida (cookie presente mas inexistente no banco)
    const badSessionCorr = randomUUID();
    const badSession = await createContactRoute(
      makeRequest(
        "http://localhost/api/contacts",
        "POST",
        randomBytes(32).toString("base64url"),
        { name: "Teste", email: "x@luz.example", origin: "Site" },
        { "x-correlation-id": badSessionCorr },
      ),
    );
    assert.equal(badSession.status, 401);
    assert.equal(badSession.headers.get("x-correlation-id"), badSessionCorr);

    // 400 payload JSON inválido
    const invalidJsonCorr = randomUUID();
    const invalidJson = await createContactRoute(
      new NextRequest("http://localhost/api/contacts", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          "content-type": "application/json",
          "x-correlation-id": invalidJsonCorr,
        },
        body: "{json-invalido",
      }),
    );
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.headers.get("x-correlation-id"), invalidJsonCorr);

    // 400 retorno direto de withIdempotency (Idempotency-Key inválida)
    const badKeyCorr = randomUUID();
    const badKey = await createContactRoute(
      makeRequest(
        "http://localhost/api/contacts",
        "POST",
        token,
        {
          name: "Chave Inválida",
          email: `chave-${randomUUID()}@luz.example`,
          origin: "Site",
          funnel: "Inbound",
        },
        {
          "idempotency-key": "nao-e-uuid",
          "x-correlation-id": badKeyCorr,
        },
      ),
    );
    assert.equal(badKey.status, 400);
    assert.equal(badKey.headers.get("x-correlation-id"), badKeyCorr);

    // 409 retorno direto de withIdempotency (mesma Idempotency-Key com outro payload)
    const sharedKey = randomUUID();
    const first = await createContactRoute(
      makeRequest(
        "http://localhost/api/contacts",
        "POST",
        token,
        {
          name: "Primeiro Payload",
          email: `idem-1-${randomUUID()}@luz.example`,
          origin: "Site",
          funnel: "Inbound",
        },
        { "idempotency-key": sharedKey },
      ),
    );
    assert.equal(first.status, 201);

    const conflictCorr = randomUUID();
    const conflictRes = await createContactRoute(
      makeRequest(
        "http://localhost/api/contacts",
        "POST",
        token,
        {
          name: "Segundo Payload Diferente",
          email: `idem-2-${randomUUID()}@luz.example`,
          origin: "Site",
          funnel: "Inbound",
        },
        {
          "idempotency-key": sharedKey,
          "x-correlation-id": conflictCorr,
        },
      ),
    );
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.headers.get("x-correlation-id"), conflictCorr);
  });

  test("PATCH /api/contacts/[id] aplica controle otimista (versao 409), preserva etapa e registra auditoria", async () => {
    const { token } = await createSession("administrador", "Admin Edição");
    const email = `editar-${randomUUID()}@luz.example`;

    const createdRes = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Contato Original",
        email,
        origin: "WhatsApp",
        funnel: "Outbound",
        stage: 2,
      }),
    );
    assert.equal(createdRes.status, 201);
    const { contact } = await createdRes.json();

    // Edição válida com version=1, tentando passar stage=0 (deve ser ignorado e preservar stage=2)
    const patchRes = await updateContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "PATCH", token, {
        version: 1,
        name: "Contato Atualizado",
        origin: "Indicação",
        funnel: "Inbound",
        stage: 0,
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.contact.name, "Contato Atualizado");
    assert.equal(patched.contact.origin, "Indicação");
    assert.equal(patched.contact.funnel, "Inbound");
    assert.equal(patched.contact.stage, 2, "Edição cadastral não pode alterar a etapa");
    assert.equal(patched.contact.version, 2);

    // Conflito de concorrência usando versão obsoleta (version=1) -> 409
    const stalePatch = await updateContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "PATCH", token, {
        version: 1,
        name: "Conflito",
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(stalePatch.status, 409);
  });

  test("POST /api/contacts/[id]/interacoes persiste interação imutável e valida data futura/resumo", async () => {
    const { actorId, token } = await createSession("operador_captacao", "Operador Interação");
    const createdRes = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Contato Interação",
        email: `interacao-${randomUUID()}@luz.example`,
        origin: "Evento",
        funnel: "Outbound",
      }),
    );
    const { contact } = await createdRes.json();

    // Data futura -> 400
    const futureRes = await createInteractionRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "POST", token, {
        canal: "Reunião presencial",
        ocorridoEm: new Date(Date.now() + 3600_000).toISOString(),
        resumo: "Tentativa futura",
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(futureRes.status, 400);

    // Resumo vazio -> 400
    const emptySummary = await createInteractionRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "POST", token, {
        canal: "telefone",
        ocorridoEm: new Date().toISOString(),
        resumo: "   ",
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(emptySummary.status, 400);

    // Resumo > 3000 chars -> 400
    const tooLong = await createInteractionRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "POST", token, {
        canal: "email",
        ocorridoEm: new Date().toISOString(),
        resumo: "x".repeat(3001),
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(tooLong.status, 400);

    // Criação válida com normalização de "Reunião presencial" -> "reuniao" e idempotência
    const key = randomUUID();
    const validPayload = {
      canal: "Reunião presencial",
      ocorridoEm: new Date(Date.now() - 60_000).toISOString(),
      resumo: "Conversa acolhedora sobre as obras sociais.",
    };
    const okRes = await createInteractionRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "POST", token, validPayload, {
        "idempotency-key": key,
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(okRes.status, 201);
    const okBody = await okRes.json();
    assert.equal(okBody.interaction.canal, "reuniao");
    assert.equal(okBody.interaction.autorId, actorId);

    // Replay idempotente
    const replayRes = await createInteractionRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "POST", token, validPayload, {
        "idempotency-key": key,
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(replayRes.status, 201);
    assert.equal((await replayRes.json()).interaction.id, okBody.interaction.id);

    // GET interações e Ficha 360° refletem a interação
    const listRes = await listInteractionsRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/interacoes`, "GET", token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(listRes.status, 200);
    assert.equal((await listRes.json()).interactions.length, 1);

    const sheetRes = await getContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "GET", token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(sheetRes.status, 200);
    const sheet = await sheetRes.json();
    assert.ok(sheet.contact.history.some((h: any) => h.action === "Contato por Reunião presencial"));
  });

  test("POST /api/contacts/[id]/respostas persiste opt-out via trigger PB-058 e bloqueia chamadas sem sessão", async () => {
    const { token } = await createSession("operador_captacao", "Operador OptOut");
    const createdRes = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", token, {
        name: "Contato OptOut",
        email: `optout-${randomUUID()}@luz.example`,
        origin: "Instagram",
        funnel: "Inbound",
      }),
    );
    const { contact } = await createdRes.json();

    // Rota legada POST /api/contacts/[id] agora exige sessão (401)
    const unauthLegacy = await legacyOptOutRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "POST", undefined, {
        action: "optOut",
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(unauthLegacy.status, 401);

    // Resposta positiva
    const posRes = await createResponseRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/respostas`, "POST", token, {
        classificacao: "Positiva",
        conteudo: "Gostaria de receber mais informações.",
      }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(posRes.status, 201);
    assert.equal((await posRes.json()).optOut, false);

    // Descadastro sem motivo informado (optOutForm opcional) aplica conteúdo padrão e dispara trigger PB-058
    const optOutKey = randomUUID();
    const optRes = await createResponseRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/respostas`, "POST", token, {
        classificacao: "descadastro",
        conteudo: "",
      }, { "idempotency-key": optOutKey }),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(optRes.status, 201);
    const optBody = await optRes.json();
    assert.equal(optBody.optOut, true);
    assert.equal(optBody.preference.situacao, "descadastrado");
    assert.equal(optBody.preference.vigenteAte, null);

    // Verifica no banco que houve encerramento da vigência anterior + 1 único evento comunicacao.descadastro
    const prisma = getPrismaClient();
    const prefs = await prisma.preferenciaComunicacao.findMany({
      where: { contatoId: contact.id, canal: "email" },
      orderBy: { vigenteDesde: "asc" },
    });
    assert.equal(prefs.length, 2);
    assert.equal(prefs[0].situacao, "permitido");
    assert.ok(prefs[0].vigenteAte !== null);
    assert.equal(prefs[1].situacao, "descadastrado");
    assert.equal(prefs[1].vigenteAte, null);

    const optAudits = await prisma.eventoAuditoria.findMany({
      where: { contatoId: contact.id, acao: "comunicacao.descadastro" },
    });
    assert.equal(optAudits.length, 1);

    // GET /api/contacts e GET /api/contacts/[id] refletem optOut: true
    const listRes = await listContactsRoute(
      makeRequest(`http://localhost/api/contacts?ids=${contact.id}`, "GET", token),
    );
    const listBody = await listRes.json();
    assert.equal(listBody.contacts.length, 1);
    assert.equal(listBody.contacts[0].optOut, true);

    const listResp = await listResponsesRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}/respostas`, "GET", token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(listResp.status, 200);
    assert.equal((await listResp.json()).responses.length, 2);
  });

  test("DELETE /api/contacts/[id] valida sessão (401), perfil Admin (403), soft-delete + auditoria (200) e trava financeira (409)", async () => {
    const admin = await createSession("administrador", "Admin Exclusão");
    const operator = await createSession("operador_captacao", "Operador Exclusão");

    const createdRes = await createContactRoute(
      makeRequest("http://localhost/api/contacts", "POST", admin.token, {
        name: "Contato Para Excluir",
        email: `excluir-${randomUUID()}@luz.example`,
        origin: "WhatsApp",
        funnel: "Outbound",
      }),
    );
    const { contact } = await createdRes.json();

    // 401 sem sessão
    const unauth = await deleteContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "DELETE"),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(unauth.status, 401);

    // 403 para operador
    const forbidden = await deleteContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "DELETE", operator.token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(forbidden.status, 403);

    // 409 quando há vínculo financeiro (verificado via hook de serviço dedicado)
    const prisma = getPrismaClient();
    await assert.rejects(
      prisma.$transaction((tx) =>
        softDeleteContactInDatabase(
          tx,
          { id: admin.actorId, name: "Admin Exclusão", email: "a@b.c", profile: "administrador" },
          contact.id,
          randomUUID(),
          async () => true,
        ),
      ),
      (err: unknown) =>
        err instanceof ContactServiceError &&
        err.status === 409 &&
        /histórico financeiro/.test(err.message),
    );

    // 200 exclusão lógica com Idempotency-Key e x-correlation-id
    const correlationId = randomUUID();
    const delKey = randomUUID();
    const delRes = await deleteContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}`,
        "DELETE",
        admin.token,
        undefined,
        {
          "x-correlation-id": correlationId,
          "idempotency-key": delKey,
        },
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.headers.get("x-correlation-id"), correlationId);

    // Replay idempotente devolve 200 sem erro 404
    const delReplay = await deleteContactRoute(
      makeRequest(
        `http://localhost/api/contacts/${contact.id}`,
        "DELETE",
        admin.token,
        undefined,
        { "idempotency-key": delKey },
      ),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(delReplay.status, 200);

    // Contato excluído logicamente retorna 404 em nova busca e em nova exclusão
    const getAfter = await getContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "GET", admin.token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(getAfter.status, 404);

    const delAgain = await deleteContactRoute(
      makeRequest(`http://localhost/api/contacts/${contact.id}`, "DELETE", admin.token),
      { params: Promise.resolve({ id: contact.id }) },
    );
    assert.equal(delAgain.status, 404);

    // Confere registro em contatos.excluido_em e eventos_auditoria no PostgreSQL
    const client = new Client({
      connectionString: process.env.DATABASE_URL_TEST || process.env.DATABASE_URL,
    });
    await client.connect();
    try {
      const row = await client.query(
        `SELECT excluido_em, versao FROM contatos WHERE id = $1`,
        [contact.id],
      );
      assert.equal(row.rowCount, 1);
      assert.ok(row.rows[0].excluido_em !== null);
      assert.equal(row.rows[0].versao, 2);

      const persisted = await client.query(
        `SELECT ator_tipo, ator_id, contato_id, acao, entidade_tipo, correlacao_id, antes, depois
         FROM eventos_auditoria WHERE correlacao_id = $1`,
        [correlationId],
      );
      assert.equal(persisted.rowCount, 1);
      assert.equal(persisted.rows[0].ator_tipo, "usuario");
      assert.equal(persisted.rows[0].ator_id, admin.actorId);
      assert.equal(persisted.rows[0].contato_id, contact.id);
      assert.equal(persisted.rows[0].acao, "Contato excluído");
      assert.equal(persisted.rows[0].entidade_tipo, "Contato");
      assert.equal(persisted.rows[0].depois, null);
    } finally {
      await client.end();
    }
  });
});
