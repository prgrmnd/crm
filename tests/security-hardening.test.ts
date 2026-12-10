import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import nextConfig from "../next.config.mjs";
import {
  getTrustedClientIp,
  isCrossSiteMutation,
} from "../src/lib/request-security.ts";
import { proxy } from "../src/proxy.ts";
import { isUnsafeUrlAttribute } from "../src/lib/view-sanitizer.ts";
import {
  exportContactsToCSV,
  queryContactsFromDatabase,
} from "../src/lib/contact-service.ts";
import {
  LIMITE_TENTATIVAS_REDEFINICAO,
  limparRateLimit,
  permitirTentativaPorChave,
} from "../src/lib/rate-limit.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import type { Contact } from "../src/types/crm.ts";
import D from "./fixtures/seed.cjs";

describe("Security Hardening: Cabeçalhos HTTP, CSRF, IP confiável, CSV e paginação", () => {
  test("next.config.mjs configura cabeçalhos de segurança obrigatórios", async () => {
    assert.equal(nextConfig.poweredByHeader, false);
    const rules = await nextConfig.headers();
    assert.ok(Array.isArray(rules) && rules.length >= 1);
    const rootRule = rules.find((r: any) => r.source === "/:path*");
    assert.ok(rootRule);

    const headerMap = new Map(
      rootRule.headers.map((h: { key: string; value: string }) => [
        h.key.toLowerCase(),
        h.value,
      ]),
    );
    assert.equal(headerMap.get("x-frame-options"), "DENY");
    assert.equal(headerMap.get("x-content-type-options"), "nosniff");
    assert.equal(
      headerMap.get("referrer-policy"),
      "strict-origin-when-cross-origin",
    );
    assert.ok(headerMap.get("permissions-policy"));

    const csp = headerMap.get("content-security-policy") || "";
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'self'/);
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /connect-src 'self'/);
  });

  test("getTrustedClientIp prioriza x-real-ip e ignora IP forjado no início de x-forwarded-for", () => {
    const spoofed = new Headers({
      "x-forwarded-for": "198.51.100.1, 203.0.113.42",
    });
    assert.equal(getTrustedClientIp(spoofed), "203.0.113.42");

    const withRealIp = new Headers({
      "x-real-ip": "192.0.2.10",
      "x-forwarded-for": "198.51.100.1, 203.0.113.42",
    });
    assert.equal(getTrustedClientIp(withRealIp), "192.0.2.10");

    const invalid = new Headers({
      "x-real-ip": "not-an-ip",
      "x-forwarded-for": "garbage, also-invalid",
    });
    assert.equal(getTrustedClientIp(invalid), null);
  });

  test("isCrossSiteMutation e proxy bloqueiam mutações cross-site e liberam same-origin/webhooks", async () => {
    // Mesma origem permitida
    const sameOrigin = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        origin: "https://crm.luz.example",
        "sec-fetch-site": "same-origin",
      },
    });
    assert.equal(isCrossSiteMutation(sameOrigin), false);
    assert.notEqual(proxy(sameOrigin).status, 403);

    // Origem externa bloqueada (403)
    const crossOrigin = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        origin: "https://atacante.example",
      },
    });
    assert.equal(isCrossSiteMutation(crossOrigin), true);
    assert.equal(proxy(crossOrigin).status, 403);

    // Origin null bloqueado (403)
    const nullOrigin = new NextRequest("https://crm.luz.example/api/contacts/1", {
      method: "DELETE",
      headers: {
        host: "crm.luz.example",
        origin: "null",
      },
    });
    assert.equal(proxy(nullOrigin).status, 403);

    // Sec-Fetch-Site: cross-site bloqueado mesmo sem Origin
    const secFetchCross = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "PATCH",
      headers: {
        host: "crm.luz.example",
        "sec-fetch-site": "cross-site",
      },
    });
    assert.equal(proxy(secFetchCross).status, 403);

    // GET não é bloqueado e /api/auth/* recebe Cache-Control: no-store
    const authGet = new NextRequest("https://crm.luz.example/api/auth/session", {
      method: "GET",
      headers: {
        host: "crm.luz.example",
        origin: "https://outro.example",
      },
    });
    const authRes = proxy(authGet);
    assert.notEqual(authRes.status, 403);
    assert.equal(authRes.headers.get("cache-control"), "no-store");

    // X-Forwarded-Host forjado não deve burlar a checagem quando Host está presente
    const spoofedFwdHost = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        "x-forwarded-host": "atacante.example",
        origin: "https://atacante.example",
      },
    });
    assert.equal(isCrossSiteMutation(spoofedFwdHost), true);
    assert.equal(proxy(spoofedFwdHost).status, 403);

    // Webhooks ficam isentos da checagem de Origin
    const webhook = new NextRequest("https://crm.luz.example/api/webhooks/email", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        origin: "https://provedor-externo.example",
      },
    });
    assert.notEqual(proxy(webhook).status, 403);
  });

  test("queryContactsFromDatabase impõe teto máximo de 1000 registros por página", async () => {
    let capturedTake = 0;
    const mockPrisma = {
      contato: {
        count: async () => 5000,
        findMany: async ({ take }: { take: number }) => {
          capturedTake = take;
          return [];
        },
      },
      recebimento: {
        groupBy: async () => [],
      },
    };

    const result = await queryContactsFromDatabase(mockPrisma, {
      page: 1,
      pageSize: 999999,
    });
    assert.equal(result.pageSize, 1000);
    assert.equal(capturedTake, 1000);
  });

  test("exportContactsToCSV neutraliza fórmulas iniciadas por =, +, -, @, espaço ou tab", () => {
    const makeContact = (name: string): Contact => ({
      id: randomUUID(),
      name,
      email: "teste@luz.example",
      phone: "86999887766",
      document: "",
      type: "PF",
      origin: "Site",
      funnel: "Inbound",
      stage: 0,
      owner: "u-1",
      created: "2026-12-10T10:00:00.000Z",
      optOut: false,
      history: [],
    });

    const csv = exportContactsToCSV([
      makeContact("=HYPERLINK(\"http://evil\")"),
      makeContact("\t=SUM(A1:A2)"),
      makeContact("   +1+1"),
      makeContact("\r-cmd"),
      makeContact("@SUM(1,2)"),
    ]);

    const lines = csv.trim().split("\r\n").slice(1);
    assert.equal(lines.length, 5);
    for (const line of lines) {
      assert.ok(
        line.startsWith(`"'`),
        `Célula potencialmente perigosa deve receber prefixo de escape: ${line}`,
      );
    }
  });

  test("ViewNode bloqueia esquemas de URL perigosos em atributos", () => {
    assert.equal(isUnsafeUrlAttribute("javascript:alert(1)"), true);
    assert.equal(isUnsafeUrlAttribute("  JaVaScRiPt:void(0)"), true);
    assert.equal(isUnsafeUrlAttribute("vbscript:msgbox(1)"), true);
    assert.equal(isUnsafeUrlAttribute("data:text/html,<script>alert(1)</script>"), true);
    assert.equal(isUnsafeUrlAttribute("blob:https://crm.luz.example/123"), false);
    assert.equal(isUnsafeUrlAttribute("data:image/png;base64,iVBOR"), false);
    assert.equal(isUnsafeUrlAttribute("/api/contacts/1"), false);
  });

  test("permitirTentativaPorChave limita tentativas de redefinição por IP com Retry-After", () => {
    limparRateLimit();
    const key = `redefinir:test:${randomUUID()}`;
    const now = Date.now();
    for (let i = 0; i < LIMITE_TENTATIVAS_REDEFINICAO; i++) {
      assert.equal(
        permitirTentativaPorChave(key, LIMITE_TENTATIVAS_REDEFINICAO, 60_000, now)
          .permitido,
        true,
      );
    }
    const blocked = permitirTentativaPorChave(
      key,
      LIMITE_TENTATIVAS_REDEFINICAO,
      60_000,
      now,
    );
    assert.equal(blocked.permitido, false);
    assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);
    limparRateLimit();
  });
});

