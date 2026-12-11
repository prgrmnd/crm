import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import argon2 from "argon2";
import { NextRequest } from "next/server";
import { GET as listUsersRoute } from "../src/app/api/users/route.ts";
import { GET as listContactsRoute } from "../src/app/api/contacts/route.ts";
import { POST as loginRoute } from "../src/app/api/auth/login/route.ts";
import { POST as recoverPasswordRoute } from "../src/app/api/auth/recuperar-senha/route.ts";
import {
  GET as validateResetTokenRoute,
  POST as resetPasswordRoute,
} from "../src/app/api/auth/redefinir-senha/route.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import {
  LIMITE_TENTATIVAS,
  LIMITE_TENTATIVAS_REDEFINICAO,
  limparRateLimit,
} from "../src/lib/rate-limit.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function hashPasswordForDb(password: string): Promise<string> {
  const generated = await argon2.hash(password, { type: argon2.argon2id });
  return generated.replace(
    /\$m=(\d+),p=(\d+),t=(\d+)\$/,
    (_: string, memory: string, parallelism: string, time: string) =>
      `$m=${memory},t=${time},p=${parallelism}$`,
  );
}

async function createUserWithSession(
  perfil: "administrador" | "operador_captacao",
  nome: string,
  ativo = true,
  senhaHash = SENHA_HASH,
) {
  const prisma = getPrismaClient();
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const email = `${id}@luz.example`;
  await prisma.usuario.create({
    data: {
      id,
      nome,
      email,
      senhaHash,
      perfil,
      ativo,
    },
  });
  if (ativo) {
    await prisma.sessao.create({
      data: {
        usuarioId: id,
        tokenHash: sha256(token),
        expiraEm: new Date(Date.now() + 30 * 60 * 1000),
      },
    });
  }
  return { id, email, token };
}

