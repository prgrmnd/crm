import { test } from "node:test";
import assert from "node:assert/strict";
import { createRulesPanel } from "../src/lib/post-registration-panel.js";
import { setImmediate as tick } from "node:timers/promises";

function group(id, name = "Pausada") {
  return {
    originId: id,
    originName: "Origem",
    classification: "inbound",
    rules: [
      {
        id,
        name,
        active: false,
        version: 3,
        canToggle: true,
        summary: { days: 1 },
      },
    ],
  };
}
const result = (...groups) => Response.json({ groups });
function setup(request, admin = true, extra = {}) {
  const ui = { expired: false, dialog: "" };
  const panel = createRulesPanel({
    admin,
    request,
    refresh() {},
    expire() {
      ui.expired = true;
    },
    modal(...args) {
      ui.dialog = args.join("");
    },
    closeModal() {
      ui.dialog = "";
    },
    button: (label, a, id) => label + " " + a + " " + id,
    badge: (x) => x,
    esc: (x) => String(x).replaceAll("<", "&lt;"),
    empty: (x) => x,
    ...extra,
  });
  return Object.assign(ui, panel);
}
test("grupos homônimos, ordem, escape e restrições provisórias", async () => {
  const a = group("a", "<script>"),
    b = group("b");
  a.rules[0].canToggle = false;
  const ui = setup(async () => result(b, a));
  await ui.load();
  assert.match(ui.html(), /b:inbound.*a:inbound/s);
  assert.match(ui.html(), /&lt;script>/);
  ui.review("a");
  assert.doesNotMatch(ui.dialog, /rule-confirm/);
  const op = setup(async () => result(b), false);
  await op.load();
  op.review("b");
  assert.doesNotMatch(op.dialog + op.html(), /rule-confirm|Revisar e ativar/);
});
test("saída e retorno descartam resposta antiga e evitam GET duplicado", async () => {
  const old = Promise.withResolvers();
  let n = 0;
  const ui = setup(() => (++n === 1 ? old.promise : result(group("nova"))));
  ui.show(true);
  ui.show(true);
  ui.show(false);
  ui.show(true);
  await tick();
  old.resolve(result(group("antiga")));
  await tick();
  assert.equal(n, 2);
  assert.match(ui.html(), /nova:inbound/);
  assert.doesNotMatch(ui.html(), /antiga/);
});
test("troca de sessão invalida 401 tardio e sessão atual expirada encerra painel", async () => {
  const old = Promise.withResolvers();
  const ui = setup(() => old.promise);
  ui.show(true);
  ui.dispose();
  old.resolve(new Response(null, { status: 401 }));
  await tick();
  assert.equal(ui.expired, false);
  const next = setup(async () => new Response(null, { status: 401 }));
  await next.load();
  assert.equal(next.expired, true);
});
test("403 e falha de rede não exibem catálogo local nem vazio", async () => {
  const ui = setup(async () => new Response(null, { status: 403 }));
  await ui.load();
  assert.match(ui.html(), /não tem acesso/);
  const offline = setup(async () => {
    throw Error();
  });
  await offline.load();
  assert.match(offline.html(), /Tentar novamente/);
  assert.doesNotMatch(offline.html(), /Nenhuma regra/);
});
test("exige revisão, impede duplo clique e recarrega versão após 409", async () => {
  const gate = Promise.withResolvers();
  let reads = 0,
    writes = 0;
  const ui = setup((url, opts) => {
    if (!opts.method)
      return result(group("a", ++reads === 1 ? "Antes" : "Depois"));
    writes++;
    assert.equal(opts.body, '{"active":true,"expectedVersion":3}');
    return gate.promise;
  });
  ui.show(true);
  await tick();
  ui.confirm("a");
  assert.equal(writes, 0);
  ui.review("a");
  const done = ui.confirm("a");
  ui.confirm("a");
  ui.send();
  assert.equal(writes, 1);
  assert.doesNotMatch(ui.html(), /Ativação confirmada/);
  gate.resolve(
    Response.json({ error: "Versão desatualizada." }, { status: 409 }),
  );
  await done;
  assert.match(ui.html(), /Versão desatualizada.*Depois/s);
  assert.equal(reads, 2);
});
test("Retry-After bloqueia replay antecipado e mantém mesma intenção", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const attempts = [];
  const ui = setup(async (_, opts) => {
    if (!opts.method) return result(group("a"));
    attempts.push([opts.body, opts.headers["Idempotency-Key"]]);
    return attempts.length === 1
      ? Response.json(
          { error: "processando" },
          { status: 409, headers: { "Retry-After": "2" } },
        )
      : Response.json(
          { error: "A chave de idempotência já foi usada com outro conteúdo." },
          { status: 409 },
        );
  });
  ui.show(true);
  await tick();
  ui.review("a");
  await ui.confirm("a");
  await ui.send();
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(2100);
  await ui.send();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.match(ui.html(), /chave de idempotência/);
});