describe("Security Hardening: Limpeza de localStorage no logout de sessão autenticada", () => {
  let originalLocalStorage: any;
  let originalFetch: any;

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage;
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
  });

  test("logout remove dados residuais do localStorage quando usuário é autenticado no PostgreSQL (UUID)", async () => {
    const serverUserId = randomUUID();
    const storage: Record<string, string> = {
      "luz-crm-v1": JSON.stringify({
        ...D.createEmptyState(),
        users: [
          {
            id: serverUserId,
            name: "Admin Real",
            email: "admin.real@luz.example",
            role: "Administrador",
            active: true,
          },
        ],
      }),
    };

    globalThis.localStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        for (const k of Object.keys(storage)) delete storage[k];
      },
    } as any;

    globalThis.fetch = (async (url: string) => {
      if (url.includes("/api/auth/session")) {
        return {
          ok: true,
          json: async () => ({
            user: {
              id: serverUserId,
              name: "Admin Real",
              email: "admin.real@luz.example",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/auth/logout")) {
        return { ok: true, status: 204 };
      }
      if (url.includes("/api/users")) {
        return { ok: true, json: async () => ({ users: [] }) };
      }
      return { ok: false, status: 404 };
    }) as any;

    const model = createViewState(() => {});
    try {
      createCRMController(model);
      await new Promise((r) => setTimeout(r, 50));

      assert.ok(storage["luz-crm-v1"]);
      model.dispatch(model.view.find('[data-action="logout"]'), "click");
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        storage["luz-crm-v1"],
        undefined,
        "Dados residuais do localStorage devem ser removidos após logout de sessão real",
      );
    } finally {
      model.dispose();
    }
  });
});
