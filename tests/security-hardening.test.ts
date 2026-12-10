import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import nextConfig from "../next.config.mjs";
import {
  getTrustedClientIp,
  isCrossSiteMutation,
} from "../src/lib/request-security.ts";
import { proxy } from "../src/proxy.ts";
import {
  BLOCKED_HTML_TAGS,
  createViewNodeElement,
  isBlockedHtmlTag,
  isUnsafeUrlAttribute,
} from "../src/lib/view-sanitizer.ts";
import {
  exportContactsToCSV,
  queryContactsFromDatabase,
} from "../src/lib/contact-service.ts";
import {
  JANELA_RATE_LIMIT_MS,
  LIMITE_TENTATIVAS,
  LIMITE_TENTATIVAS_REDEFINICAO,
  limparRateLimit,
  permitirTentativaPorChave,
  verificarTentativaRecuperacao,
} from "../src/lib/rate-limit.ts";
import { POST as recoverPasswordRoute } from "../src/app/api/auth/recuperar-senha/route.ts";
import {
  GET as validateResetTokenRoute,
  POST as resetPasswordRoute,
} from "../src/app/api/auth/redefinir-senha/route.ts";
import { createViewState } from "../src/lib/view-state.js";
import { createCRMController } from "../src/lib/crm-controller.js";
import type { Contact } from "../src/types/crm.ts";
import D from "./fixtures/seed.cjs";

