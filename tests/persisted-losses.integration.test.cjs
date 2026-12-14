const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, after } = require("node:test");

let prisma;
after(async () => prisma?.$disconnect());

test("datas de perdas usam o calendário civil de São Paulo", async () => {
  const { lossCivilDate, nextLossCivilDate } =
    await import("../src/lib/loss-dates.mjs");
  for (const [instant, today, tomorrow] of [
    ["2026-01-01T02:59:59Z", "2025-12-31", "2026-01-01"],
    ["2026-02-01T02:59:59Z", "2026-01-31", "2026-02-01"],
    ["2026-02-01T03:00:00Z", "2026-02-01", "2026-02-02"],
  ]) {
    assert.equal(lossCivilDate(new Date(instant)), today);
    assert.equal(nextLossCivilDate(new Date(instant)), tomorrow);
  }
});

test(
  "API de perdas preserva histórico e é transacional sob concorrência",
  {
    skip: !process.env.DATABASE_URL_TEST,
  },
  async (t) => {
    const [
      { createLossFixture },
      { NextRequest },
      list,
      detail,
      loss,
      auth,
      database,
      service,
    ] = await Promise.all([
      import("./helpers/loss-fixture.mjs"),
      import("next/server"),
      import("../src/app/api/contacts/route.ts"),
      import("../src/app/api/contacts/[id]/route.ts"),
      import("../src/app/api/contacts/[id]/perdas/route.ts"),
      import("../src/lib/auth-service.ts"),
      import("../src/lib/prisma.ts"),
      import("../src/lib/loss-service.ts"),
    ]);
    const f = await createLossFixture(t);
    prisma = database.getPrismaClient();
    const context = { params: Promise.resolve({ id: f.contactId }) };
    const headers = { cookie: `${auth.SESSION_COOKIE}=${f.token}` };
    const url = `http://localhost/api/contacts/${f.contactId}`;
    const get = async () => {
      const response = await detail.GET(
        new NextRequest(url, { headers }),
        context,
      );
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data.contact;
    };
    const listContacts = async (params) => {
      const response = await list.GET(
        new NextRequest(
          `http://localhost/api/contacts?ids=${f.contactId}&${params}`,
          { headers },
        ),
      );
      assert.equal(response.status, 200);
      return (await response.json()).contacts;
    };
    const send = (input, requestHeaders = headers, target = context) =>
      loss.POST(
        new NextRequest(url + "/perdas", {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(input),
        }),
        target,
      );
    const { lossCivilDate, nextLossCivilDate } =
      await import("../src/lib/loss-dates.mjs");
    const now = new Date();
    const today = lossCivilDate(now);
    const tomorrow = nextLossCivilDate(now);
    const oldHistory = await f.history();
    const start = await get();
    assert.equal(start.cadenceExit, undefined);
    assert.equal((await listContacts("tab=perdas")).length, 0);
    const exit = {
      action: "exit",
      exitDate: today,
      reasonCode: "sem_retorno",
      version: start.version,
    };
    assert.equal((await send(exit, {})).status, 401);
    assert.equal(
      (
        await send(exit, headers, {
          params: Promise.resolve({ id: randomUUID() }),
        })
      ).status,
      404,
    );
    for (const invalid of [
      { reasonCode: "invalido" },
      { reasonCode: "outros" },
      { exitDate: "2026-02-30" },
    ]) {
      assert.equal((await send({ ...exit, ...invalid })).status, 400);
    }
    const actor = await auth.getActiveSession(f.token);
    const rollback = (input) =>
      prisma.$transaction((tx) =>
        service.updateLossLifecycle(
          tx,
          actor,
          f.contactId,
          input,
          "uuid-invalido",
        ),
      );
    await assert.rejects(rollback(exit));
    assert.equal((await f.episodes()).length, 0);
    assert.equal((await get()).version, start.version);

    const results = await Promise.all([send(exit), send(exit)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    const afterExit = await get();
    const episode = afterExit.cadenceExit;
    assert.equal(afterExit.stage, start.stage);
    assert.deepEqual(await f.history(), oldHistory);
    assert.equal(episode.captureStageName, "Reconhecimento do problema");
    assert.equal(episode.stage, 1);
    assert.equal((await listContacts("tab=captacao")).length, 0);
    assert.deepEqual(
      (
        await listContacts(
          `tab=perdas&lossReason=Sem+retorno&funnel=Inbound&period=${today.slice(0, 7)}`,
        )
      )[0].cadenceExit,
      episode,
    );
    assert.equal(
      (await listContacts("tab=perdas&lossReason=Outros")).length,
      0,
    );
    assert.equal((await listContacts("tab=perdas&funnel=Outbound")).length, 0);
    const mutate = async (action, fields = {}) => {
      const contact = await get();
      return send({
        action,
        version: contact.version,
        episodeId: episode.episodeId,
        ...fields,
      });
    };
    assert.equal((await mutate("move", { stage: 8 })).status, 400);
    assert.equal(
      (await mutate("move", { stage: 1, episodeId: randomUUID() })).status,
      409,
    );
    for (const followUpDate of ["2025-01-01", today, "2026-02-30"]) {
      assert.equal(
        (await mutate("move", { stage: 2, followUpDate })).status,
        400,
      );
    }
    assert.equal(
      (await mutate("move", { stage: 2, followUpDate: tomorrow })).status,
      200,
    );
    assert.equal((await get()).cadenceExit.followUpDate, tomorrow);
    assert.equal((await mutate("move", { stage: 1 })).status, 200);
    const moved = await get();
    assert.equal(moved.cadenceExit.followUpDate, undefined);
    assert.equal(moved.cadenceExit.stage, episode.stage);
    assert.equal(moved.stage, start.stage);
    assert.deepEqual(await f.history(), oldHistory);

    assert.equal((await mutate("resume", { reason: "" })).status, 400);
    const resume = {
      action: "resume",
      reason: "Retomar",
      version: moved.version,
      episodeId: episode.episodeId,
    };
    const move = { ...resume, action: "move", stage: 3 };
    await assert.rejects(
      prisma.$transaction((tx) =>
        service.updateLossLifecycle(
          tx,
          actor,
          f.contactId,
          resume,
          randomUUID(),
          new Date("2025-12-31T23:59:59Z"),
        ),
      ),
    );
    await assert.rejects(rollback({ ...resume, stage: 2 }));
    assert.deepEqual(await f.history(), oldHistory);
    assert.equal((await f.episodes())[0].encerrado_em, null);
    assert.equal((await get()).version, moved.version);
    const race = await Promise.all([send(resume), send(resume), send(move)]);
    assert.deepEqual(race.map(({ status }) => status).sort(), [200, 409, 409]);
    if ((await get()).cadenceExit)
      assert.equal((await mutate("resume", { reason: "Retomar" })).status, 200);
    assert.equal((await mutate("move", { stage: 1 })).status, 409);
    assert.equal((await get()).cadenceExit, undefined);
    assert.deepEqual(await f.history(), oldHistory);
    assert.equal((await listContacts("tab=perdas")).length, 0);
    assert.equal((await listContacts("tab=captacao")).length, 1);
    assert.equal((await send(exit)).status, 409);

    const current = await get();
    assert.equal(
      (await send({ ...exit, version: current.version })).status,
      200,
    );
    const second = await get();
    assert.equal(
      (
        await send({
          ...resume,
          version: second.version,
          episodeId: second.cadenceExit.episodeId,
          stage: 2,
        })
      ).status,
      200,
    );
    assert.equal((await get()).stage, 2);
    const history = await f.history();
    assert.deepEqual(history.slice(0, 1), oldHistory);
    assert.equal(history.length, 2);
    assert.equal(history[1].etapa_anterior_id, oldHistory[0].etapa_id);
    const episodes = await f.episodes();
    assert.equal(episodes.length, 2);
    assert.ok(episodes.every(({ encerrado_em }) => encerrado_em));
    assert.equal(
      history[1].etapa_anterior_id,
      episodes[0].etapa_captacao_saida_id,
    );
    const audits = await f.audits();
    assert.equal(
      audits.filter((action) => action === "contato.cadencia_saida").length,
      2,
    );
    assert.equal(
      audits.filter((action) => action === "contato.cadencia_retomada").length,
      2,
    );
    assert.ok(audits.includes("contato.etapa_perda_alterada"));
    const events = await prisma.eventoDominio.count({
      where: { contatoId: f.contactId },
    });
    assert.equal(events, 0);
  },
);

test(
  "entrada em perdas e movimentação de captação não aceitam a mesma versão",
  {
    skip: !process.env.DATABASE_URL_TEST,
  },
  async (t) => {
    const [
      { createLossFixture },
      { lossCivilDate },
      database,
      loss,
      capture,
      auth,
    ] = await Promise.all([
      import("./helpers/loss-fixture.mjs"),
      import("../src/lib/loss-dates.mjs"),
      import("../src/lib/prisma.ts"),
      import("../src/lib/loss-service.ts"),
      import("../src/lib/contact-service.ts"),
      import("../src/lib/auth-service.ts"),
    ]);
    const f = await createLossFixture(t);
    prisma = database.getPrismaClient();
    const id = f.contactId;
    const actor = await auth.getActiveSession(f.token);
    const contact = () => prisma.contato.findUniqueOrThrow({ where: { id } });
    const before = await contact();
    const enterLoss = (version) =>
      prisma.$transaction((tx) =>
        loss.updateLossLifecycle(
          tx,
          actor,
          id,
          {
            action: "exit",
            version,
            exitDate: lossCivilDate(),
            reasonCode: "sem_retorno",
          },
          randomUUID(),
        ),
      );
    const [exit, move] = await Promise.allSettled([
      enterLoss(before.versao),
      prisma.$transaction((tx) =>
        capture.moveContactStageInDatabase(
          tx,
          actor,
          id,
          // PB-013: a movimentação exige anotação.
          { stage: 2, version: before.versao, note: "Avançou na cadência" },
          randomUUID(),
        ),
      ),
    ]);
    assert.equal(
      [exit, move].filter(({ status }) => status === "fulfilled").length,
      1,
    );
    const failed = [exit, move].find(({ status }) => status === "rejected");
    assert.equal(failed.reason.status, 409);
    if (exit.status === "rejected") await enterLoss((await contact()).versao);
    const [episode] = await f.episodes();
    assert.equal(
      episode.etapa_captacao_saida_id,
      (await contact()).etapaCaptacaoId,
    );
    assert.equal((await f.episodes()).length, 1);
  },
);
