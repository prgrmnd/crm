import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { chromium } from "playwright";

const databaseUrl =
  process.env.DATABASE_URL_TEST ||
  process.env.DATABASE_URL ||
  "postgresql://crm_test:crm_test@127.0.0.1:55432/crm_test";
const browserUrl = process.env.CRM_BROWSER_URL || "http://127.0.0.1:3108";
const root = fileURLToPath(new URL("../", import.meta.url));

async function startServer(t) {
  const server = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      "3108",
    ],
    {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL || databaseUrl,
      },
    },
  );
  let serverLog = "";
  server.stdout.on("data", (chunk) => (serverLog += chunk));
  server.stderr.on("data", (chunk) => (serverLog += chunk));
  const closed = new Promise((resolve) => server.once("close", resolve));
  t.after(async () => {
    server.kill();
    await closed;
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) break;
    if (serverLog.includes("Ready in")) {
      const response = await fetch(browserUrl, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return browserUrl;
    }
    await delay(100);
  }
  throw new Error(`Next indisponível em ${browserUrl}.\n${serverLog}`);
}

function ensureAdmin() {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  return (async () => {
    try {
      const existing = await pool.query("SELECT EXISTS (SELECT 1 FROM usuarios) AS has_users");
      if (existing.rows[0].has_users) return;
      const result = spawnSync(
        process.execPath,
        ["scripts/bootstrap-admin.mjs"],
        {
          cwd: root,
          env: {
            ...process.env,
            DATABASE_URL: databaseUrl,
            BOOTSTRAP_ADMIN_NAME: "Marina Costa",
            BOOTSTRAP_ADMIN_EMAIL: "admin@example.com",
            BOOTSTRAP_ADMIN_PASSWORD: "SenhaForte@2026",
          },
          encoding: "utf8",
        },
      );
      assert.equal(
        result.status,
        0,
        `Falha ao criar administrador: ${result.stderr || result.stdout}`,
      );
    } finally {
      await pool.end();
    }
  })();
}

test("conversão exige vencimento 1..28 e registra apenas o plano no banco", async (t) => {
  await ensureAdmin();
  const url = process.env.CRM_BROWSER_URL || (await startServer(t));
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH ||
      (process.platform === "win32"
        ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        : undefined),
    headless: true,
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1050 },
    });
    const login = await context.request.post(`${url}/api/auth/login`, {
      data: { email: "admin@example.com", password: "SenhaForte@2026" },
    });
    assert.equal(login.status(), 200, await login.text());

    const email = `doador-${randomUUID()}@example.com`;
    const created = await context.request.post(`${url}/api/contacts`, {
      headers: { "Idempotency-Key": randomUUID() },
      data: {
        name: "Doador de Teste 45",
        email,
        origin: "Site",
        funnel: "inbound",
      },
    });
    assert.equal(created.status(), 201, await created.text());
    const contactId = (await created.json()).contact.id;

    const page = await context.newPage();
    await page.goto(url);
    await page.locator('[data-action="nav"][data-id="contacts"]').click();
    await page.locator("#search").fill(email);
    await page
      .locator(`[data-action="profile"][data-id="${contactId}"]`)
      .first()
      .click();
    await page.locator('[data-action="convert"][data-id="' + contactId + '"]').click();

    const modal = page.locator("#modal");
    assert.equal(await modal.locator("[name=mode]").inputValue(), "Recorrente");
    assert.equal(await modal.locator("[name=due] option").count(), 29);
    assert.equal(
      await modal.locator("[name=due] option").last().getAttribute("value"),
      "28",
    );
    assert.match(
      await modal.textContent(),
      /sem gerar lançamento financeiro antecipado/,
    );

    await modal.locator("[name=amount]").fill("175");
    await modal.locator("[name=due]").evaluate((element) => {
      const option = document.createElement("option");
      option.value = "29";
      option.textContent = "29";
      element.append(option);
      element.value = "29";
    });
    await modal.locator('button[type="submit"]').click();
    assert.match(
      await modal.locator(".error").textContent(),
      /vencimento entre 1 e 28/i,
    );

    await modal.locator("[name=mode]").selectOption("Pontual");
    await modal.locator("[name=due]").waitFor({ state: "hidden" });
    await modal.locator("#f-due-help").waitFor({ state: "hidden" });
    assert.match(
      await modal.textContent(),
      /sem gerar lançamento financeiro antecipado/,
    );
    await modal.locator("[name=mode]").selectOption("Recorrente");
    await modal.locator("[name=due]").waitFor({ state: "visible" });
    await modal.locator("#f-due-help").waitFor({ state: "visible" });
    await modal.locator("[name=due]").selectOption("10");
    await modal.locator('button[type="submit"]').click();
    await page.waitForFunction(() =>
      document.querySelector("#modal")?.textContent?.includes("Adesão formalizada"),
    );
    const finalText = await modal.textContent();
    assert.match(finalText, /Adesão formalizada sem lançamento financeiro antecipado/);
    assert.match(finalText, /Compromisso: R\$[\s ]*175,00 · Recorrente · Dia 10/);

    const pool = new pg.Pool({ connectionString: databaseUrl });
    try {
      const plan = await pool.query(
        `SELECT modalidade, valor_pactuado::text, dia_vencimento
           FROM planos_adesao WHERE contato_id = $1`,
        [contactId],
      );
      assert.equal(plan.rows.length, 1);
      assert.deepEqual(plan.rows[0], {
        modalidade: "Recorrente",
        valor_pactuado: "175.00",
        dia_vencimento: 10,
      });

      const audit = await pool.query(
        `SELECT COUNT(*)::int AS total FROM eventos_auditoria
          WHERE contato_id = $1
            AND acao = 'Conversão em doador'
            AND motivo ILIKE '%adesão%'`,
        [contactId],
      );
      assert.ok(audit.rows[0].total >= 1);

      const event = await pool.query(
        `SELECT COUNT(*)::int AS total FROM eventos_dominio
          WHERE contato_id = $1 AND tipo = 'adesao.plano_formalizado'`,
        [contactId],
      );
      assert.equal(event.rows[0].total, 1);

      const history = await pool.query(
        `SELECT COUNT(*)::int AS total FROM contatos_etapas WHERE contato_id = $1`,
        [contactId],
      );
      assert.ok(history.rows[0].total >= 1);

      const financial = await pool.query(
        `SELECT table_schema, table_name FROM information_schema.tables
          WHERE table_type = 'BASE TABLE'
            AND (table_name ~* '(doacao|doação|pagamento|lancamento|lançamento|receita|financeir)'
              OR table_name LIKE 'donations%' OR table_name LIKE 'payments%')`,
      );
      for (const table of financial.rows) {
        const count = await pool.query(
          `SELECT COUNT(*)::int AS total FROM "${table.table_schema}"."${table.table_name}"
            WHERE contato_id = $1 OR contact_id = $1`,
          [contactId],
        );
        assert.equal(count.rows[0].total, 0);
      }
    } finally {
      await pool.end();
    }
  } finally {
    await browser.close();
  }
});
