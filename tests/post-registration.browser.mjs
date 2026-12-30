// Executar com Next local ligado ao mesmo banco descartável vazio e migrado.
import { chromium } from "playwright";
import { Client } from "pg";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";

const connectionString = process.env.DATABASE_URL_TEST;
const url = new URL(connectionString);
assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /_test$/);
const base = "http://127.0.0.1:3397";
const db = new Client({ connectionString });
const out = process.env.RULE_SCREENSHOTS;
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
});
const errors = [];
const api = "**/api/post-registration-rules";
async function session(profile) {
  const token = randomBytes(32).toString("base64url");
  const {
    rows: [{ id }],
  } = await db.query(
    "INSERT INTO usuarios(nome,email,senha_hash,perfil) VALUES ('Equipe Teste',$1,$2,$3) RETURNING id",
    [
      randomUUID() + "@luz.example",
      "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
      profile,
    ],
  );
  await db.query(
    "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
    [id, createHash("sha256").update(token).digest("hex")],
  );
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  await ctx.addCookies([
    { url: base, name: "luz_crm_session", value: token, httpOnly: true },
  ]);
  return ctx;
}
async function open(ctx) {
  const p = await ctx.newPage();
  p.setDefaultTimeout(9000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (msg) => {
    if (
      msg.type() === "error" &&
      !msg.text().startsWith("Failed to load resource")
    )
      errors.push(msg.text());
  });
  p.on("response", (r) => {
    if (
      r.status() >= 400 &&
      !(
        r.url().includes("/post-registration-rules") &&
        [409, 503].includes(r.status())
      )
    )
      errors.push(r.status() + " " + new URL(r.url()).pathname);
  });
  await p.goto(base);
  await navigate(p);
  return p;
}
async function navigate(p) {
  await p.locator("[data-action=nav][data-id=emails]").click();
  await p.locator("[data-action=email-tab][data-id=automations]").click();
  await p.locator(".intake-rules [data-action=rule-refresh]").waitFor();
}
const panel = (p) => p.locator(".intake-rules");
async function shot(p, name, el = panel(p)) {
  assert.ok(await el.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), name);
  if (out) await el.screenshot({ path: out + "/" + name + ".png" });
}
const clickRule = (p, id) =>
  panel(p)
    .locator('[data-action=rule-review][data-id="' + id + '"]')
    .click();
const confirm = (p) => p.locator("[data-action=rule-confirm]").click();
const ready = (p) => panel(p).locator("[data-action=rule-refresh]").waitFor();
async function seed(origin, name, days = 2) {
  const {
    rows: [{ id }],
  } = await db.query(
    "INSERT INTO regras_pos_cadastro(nome,origem_id,classificacao,tarefa_texto,tarefa_prazo_dias,versao) VALUES ($1,$2,'inbound','Ligar',$3,3) RETURNING id",
    [name, origin, days],
  );
  return id;
}
try {
  await db.connect();
  const ctx = await session("administrador");
  const p = await open(ctx);
  assert.match(await panel(p).innerText(), /Nenhuma regra/);
  await shot(p, "empty");
  const {
    rows: [site, instagram],
  } = await db.query(
    "SELECT id FROM origens WHERE codigo IN ('site','instagram') ORDER BY codigo DESC",
  );
  const a = await seed(site.id, "Acolhimento digital"),
    b = await seed(site.id, "Retorno da equipe");
  await seed(instagram.id, "Contato <inicial>", 0);
  const c = await seed(instagram.id, "Acompanhamento");
  const { promise, resolve } = Promise.withResolvers();
  await p.route(
    api,
    async (route) => {
      await promise;
      await route.continue();
    },
    { times: 1 },
  );
  const reload = () => panel(p).locator("[data-action=rule-refresh]").click();
  await reload();
  await panel(p)
    .getByText(/Consultando regras/)
    .waitFor();
  await shot(p, "loading");
  resolve();
  await ready(p);
  assert.match(await panel(p).innerText(), /Contato <inicial>/);
  assert.equal(await panel(p).locator("inicial").count(), 0);
  assert.equal(await panel(p).getByText("Revisar e ativar").count(), 3);
  await shot(p, "groups");
  const q = await open(ctx);
  await clickRule(q, b);
  await clickRule(p, a);
  await shot(p, "review", p.locator("#modal"));
  await confirm(p);
  await ready(p);
  assert.match(await panel(p).innerText(), /Alteração de estado confirmada/);
  await shot(p, "success");
  await confirm(q);
  await ready(q);
  assert.match(
    await panel(q).innerText(),
    /Já existe uma regra ativa para esta origem/,
  );
  assert.match(
    await panel(q)
      .locator("article")
      .filter({ hasText: "Acolhimento digital" })
      .innerText(),
    /Ativa/,
  );
  await shot(q, "conflict");
  await p.reload();
  await navigate(p);
  assert.match(
    await panel(p)
      .locator("article")
      .filter({ hasText: "Acolhimento digital" })
      .innerText(),
    /Ativa/,
  );
  await p.route(api, (route) => route.fulfill({ status: 503, json: {} }), {
    times: 1,
  });
  await reload();
  await panel(p).getByRole("alert").waitFor();
  await shot(p, "failure");
  await reload();
  await ready(p);
  const attempts = [];
  await p.route(api + "/" + c + "/status", async (route) => {
    const req = route.request();
    attempts.push([req.headers()["idempotency-key"], req.postData()]);
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    if (attempts.length === 1) await route.abort();
    else await route.fulfill({ response });
  });
  await clickRule(p, c);
  await confirm(p);
  await panel(p).getByText("Recuperar resposta").click();
  await ready(p);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts.length, 2);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM eventos_auditoria WHERE entidade_id=$1",
        [c],
      )
    ).rows[0].n,
    1,
  );
  const op = await open(await session("operador_captacao"));
  assert.equal(await panel(op).getByText("Revisar e ativar").count(), 0);
  await shot(op, "operator");
  await op.setViewportSize({ width: 390, height: 844 });
  await shot(op, "mobile");
  assert.deepEqual(errors, []);
  console.log("Fluxo de navegador aprovado");
} finally {
  console.log(errors);
  await db.end();
  await browser.close();
}
