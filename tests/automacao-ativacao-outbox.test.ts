import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import {
  AUTOMATION_JOB_TYPE,
  buildAutomationEmailMessage,
  buildAutomationExecutionJobDedupKey,
  CADENCE_EXIT_CANCEL_REASON,
  CADENCE_EXIT_EVENT_TYPE,
  computeAutomationScheduledFor,
  CONTRIBUTION_EVENT_TYPE,
  isEventEligibleForRuleActivation,
  mapDomainEventToAutomationTrigger,
  mapDomainEventToCancellationReason,
  matchesAutomationRuleConditions,
  OPT_OUT_CANCEL_REASON,
  OPT_OUT_EVENT_TYPE,
  renderAutomationTemplate,
} from "../src/lib/automation-engine-service.ts";
import { SESSION_COOKIE } from "../src/lib/auth-service.ts";
import { PATCH as patchStatus } from "../src/app/api/automation-rules/[id]/status/route.ts";
import { runWorkerCycle } from "../src/lib/worker-service.ts";

describe("Issue #95 [PB-036]: regras puras do motor de automação e contratos HTTP", () => {
  it("mapeia eventos de domínio disparadores e de cancelamento corretamente", () => {
    assert.equal(
      mapDomainEventToAutomationTrigger("captacao.pos_cadastro_concluido"),
      "cadastro",
    );
    assert.equal(
      mapDomainEventToAutomationTrigger("contato.cadastrado"),
      "cadastro",
    );
    assert.equal(
      mapDomainEventToAutomationTrigger("captacao.etapa_alterada"),
      "entrada_etapa",
    );
    assert.equal(
      mapDomainEventToAutomationTrigger(CONTRIBUTION_EVENT_TYPE),
      "contribuicao",
    );
    assert.equal(
      mapDomainEventToAutomationTrigger("doacao.recebimento_registrado"),
      "contribuicao",
    );
    assert.equal(
      mapDomainEventToAutomationTrigger("adesao.plano_formalizado"),
      null,
    );

    assert.equal(
      mapDomainEventToCancellationReason(CADENCE_EXIT_EVENT_TYPE),
      CADENCE_EXIT_CANCEL_REASON,
    );
    assert.equal(
      mapDomainEventToCancellationReason("contato.cadencia_saida"),
      CADENCE_EXIT_CANCEL_REASON,
    );
    assert.equal(
      mapDomainEventToCancellationReason(OPT_OUT_EVENT_TYPE),
      OPT_OUT_CANCEL_REASON,
    );
    assert.equal(
      mapDomainEventToCancellationReason("captacao.etapa_alterada"),
      null,
    );
  });

  it("aplica corte estritamente não retroativo (evento.criadoEm > regra.ativadaEm)", () => {
    const activatedAt = new Date("2027-01-02T12:00:00.000Z");
    const before = new Date("2027-01-02T11:59:59.999Z");
    const exact = new Date("2027-01-02T12:00:00.000Z");
    const after = new Date("2027-01-02T12:00:00.001Z");

    assert.equal(isEventEligibleForRuleActivation(before, activatedAt), false);
    assert.equal(isEventEligibleForRuleActivation(exact, activatedAt), false);
    assert.equal(isEventEligibleForRuleActivation(after, activatedAt), true);
    assert.equal(isEventEligibleForRuleActivation(after, null), false);
    assert.equal(isEventEligibleForRuleActivation(after, undefined), false);
  });

  it("avalia filtros de origem, classificação e etapa sem falsos positivos", () => {
    const originA = randomUUID();
    const originB = randomUUID();
    const stageA = randomUUID();
    const stageB = randomUUID();

    const contact = { origemId: originA, classificacao: "inbound" };

    assert.equal(
      matchesAutomationRuleConditions(
        {
          tipoEvento: "cadastro",
          origemId: null,
          classificacao: null,
          etapaCaptacaoId: null,
        },
        contact,
        null,
      ),
      true,
    );
    assert.equal(
      matchesAutomationRuleConditions(
        {
          tipoEvento: "cadastro",
          origemId: originB,
          classificacao: "inbound",
          etapaCaptacaoId: null,
        },
        contact,
        null,
      ),
      false,
    );
    assert.equal(
      matchesAutomationRuleConditions(
        {
          tipoEvento: "cadastro",
          origemId: originA,
          classificacao: "outbound",
          etapaCaptacaoId: null,
        },
        contact,
        null,
      ),
      false,
    );
    assert.equal(
      matchesAutomationRuleConditions(
        {
          tipoEvento: "entrada_etapa",
          origemId: originA,
          classificacao: "inbound",
          etapaCaptacaoId: stageA,
        },
        contact,
        stageA,
      ),
      true,
    );
    assert.equal(
      matchesAutomationRuleConditions(
        {
          tipoEvento: "entrada_etapa",
          origemId: originA,
          classificacao: "inbound",
          etapaCaptacaoId: stageA,
        },
        contact,
        stageB,
      ),
      false,
    );
  });

  it("calcula agendamento, chave de deduplicação, renderização de variáveis e escape HTML", () => {
    const eventTime = new Date("2027-01-02T12:00:00.000Z");
    assert.equal(
      computeAutomationScheduledFor(eventTime, 0).toISOString(),
      "2027-01-02T12:00:00.000Z",
    );
    assert.equal(
      computeAutomationScheduledFor(eventTime, 90).toISOString(),
      "2027-01-02T13:30:00.000Z",
    );

    const execId = randomUUID();
    assert.equal(
      buildAutomationExecutionJobDedupKey(execId),
      `automacao:execucao:${execId}`,
    );
    assert.throws(
      () => buildAutomationExecutionJobDedupKey("invalido"),
      RangeError,
    );

    const ok = renderAutomationTemplate(
      "Olá, {{ nome }}! Origem {{origem}}, etapa {{etapa}}, valor {{valor}}.",
      {
        nome: "Ana <script>",
        origem: "Site",
        etapa: "Primeiro contato",
        valor: "R$ 50,00",
      },
    );
    assert.deepEqual(ok, {
      ok: true,
      text: "Olá, Ana <script>! Origem Site, etapa Primeiro contato, valor R$ 50,00.",
    });

    const missing = renderAutomationTemplate("Recibo {{recibo}}", {
      recibo: null,
    });
    assert.deepEqual(missing, { ok: false, missingVariable: "recibo" });

    const email = buildAutomationEmailMessage({
      recipientEmail: "ana@exemplo.org",
      subject: "Bem-vinda, <Ana>",
      body: "Olá <script>alert(1)</script>!",
      executionId: execId,
      ruleId: randomUUID(),
      correlationId: randomUUID(),
    });
    assert.equal(email.idempotencyKey, `automacao:${execId}`);
    assert.doesNotMatch(email.html ?? "", /<script>/);
    assert.match(email.html ?? "", /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it("PATCH /api/automation-rules/:id/status impõe ordem 401 -> 503 e cabeçalhos obrigatórios", async () => {
    const prevDb = process.env.DATABASE_URL;
    const id = randomUUID();
    const params = { params: Promise.resolve({ id }) };
    try {
      delete process.env.DATABASE_URL;

      const corr1 = randomUUID();
      const reqAnon = new NextRequest(
        `http://localhost/api/automation-rules/${id}/status`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-correlation-id": corr1,
          },
          body: JSON.stringify({ status: "ativa", expectedVersion: 1 }),
        },
      );
      const res401 = await patchStatus(reqAnon, params);
      assert.equal(res401.status, 401);
      assert.equal(res401.headers.get("cache-control"), "private, no-store");
      assert.equal(res401.headers.get("x-correlation-id"), corr1);

      const corr2 = randomUUID();
      const reqAuthed = new NextRequest(
        `http://localhost/api/automation-rules/${id}/status`,
        {
          method: "PATCH",
          headers: {
            cookie: `${SESSION_COOKIE}=token-qualquer`,
            "content-type": "application/json",
            "x-correlation-id": corr2,
          },
          body: JSON.stringify({ status: "ativa", expectedVersion: 1 }),
        },
      );
      const res503 = await patchStatus(reqAuthed, params);
      assert.equal(res503.status, 503);
      assert.equal(res503.headers.get("cache-control"), "private, no-store");
      assert.equal(res503.headers.get("x-correlation-id"), corr2);
      assert.equal((await res503.json()).code, "DATABASE_NOT_CONFIGURED");
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  it("worker executa handler padrão de outbox.publicar para cancelar pendentes e automacao.executar", async () => {
    const now = new Date("2027-01-02T14:00:00.000Z");
    const eventId = randomUUID();
    const contactId = randomUUID();
    const execId = randomUUID();
    const corrId = randomUUID();
    let cancelQueryExecuted = false;
    let execClaimed = false;
    let claimStep = 0;

    const makeRow = (id: string, tipo: string, payload: Record<string, unknown>, eventoDominioId: string | null) => ({
      id,
      criado_em: now.toISOString(),
      atualizado_em: now.toISOString(),
      tipo,
      fila: tipo === AUTOMATION_JOB_TYPE ? "automacoes" : "outbox",
      prioridade: 45,
      situacao: "processando",
      payload,
      chave_deduplicacao: null,
      evento_dominio_id: eventoDominioId,
      correlacao_id: corrId,
      tentativas: 1,
      max_tentativas: 5,
      backoff_base_segundos: 30,
      disponivel_em: now.toISOString(),
      reservado_por: "worker-auto-unit",
      reservado_em: now.toISOString(),
      lease_ate: new Date(now.getTime() + 60_000).toISOString(),
      lease_token: randomUUID(),
      concluido_em: null,
      falhou_em: null,
      cancelado_em: null,
      ultimo_erro: null,
      resultado: null,
    });

    const job1 = makeRow(
      randomUUID(),
      "outbox.publicar",
      { eventoId: eventId },
      eventId,
    );
    const job2 = makeRow(
      randomUUID(),
      AUTOMATION_JOB_TYPE,
      { execucaoId: execId },
      eventId,
    );

    const fakePrisma = {
      eventoDominio: {
        findUnique: async () => ({
          id: eventId,
          tipo: CADENCE_EXIT_EVENT_TYPE,
          versaoEsquema: 1,
          agregadoTipo: "EpisodioPerda",
          agregadoId: randomUUID(),
          contatoId: contactId,
          correlacaoId: corrId,
          criadoEm: now,
          payload: { contatoId: contactId },
        }),
      },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: async (strings: TemplateStringsArray) => {
            const sql = strings.join("?");
            if (sql.includes("FROM automacao_execucoes") && sql.includes("FOR UPDATE")) {
              execClaimed = true;
              return [{ id: execId, status: "cancelada" }];
            }
            return [];
          },
        }),
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        if (sql.includes("UPDATE automacao_execucoes") && sql.includes("status = 'cancelada'")) {
          cancelQueryExecuted = true;
          return [{ id: execId }];
        }
        if (sql.includes("f.situacao = 'pendente'") && sql.includes("FOR UPDATE OF f SKIP LOCKED")) {
          claimStep += 1;
          if (claimStep === 1) return [job1];
          if (claimStep === 2) return [job2];
          return [];
        }
        if (sql.includes("situacao = 'concluido'")) {
          return [{ ...(claimStep === 1 ? job1 : job2), situacao: "concluido" }];
        }
        return [];
      },
    } as unknown as Parameters<typeof runWorkerCycle>[0];

    const cycle = await runWorkerCycle(fakePrisma, {
      workerId: "worker-auto-unit",
      now,
      batchSize: 5,
      enableOutboxRelay: false,
      enableCampaignScheduler: false,
      enableImportScheduler: false,
      enableAutomationScheduler: false,
      enableDelinquencyScheduler: false,
    });

    assert.equal(cycle.queue.claimed, 2);
    assert.equal(cycle.queue.completed, 2);
    assert.equal(cancelQueryExecuted, true);
    assert.equal(execClaimed, true);
  });
});
