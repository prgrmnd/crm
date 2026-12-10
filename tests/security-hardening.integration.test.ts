import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as listUsersRoute } from "../src/app/api/users/route.ts";
import { GET as listContactsRoute } from "../src/app/api/contacts/route.ts";
import { POST as recoverPasswordRoute } from "../src/app/api/auth/recuperar-senha/route.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { LIMITE_TENTATIVAS, limparRateLimit } from "../src/lib/rate-limit.ts";
import { getPrismaClient } from "../src/lib/prisma.ts";

const SENHA_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0";

async function createUserWithSession(
  perfil: "administrador" | "operador_captacao",
  nome: string,
  ativo = true,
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
      senhaHash: SENHA_HASH,
      perfil,
      ativo,
    },
  });
  if (ativo) {
    await prisma.sessao.create({
      data: {
        usuarioId: id,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiraEm: new Date(Date.now() + 30 * 60 * 1000),
      },
    });
  }
  return { id, email, token };
}

describe("Security Hardening: Integração PostgreSQL (RBAC /api/users, teto pageSize e cota persistente de recuperação)", () => {
  const createdUserIds: string[] = [];

  before(() => {
    limparRateLimit();
  });

  after(async () => {
    limparRateLimit();
    const prisma = getPrismaClient();
    if (createdUserIds.length > 0) {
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

  test("GET /api/contacts limita pageSize excessivo ao teto de 1000", async () => {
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