describe("Security Hardening: Cabeçalhos HTTP, CSRF, IP confiável, CSV, ViewNode e paginação", () => {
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

  test("isCrossSiteMutation e proxy bloqueiam mutações cross-site (Origin, Referer, Sec-Fetch-Site e X-Forwarded-Host) e liberam same-origin/server-to-server/webhooks", () => {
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

    // Referer cross-origin bloqueado mesmo sem Origin e sem Sec-Fetch-Site
    const crossReferer = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        referer: "https://atacante.example/csrf",
      },
    });
    assert.equal(isCrossSiteMutation(crossReferer), true);
    assert.equal(proxy(crossReferer).status, 403);

    // Referer inválido ou com protocolo não-HTTP bloqueado
    const invalidReferer = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "PUT",
      headers: {
        host: "crm.luz.example",
        referer: "javascript:alert(1)",
      },
    });
    assert.equal(isCrossSiteMutation(invalidReferer), true);
    assert.equal(proxy(invalidReferer).status, 403);

    // Referer same-origin sem Origin é liberado
    const sameOriginReferer = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        referer: "https://crm.luz.example/contatos",
      },
    });
    assert.equal(isCrossSiteMutation(sameOriginReferer), false);
    assert.notEqual(proxy(sameOriginReferer).status, 403);

    // X-Forwarded-Host forjado COM Host presente -> bloqueado
    const spoofedFwdHostWithHost = new NextRequest(
      "https://crm.luz.example/api/contacts",
      {
        method: "POST",
        headers: {
          host: "crm.luz.example",
          "x-forwarded-host": "atacante.example",
          origin: "https://atacante.example",
        },
      },
    );
    assert.equal(isCrossSiteMutation(spoofedFwdHostWithHost), true);
    assert.equal(proxy(spoofedFwdHostWithHost).status, 403);

    // X-Forwarded-Host forjado SEM cabeçalho Host -> bloqueado (usa request.url.host)
    const spoofedFwdHostWithoutHost = new NextRequest(
      "https://crm.luz.example/api/contacts",
      {
        method: "POST",
        headers: {
          "x-forwarded-host": "atacante.example",
          origin: "https://atacante.example",
        },
      },
    );
    assert.equal(spoofedFwdHostWithoutHost.headers.get("host"), null);
    assert.equal(isCrossSiteMutation(spoofedFwdHostWithoutHost), true);
    assert.equal(proxy(spoofedFwdHostWithoutHost).status, 403);

    // Mutação sem cabeçalhos de origem (server-to-server / route handlers) -> liberada
    const serverToServer = new NextRequest("https://crm.luz.example/api/contacts", {
      method: "POST",
      headers: {
        host: "crm.luz.example",
        "content-type": "application/json",
      },
    });
    assert.equal(isCrossSiteMutation(serverToServer), false);
    assert.notEqual(proxy(serverToServer).status, 403);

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

  test("queryContactsFromDatabase impõe teto máximo de 1000 registros por página e 1000 IDs no filtro", async () => {
    let capturedTake = 0;
    let capturedIds: string[] = [];
    const mockPrisma = {
      contato: {
        count: async () => 5000,
        findMany: async ({ take, where }: { take: number; where: any }) => {
          capturedTake = take;
          capturedIds = where?.id?.in || [];
          return [];
        },
      },
      recebimento: {
        groupBy: async () => [],
      },
    };

    const manyIds = Array.from({ length: 1500 }, () => randomUUID());
    const result = await queryContactsFromDatabase(mockPrisma, {
      page: 1,
      pageSize: 999999,
      ids: manyIds,
    });
    assert.equal(result.pageSize, 1000);
    assert.equal(capturedTake, 1000);
    assert.equal(capturedIds.length, 1000);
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

  test("ViewNode descarta tags bloqueadas, atributos on*/dangerouslySetInnerHTML e URLs perigosas", () => {
    // 1. Esquemas de URL perigosos bloqueados
    assert.equal(isUnsafeUrlAttribute("javascript:alert(1)"), true);
    assert.equal(isUnsafeUrlAttribute("  JaVaScRiPt:void(0)"), true);
    assert.equal(isUnsafeUrlAttribute("vbscript:msgbox(1)"), true);
    assert.equal(isUnsafeUrlAttribute("data:text/html,<script>alert(1)</script>"), true);
    assert.equal(isUnsafeUrlAttribute("blob:https://crm.luz.example/123"), false);
    assert.equal(isUnsafeUrlAttribute("data:image/png;base64,iVBOR"), false);
    assert.equal(isUnsafeUrlAttribute("/api/contacts/1"), false);

    // 2. Tags perigosas descartadas (retornam null)
    const fakeModel = {
      dispatch: () => {},
      view: { activeElement: null },
      modal: { close: () => {} },
    };
    const noopRef = () => {};
    const DummyChild = ({ node }: { node: any }) =>
      createViewNodeElement(node, fakeModel, noopRef, DummyChild);

    for (const tag of [...BLOCKED_HTML_TAGS, "SCRIPT", "IFRAME"]) {
      assert.equal(isBlockedHtmlTag(tag), true);
      const rendered = createViewNodeElement(
        {
          raw: { type: "tag" },
          tag,
          attributes: { src: "https://atacante.example/x.js" },
          children: [],
          getAttribute: () => null,
        },
        fakeModel,
        noopRef,
        DummyChild,
      );
      assert.equal(rendered, null, `Tag bloqueada <${tag}> deve retornar null`);
    }

    // 3. Atributos on*, dangerouslySetInnerHTML e URLs maliciosas descartados
    const anchorElement: any = createViewNodeElement(
      {
        raw: { type: "tag" },
        tag: "a",
        attributes: {
          class: "btn-safe",
          "data-id": "42",
          href: "javascript:alert(1)",
          onclick: "alert('xss')",
          onmouseover: "alert('hover')",
          onerror: "alert('err')",
          dangerouslySetInnerHTML: '{"__html":"<b>injected</b>"}',
        },
        children: [{ key: "t1", raw: { type: "text", data: "Abrir" } }],
        getAttribute: () => null,
      },
      fakeModel,
      noopRef,
      DummyChild,
    );

    assert.ok(anchorElement);
    assert.equal(anchorElement.props.href, undefined);
    assert.equal(anchorElement.props.onclick, undefined);
    assert.equal(anchorElement.props.onmouseover, undefined);
    assert.equal(anchorElement.props.onerror, undefined);
    assert.equal(anchorElement.props.dangerouslySetInnerHTML, undefined);
    assert.equal(typeof anchorElement.props.onClick, "function");
    assert.equal(anchorElement.props.className, "btn-safe");
    assert.equal(anchorElement.props["data-id"], "42");

    const html = renderToStaticMarkup(anchorElement);
    assert.equal(html, '<a class="btn-safe" data-id="42">Abrir</a>');
  });

  test("rate limit propaga Retry-After dinâmico e handlers de redefinição/recuperação retornam 429", async () => {
    limparRateLimit();
    try {
      // 1. verificarTentativaRecuperacao propaga tempo restante dinâmico (não fixo em 900)
      const baseNow = 1_700_000_000_000;
      const ip = "198.51.100.50";
      const email = "dinamico@luz.example";
      for (let i = 0; i < LIMITE_TENTATIVAS; i++) {
        assert.equal(
          verificarTentativaRecuperacao(ip, email, baseNow).permitido,
          true,
        );
      }
      const blocked30sLater = verificarTentativaRecuperacao(
        ip,
        email,
        baseNow + 30_000,
      );
      assert.equal(blocked30sLater.permitido, false);
      assert.equal(
        blocked30sLater.retryAfterSeconds,
        Math.ceil((JANELA_RATE_LIMIT_MS - 30_000) / 1000),
      );

      // 2. POST /api/auth/recuperar-senha retorna 429 com Retry-After dinâmico
      limparRateLimit();
      const recoverIp = "198.51.100.51";
      const recoverEmail = "quota-route@luz.example";
      const startNow = Date.now() - 120_000;
      for (let i = 0; i < LIMITE_TENTATIVAS; i++) {
        verificarTentativaRecuperacao(recoverIp, recoverEmail, startNow);
      }
      const recoverBlockedRes = await recoverPasswordRoute(
        new NextRequest("http://localhost/api/auth/recuperar-senha", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": recoverIp,
          },
          body: JSON.stringify({ email: recoverEmail }),
        }),
      );
      assert.equal(recoverBlockedRes.status, 429);
      const recoverRetryAfter = Number(recoverBlockedRes.headers.get("retry-after"));
      assert.ok(
        recoverRetryAfter >= 1 && recoverRetryAfter <= 781,
        `Retry-After deveria refletir janela restante dinâmica (~780s), recebido: ${recoverRetryAfter}`,
      );

      // 3. GET e POST /api/auth/redefinir-senha retornam 429 com Retry-After
      limparRateLimit();
      const resetIp = "198.51.100.77";
      const token64 = "a".repeat(64);
      for (let i = 0; i < LIMITE_TENTATIVAS_REDEFINICAO; i++) {
        permitirTentativaPorChave(
          `redefinir:get:ip:${resetIp}`,
          LIMITE_TENTATIVAS_REDEFINICAO,
          JANELA_RATE_LIMIT_MS,
        );
        permitirTentativaPorChave(
          `redefinir:post:ip:${resetIp}`,
          LIMITE_TENTATIVAS_REDEFINICAO,
          JANELA_RATE_LIMIT_MS,
        );
      }

      const getBlocked = await validateResetTokenRoute(
        new NextRequest(
          `http://localhost/api/auth/redefinir-senha?token=${token64}`,
          {
            method: "GET",
            headers: { "x-real-ip": resetIp },
          },
        ),
      );
      assert.equal(getBlocked.status, 429);
      assert.ok(Number(getBlocked.headers.get("retry-after")) >= 1);

      const postBlocked = await resetPasswordRoute(
        new NextRequest("http://localhost/api/auth/redefinir-senha", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": resetIp,
          },
          body: JSON.stringify({
            token: token64,
            password: "NovaSenha@2026",
          }),
        }),
      );
      assert.equal(postBlocked.status, 429);
      assert.ok(Number(postBlocked.headers.get("retry-after")) >= 1);
    } finally {
      limparRateLimit();
    }
  });
});

