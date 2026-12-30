import { chromium } from "playwright";
import { Client } from "pg";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
const db = new Client({ connectionString: process.env.DATABASE_URL_TEST });
assert.match(new URL(process.env.DATABASE_URL_TEST).pathname, /_test$/);
const base = "http://127.0.0.1:3397",
  out = process.env.RULE_SCREENSHOTS;
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
});
const errors = [];
async function session(profile) {
  const token = randomBytes(32).toString("base64url");
  const {
    rows: [user],
  } = await db.query(
    "INSERT INTO usuarios(nome,email,senha_hash,perfil) VALUES ('Equipe editor',$1,$2,$3) RETURNING id",
    [
      randomUUID() + "@luz.example",
      "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
      profile,
    ],
  );
  await db.query(
    "INSERT INTO sessoes(usuario_id,token_hash,expira_em) VALUES ($1,$2,now()+interval '1 hour')",
    [user.id, createHash("sha256").update(token).digest("hex")],
  );
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  await ctx.addCookies([
    { url: base, name: "luz_crm_session", value: token, httpOnly: true },
  ]);
  return { ctx, user };
}
async function open(ctx) {
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(base);
  await nav(p);
  return p;
}
async function nav(p) {
  await p.locator("[data-action=nav][data-id=emails]").click();
  await p.locator("[data-action=email-tab][data-id=automations]").click();
  await p.locator("[data-action=rule-refresh]").waitFor();
}
const action = (p, a) => p.locator('#modal [data-action="' + a + '"]');
async function edit(p, id) {
  await p.locator('[data-action=rule-edit][data-id="' + id + '"]').click();
  await p.locator("#modal-form").waitFor();
}
async function review(p, name) {
  await p.locator("#modal-form [name=name]").fill(name);
  await p.locator("#modal-form button[type=submit]").click();
  await action(p, "rule-save").waitFor();
}
async function save(p) {
  await action(p, "rule-save").click();
  await p
    .locator(".rule-configuration")
    .getByText(/Estado atual consultado/)
    .waitFor();
}
async function shot(p, name, modal = false) {
  if (out)
    await p
      .locator(modal ? "#modal" : "main")
      .screenshot({ path: out + "/" + name + ".png" });
}
try {
  await db.connect();
  const { ctx, user } = await session("administrador");
  const p = await open(ctx);
  const { rows: origins } = await db.query(
    "SELECT id,codigo FROM origens WHERE ativo ORDER BY codigo",
  );
  const origin = origins.find((o) => o.codigo === "whatsapp");
  const {
    rows: [stage],
  } = await db.query("SELECT id FROM etapas_captacao ORDER BY ordem LIMIT 1");
  const {
    rows: [list],
  } = await db.query(
    "INSERT INTO listas_contatos(nome,criado_por_id) VALUES ($1,$2) RETURNING id",
    [randomUUID(), user.id],
  );
  await p.locator("[data-action=rule-new]").click();
  await p.locator("#modal-form").waitFor();
  await p.locator("[name=originId]").selectOption(origin.id);
  await p.locator("[name=classification]").selectOption("outbound");
  await p.locator("[name=stageId]").selectOption(stage.id);
  await p.locator("[name=ownerId]").selectOption(user.id);
  await p.locator("[name=listId]").selectOption(list.id);
  await p.locator("[name=taskText]").fill("Acolher <pessoa>");
  await p.locator("[name=days]").fill("2");
  const name = "Configuração <cadastro> " + randomUUID().slice(0, 5);
  await review(p, name);
  await shot(p, "review", true);
  assert.match(await p.locator("#modal").innerText(), /Equipe editor/);
  assert.equal(await p.locator("#modal cadastro").count(), 0);
  await save(p);
  const {
    rows: [created],
  } = await db.query("SELECT * FROM regras_pos_cadastro WHERE nome=$1", [name]);
  assert.equal(created.ativa, false);
  assert.equal(created.versao, 1);
  assert.equal(created.lista_id, list.id);
  await shot(p, "created");
  const q = await open(ctx);
  await edit(q, created.id);
  await review(q, "Conflito outra aba");
  await edit(p, created.id);
  assert.equal(await p.locator("[name=ownerId]").inputValue(), user.id);
  assert.equal(
    await p.locator("[name=taskText]").inputValue(),
    "Acolher <pessoa>",
  );
  await review(p, "Atualizada");
  await save(p);
  await save(q);
  assert.match(
    await q.locator(".rule-configuration").innerText(),
    /Conflito.*Versão 2/s,
  );
  assert.equal(
    (
      await db.query("SELECT nome FROM regras_pos_cadastro WHERE id=$1", [
        created.id,
      ])
    ).rows[0].nome,
    "Atualizada",
  );
  await shot(q, "version-conflict");
  await p.reload();
  await nav(p);
  await edit(p, created.id);
  assert.equal(await p.locator("[name=name]").inputValue(), "Atualizada");
  await action(p, "close").first().click();
  const attempts = [];
  let lostId;
  await p.route("**/api/post-registration-rules", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push([
      route.request().headers()["idempotency-key"],
      route.request().postData(),
    ]);
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    lostId = (await response.json()).rule.id;
    if (attempts.length === 1) await route.abort();
    else await route.fulfill({ response });
  });
  await p.locator("[data-action=rule-new]").click();
  await review(p, "Resposta perdida");
  await action(p, "rule-save").click();
  await p.locator("[data-action=rule-save-replay]").waitFor();
  await p.locator("[data-action=rule-save-replay]").click();
  await p
    .locator(".rule-configuration")
    .getByText(/Estado atual consultado/)
    .waitFor();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM eventos_auditoria WHERE entidade_id=$1",
        [lostId],
      )
    ).rows[0].n,
    1,
  );
  await shot(p, "recovered");
  const op = await session("operador_captacao");
  const operator = await open(op.ctx);
  assert.equal(await operator.locator("[data-action=rule-new]").count(), 0);
  assert.equal(await operator.locator("[data-action=rule-edit]").count(), 0);
  await shot(operator, "operator");
  await p.setViewportSize({ width: 390, height: 844 });
  await edit(p, created.id);
  await shot(p, "mobile", true);
  assert.ok(
    await p
      .locator("#modal")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await action(p, "close").first().click();

  await p.setViewportSize({ width: 1440, height: 1000 });
  await p
    .locator('[data-action=rule-review][data-id="' + created.id + '"]')
    .click();
  await action(p, "rule-confirm").click();
  await p.locator("[data-action=rule-refresh]").waitFor();
  assert.equal(
    await p
      .locator('[data-action=rule-edit][data-id="' + created.id + '"]')
      .count(),
    0,
  );
  const replacementName = "Substituta " + randomUUID();
  await p.locator("[data-action=rule-new]").click();
  await p.locator("[name=originId]").selectOption(origin.id);
  await p.locator("[name=classification]").selectOption("outbound");
  await review(p, replacementName);
  await save(p);
  const {
    rows: [replacement],
  } = await db.query("SELECT id FROM regras_pos_cadastro WHERE nome=$1", [
    replacementName,
  ]);
  await p
    .locator('[data-action=rule-replace][data-id="' + replacement.id + '"]')
    .click();
  assert.match(await p.locator("#modal").innerText(), /Substituir Atualizada/);
  await action(p, "rule-confirm").click();
  await p.locator("[data-action=rule-refresh]").waitFor();
  const { rows: states } = await db.query(
    "SELECT id,ativa FROM regras_pos_cadastro WHERE id=ANY($1::uuid[])",
    [[created.id, replacement.id]],
  );
  assert.equal(states.find((r) => r.id === created.id).ativa, false);
  assert.equal(states.find((r) => r.id === replacement.id).ativa, true);
  await shot(p, "atomic-replacement");
  await p
    .locator('[data-action=rule-review][data-id="' + replacement.id + '"]')
    .click();
  assert.match(await p.locator("#modal").innerText(), /Pausar regra/);
  await action(p, "rule-confirm").click();
  await p.locator("[data-action=rule-refresh]").waitFor();
  assert.equal(
    (
      await db.query("SELECT ativa FROM regras_pos_cadastro WHERE id=$1", [
        replacement.id,
      ])
    ).rows[0].ativa,
    false,
  );
  await shot(p, "paused");
  assert.deepEqual(errors, []);
  console.log(
    "Editor no navegador aprovado: criação, edição, revisão, recarga, conflito, replay, administrador e operador.",
  );
} finally {
  await db.end();
  await browser.close();
}