describe("Security Hardening: Integração PostgreSQL (RBAC, paginação/ids, rotação de sessão e rate limit)", () => {
  const createdUserIds: string[] = [];
  const createdContactIds: string[] = [];

  before(() => {
    limparRateLimit();
  });

  after(async () => {
    limparRateLimit();
    const prisma = getPrismaClient();
    if (createdContactIds.length > 0) {
      await prisma.contato.updateMany({
        where: { id: { in: createdContactIds }, excluidoEm: null },
        data: { excluidoEm: new Date() },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.tentativaLogin.deleteMany({
        where: { usuarioId: { in: createdUserIds } },
      });
      await prisma.sessao.deleteMany({
        where: { usuarioId: { in: createdUserIds } },
      });
      await prisma.usuario.updateMany({
        where: { id: { in: createdUserIds } },
        data: { ativo: false },
      });
    }
    await prisma.$disconnect();
  });

  test("GET /api/users restringe usuários inativos e oculta e-mails/perfis para operador_captacao", async () => {
    const admin = await createUserWithSession("administrador", "Admin RBAC");
    const operator = await createUserWithSession("operador_captacao", "Operador RBAC");
    const inactive = await createUserWithSession(
      "operador_captacao",
      "Inativo RBAC",
      false,
    );
    createdUserIds.push(admin.id, operator.id, inactive.id);

    // Operador tentando listar inativos -> 403
    const opInactiveRes = await listUsersRoute(
      new NextRequest("http://localhost/api/users?ativo=false", {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${operator.token}` },
      }),
    );
    assert.equal(opInactiveRes.status, 403);

    // Operador listando ativos recebe apenas { id, name, active } (sem email/profile/role)
    const opActiveRes = await listUsersRoute(
      new NextRequest("http://localhost/api/users?ativo=true", {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${operator.token}` },
      }),
    );
    assert.equal(opActiveRes.status, 200);
    const opUsers = (await opActiveRes.json()).users;
    const foundAdmin = opUsers.find((u: any) => u.id === admin.id);
    assert.ok(foundAdmin);
    assert.equal(foundAdmin.name, "Admin RBAC");
    assert.equal(foundAdmin.email, undefined);
    assert.equal(foundAdmin.profile, undefined);
    assert.equal(foundAdmin.role, undefined);
    assert.equal(
      opUsers.some((u: any) => u.id === inactive.id),
      false,
    );

    // Administrador pode listar inativos e recebe campos completos
    const adminAllRes = await listUsersRoute(
      new NextRequest("http://localhost/api/users?ativo=false", {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${admin.token}` },
      }),
    );
    assert.equal(adminAllRes.status, 200);
    const adminUsers = (await adminAllRes.json()).users;
    const foundInactive = adminUsers.find((u: any) => u.id === inactive.id);
    assert.ok(foundInactive);
    assert.equal(foundInactive.email, inactive.email);
    assert.equal(foundInactive.profile, "operador_captacao");
  });

  test("GET /api/contacts limita pageSize excessivo e teto de 1000 IDs no filtro ids", async () => {
    const prisma = getPrismaClient();
    const admin = await createUserWithSession("administrador", "Admin PageSize");
    createdUserIds.push(admin.id);

    const res = await listContactsRoute(
      new NextRequest("http://localhost/api/contacts?page=1&pageSize=500000", {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${admin.token}` },
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.pageSize, 1000);

    // Cria 1 contato real e valida que o 1001º ID na query ?ids= é descartado pelo teto de 1000
    const origem = await prisma.origem.findFirstOrThrow();
    const etapa = await prisma.etapaCaptacao.findFirstOrThrow({
      where: { ordem: 1 },
    });
    const contato = await prisma.contato.create({
      data: {
        nome: "Contato Teto IDs",
        tipoPessoa: "PF",
        email: `${randomUUID()}@luz.example`,
        telefone: "86999887766",
        origemId: origem.id,
        classificacao: "inbound",
        etapaCaptacaoId: etapa.id,
        responsavelId: admin.id,
        criadoPorId: admin.id,
        dataCadastro: new Date(),
      },
    });
    createdContactIds.push(contato.id);

    const dummyIds = Array.from({ length: 1000 }, () => randomUUID());
    const beyondCapUrl = `http://localhost/api/contacts?ids=${[...dummyIds, contato.id].join(",")}`;
    const beyondCapRes = await listContactsRoute(
      new NextRequest(beyondCapUrl, {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${admin.token}` },
      }),
    );
    assert.equal(beyondCapRes.status, 200);
    const beyondCapBody = await beyondCapRes.json();
    assert.equal(
      beyondCapBody.total,
      0,
      "O 1001º ID em ?ids= deve ser ignorado pelo teto máximo de 1000 IDs",
    );

    const withinCapUrl = `http://localhost/api/contacts?ids=${[contato.id, ...dummyIds.slice(0, 999)].join(",")}`;
    const withinCapRes = await listContactsRoute(
      new NextRequest(withinCapUrl, {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}=${admin.token}` },
      }),
    );
    assert.equal(withinCapRes.status, 200);
    const withinCapBody = await withinCapRes.json();
    assert.equal(withinCapBody.total, 1);
    assert.equal(withinCapBody.contacts[0].id, contato.id);
  });

  test("POST /api/auth/login revoga sessão anterior no cookie e tolera cookie antigo inválido/expirado", async () => {
    const prisma = getPrismaClient();
    const password = "Senha-login-rotacao-2026!";
    const senhaHash = await hashPasswordForDb(password);
    const user = await createUserWithSession(
      "administrador",
      "Admin Rotação Sessão",
      true,
      senhaHash,
    );
    createdUserIds.push(user.id);

    // 1. Novo login com cookie de sessão anterior ativa -> revoga sessão antiga
    const firstLoginRes = await loginRoute(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": "198.51.100.90",
          cookie: `${SESSION_COOKIE}=${user.token}`,
        },
        body: JSON.stringify({ email: user.email, password }),
      }),
    );
    assert.equal(firstLoginRes.status, 200);
    const newCookie = firstLoginRes.cookies.get(SESSION_COOKIE)?.value;
    assert.ok(newCookie && newCookie !== user.token);

    const oldSessionRow = await prisma.sessao.findUnique({
      where: { tokenHash: sha256(user.token) },
    });
    assert.ok(
      oldSessionRow?.revogadaEm,
      "Sessão anterior presente no cookie deve ser revogada após novo login",
    );

    // 2. Novo login com cookie antigo inválido/malformado -> conclui sem erro
    const invalidCookieRes = await loginRoute(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": "198.51.100.91",
          cookie: `${SESSION_COOKIE}=cookie-invalido-expirado`,
        },
        body: JSON.stringify({ email: user.email, password }),
      }),
    );
    assert.equal(invalidCookieRes.status, 200);
    assert.ok(invalidCookieRes.cookies.get(SESSION_COOKIE)?.value);

    // 3. Novo login com cookie de sessão expirada em formato válido -> conclui sem erro
    const expiredToken = randomBytes(32).toString("base64url");
    const pastCreatedAt = new Date(Date.now() - 120_000);
    await prisma.sessao.create({
      data: {
        usuarioId: user.id,
        tokenHash: sha256(expiredToken),
        criadoEm: pastCreatedAt,
        ultimoAcessoEm: pastCreatedAt,
        expiraEm: new Date(Date.now() - 60_000),
      },
    });
    const expiredCookieRes = await loginRoute(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": "198.51.100.92",
          cookie: `${SESSION_COOKIE}=${expiredToken}`,
        },
        body: JSON.stringify({ email: user.email, password }),
      }),
    );
    assert.equal(expiredCookieRes.status, 200);
    assert.ok(expiredCookieRes.cookies.get(SESSION_COOKIE)?.value);
  });

  test("GET e POST /api/auth/redefinir-senha retornam 429 com Retry-After ao exceder limite por IP", async () => {
    limparRateLimit();
    const token64 = "b".repeat(64);
    const getIp = "198.51.100.120";
    const postIp = "198.51.100.121";

    for (let i = 0; i < LIMITE_TENTATIVAS_REDEFINICAO; i++) {
      const res = await validateResetTokenRoute(
        new NextRequest(
          `http://localhost/api/auth/redefinir-senha?token=${token64}`,
          {
            method: "GET",
            headers: { "x-real-ip": getIp },
          },
        ),
      );
      assert.equal(res.status, 400);
    }

    const blockedGet = await validateResetTokenRoute(
      new NextRequest(
        `http://localhost/api/auth/redefinir-senha?token=${token64}`,
        {
          method: "GET",
          headers: { "x-real-ip": getIp },
        },
      ),
    );
    assert.equal(blockedGet.status, 429);
    assert.ok(Number(blockedGet.headers.get("retry-after")) >= 1);

    for (let i = 0; i < LIMITE_TENTATIVAS_REDEFINICAO; i++) {
      const res = await resetPasswordRoute(
        new NextRequest("http://localhost/api/auth/redefinir-senha", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": postIp,
          },
          body: JSON.stringify({
            token: token64,
            password: "NovaSenha@2026",
          }),
        }),
      );
      assert.equal(res.status, 400);
    }

    const blockedPost = await resetPasswordRoute(
      new NextRequest("http://localhost/api/auth/redefinir-senha", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": postIp,
        },
        body: JSON.stringify({
          token: token64,
          password: "NovaSenha@2026",
        }),
      }),
    );
    assert.equal(blockedPost.status, 429);
    assert.ok(Number(blockedPost.headers.get("retry-after")) >= 1);
  });

  test("POST /api/auth/recuperar-senha respeita cota persistente no PostgreSQL mesmo após reset de memória (cold start)", async () => {
    const prisma = getPrismaClient();
    const target = await createUserWithSession("operador_captacao", "Alvo Cota DB");
    createdUserIds.push(target.id);

    // Emite LIMITE_TENTATIVAS tokens simulando cold starts (limpando memória entre chamadas)
    for (let i = 0; i < LIMITE_TENTATIVAS + 2; i++) {
      limparRateLimit();
      const res = await recoverPasswordRoute(
        new NextRequest("http://localhost/api/auth/recuperar-senha", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": `10.10.0.${i + 1}`,
          },
          body: JSON.stringify({ email: target.email }),
        }),
      );
      assert.equal(res.status, 200);
    }

    const totalEmitidos = await prisma.tokenRecuperacao.count({
      where: { usuarioId: target.id },
    });
    assert.equal(
      totalEmitidos,
      LIMITE_TENTATIVAS,
      "Não deve emitir mais tokens do que o limite na janela mesmo após cold starts",
    );
  });
});