describe("Security Hardening: Comportamento de localStorage no logout (sessão real vs modo demonstração)", () => {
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

  test("logout preserva localStorage em modo demonstração local (usuário não-UUID)", async () => {
    const demoState = D.seed();
    const demoSnapshot = JSON.stringify(demoState);
    const storage: Record<string, string> = {
      "luz-crm-v1": demoSnapshot,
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
              id: "u-demo-admin",
              name: "Admin Demo",
              email: "admin@luz.demo",
              profile: "administrador",
            },
          }),
        };
      }
      if (url.includes("/api/auth/logout")) {
        return { ok: true, status: 204 };
      }
      return { ok: false, status: 404 };
    }) as any;

    const model = createViewState(() => {});
    try {
      createCRMController(model);
      await new Promise((r) => setTimeout(r, 50));

      const beforeLogout = storage["luz-crm-v1"];
      assert.ok(beforeLogout);
      model.dispatch(model.view.find('[data-action="logout"]'), "click");
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        storage["luz-crm-v1"],
        beforeLogout,
        "Em modo demonstração local (usuário não-UUID), o logout deve preservar localStorage",
      );
      assert.equal(
        JSON.parse(storage["luz-crm-v1"]).contacts.length,
        demoState.contacts.length,
      );
    } finally {
      model.dispose();
    }
  });
});