test("falha de consulta não usa nem grava localStorage", async (t) => {
  let calls = 0;
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      calls++;
      throw Error("Acesso ao armazenamento local");
    },
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete globalThis.localStorage;
  });
  const ui = setup(async () => Response.json({}, { status: 503 }));
  await ui.load();
  assert.equal(calls, 0);
  assert.match(ui.html(), /Tentar novamente/);
});
test("PATCH tardio após mudança de sessão não consulta nem encerra a nova sessão", async () => {
  const old = Promise.withResolvers();
  let reads = 0;
  const ui = setup(async (_, opts) => {
    if (opts.method) return old.promise;
    reads++;
    return result(group("a"));
  });
  ui.show(true);
  await tick();
  ui.review("a");
  const pending = ui.confirm("a");
  ui.dispose();
  const next = setup(async () => result(group("nova")));
  await next.load();
  old.resolve(new Response(null, { status: 401 }));
  await pending;
  assert.equal(reads, 1);
  assert.equal(ui.expired, false);
  assert.match(next.html(), /nova:inbound/);
});
test("o replay histórico não substitui a consulta atual", async () => {
  let attempts = 0;
  const ui = setup(async (_, opts) => {
    if (!opts.method)
      return result(
        group("a", attempts === 2 ? "Estado mais recente" : "Inicial"),
      );
    if (++attempts === 1) throw new Error("timeout");
    return Response.json({
      rule: { id: "a", active: true, version: 3 },
      changed: true,
    });
  });
  ui.show(true);
  await tick();
  ui.review("a");
  await ui.confirm("a");
  await ui.send();
  assert.match(ui.html(), /Resposta recuperada.*Estado mais recente.*Pausada/s);
});

test("fechamento ou cancelamento do modal limpa revisão ativa e impede confirmação tardia", async () => {
  let writes = 0;
  const ui = setup(async (_, opts) => {
    if (!opts.method) return result(group("a"));
    writes++;
    return Response.json({
      rule: { id: "a", active: true, version: 3 },
      changed: true,
    });
  });
  await ui.load();
  ui.review("a");
  ui.clearReview();
  await ui.confirm("a");
  assert.equal(writes, 0);
});

test("fallback de demonstração ativa exclusivamente em 503 DATABASE_NOT_CONFIGURED", async () => {
  let step = 0;
  const responses = [
    () => Response.json({ error: "Indisponível" }, { status: 503 }),
    () => Response.json({ code: "OTHER" }, { status: 503 }),
    () => Response.json({ code: "DATABASE_NOT_CONFIGURED" }, { status: 503 }),
    () => result(group("a")),
  ];
  const ui = setup(async () => responses[step++](), true, {
    fallbackHtml: () => "<section>DEMO_LOCAL_SEM_BANCO</section>",
  });

  // 503 sem código -> erro, sem fallback
  await ui.load();
  assert.equal(ui.isDemoMode(), false);
  assert.match(ui.html(), /Tentar novamente/);
  assert.doesNotMatch(ui.html(), /DEMO_LOCAL_SEM_BANCO/);

  // 503 com outro código -> erro, sem fallback
  await ui.load();
  assert.equal(ui.isDemoMode(), false);
  assert.match(ui.html(), /Tentar novamente/);

  // 503 DATABASE_NOT_CONFIGURED -> único caso que ativa fallback
  await ui.load();
  assert.equal(ui.isDemoMode(), true);
  assert.match(ui.html(), /DEMO_LOCAL_SEM_BANCO/);

  // Retorno normal 200 desativa fallback
  await ui.load();
  assert.equal(ui.isDemoMode(), false);
  assert.match(ui.html(), /a:inbound/);
});

test("pausa exige revisão e envia estado absoluto falso", async () => {
  let body;
  const g = group("a");
  g.rules[0].active = true;
  const ui = setup(async (url, opts) =>
    opts.method
      ? ((body = JSON.parse(opts.body)),
        Response.json({ rule: { id: "a", active: false }, changed: true }))
      : result(g),
  );
  await ui.load();
  ui.review("a");
  assert.match(ui.dialog, /Pausar regra/);
  await ui.confirm("a");
  assert.deepEqual(body, { active: false, expectedVersion: 3 });
});
test("substituição exige intenção explícita e versões das duas regras", async () => {
  let body;
  const g = group("a");
  g.rules[0].active = true;
  g.rules.push({
    ...g.rules[0],
    id: "b",
    name: "Nova",
    active: false,
    canToggle: false,
  });
  const ui = setup(async (url, opts) =>
    opts.method
      ? ((body = JSON.parse(opts.body)),
        Response.json({ rule: { id: "b", active: true }, changed: true }))
      : result(g),
  );
  await ui.load();
  ui.review("b");
  assert.doesNotMatch(ui.dialog, /rule-confirm/);
  ui.review("b", true);
  assert.match(ui.dialog, /Substituir regra ativa/);
  await ui.confirm("b");
  assert.deepEqual(body, {
    active: true,
    expectedVersion: 3,
    replaceActive: { id: "a", expectedVersion: 3 },
  });
});

test("regra inativa com prazo legado zero permite editar para correção, mas não substituir ativa", async () => {
  const g = group("a");
  g.rules[0].active = true;
  g.rules.push({
    ...g.rules[0],
    id: "zero",
    name: "Legada",
    active: false,
    canToggle: false,
    summary: { days: 0 },
  });
  const ui = setup(async () => result(g));
  await ui.load();
  const markup = ui.html();
  assert.match(markup, /rule-edit zero/);
  assert.doesNotMatch(markup, /rule-replace zero/);
});
