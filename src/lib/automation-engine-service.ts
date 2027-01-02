import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import type { AutomationEvent } from "@/lib/automation-rule-service.ts";
import {
  EmailProviderError,
  extractAddress,
  getEmailProvider,
  type EmailMessage,
  type EmailProvider,
  type EmailSendResult,
} from "@/lib/email-provider.ts";
import { enqueueJob } from "@/lib/job-queue-service.ts";

const STRICT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isStrictUuid(value: unknown): value is string {
  return typeof value === "string" && STRICT_UUID_REGEX.test(value);
}

export const AUTOMATION_JOB_TYPE = "automacao.executar";
export const AUTOMATION_QUEUE_NAME = "automacoes";

export const CADENCE_EXIT_EVENT_TYPE = "captacao.saida_cadencia";
export const OPT_OUT_EVENT_TYPE = "comunicacao.descadastro";
export const CONTRIBUTION_EVENT_TYPE = "financeiro.contribuicao_registrada";

export const CADENCE_EXIT_CANCEL_REASON = "saida_cadencia";
export const OPT_OUT_CANCEL_REASON = "opt_out";

const REGISTRATION_EVENT_TYPES = new Set([
  "captacao.pos_cadastro_concluido",
  "contato.cadastrado",
]);
const STAGE_ENTRY_EVENT_TYPES = new Set(["captacao.etapa_alterada"]);
const CONTRIBUTION_EVENT_TYPES = new Set([
  CONTRIBUTION_EVENT_TYPE,
  "doacao.recebimento_registrado",
  "contribuicao.registrada",
  "financeiro.recebimento_registrado",
]);
const CADENCE_EXIT_EVENT_TYPES = new Set([
  CADENCE_EXIT_EVENT_TYPE,
  "contato.cadencia_saida",
]);
const OPT_OUT_EVENT_TYPES = new Set([OPT_OUT_EVENT_TYPE]);

export type AutomationDb = PrismaClient | Prisma.TransactionClient;

export interface AutomationDomainEventInput {
  id: string;
  tipo: string;
  contatoId: string | null;
  correlacaoId: string;
  criadoEm: Date;
  payload: Record<string, unknown>;
}

export interface ConsumeAutomationEventResult {
  action: "scheduled" | "cancelled_pending" | "ignored";
  eventType: string;
  trigger?: AutomationEvent;
  contactId?: string | null;
  reason?: string;
  matchedRules: number;
  scheduledCount: number;
  blockedOrCancelledCount: number;
  deduplicatedCount: number;
  cancelledCount: number;
  executionIds: string[];
}

export interface ExecuteAutomationResult {
  execucaoId: string;
  outcome:
    | "sent"
    | "blocked"
    | "cancelled"
    | "failed"
    | "skipped"
    | "deferred";
  reason?: string;
  envioId?: string;
}

/**
 * Mapeia o tipo de evento de domínio (`eventos_dominio.tipo`) para o gatilho
 * correspondente em `regras_automacao.tipo_evento`.
 */
export function mapDomainEventToAutomationTrigger(
  eventType: string,
): AutomationEvent | null {
  if (REGISTRATION_EVENT_TYPES.has(eventType)) return "cadastro";
  if (STAGE_ENTRY_EVENT_TYPES.has(eventType)) return "entrada_etapa";
  if (CONTRIBUTION_EVENT_TYPES.has(eventType)) return "contribuicao";
  return null;
}

/**
 * Identifica eventos de domínio que cancelam disparos pendentes do contato
 * (`PB-015` saída da cadência e `PB-011` opt-out).
 */
export function mapDomainEventToCancellationReason(
  eventType: string,
): string | null {
  if (OPT_OUT_EVENT_TYPES.has(eventType)) return OPT_OUT_CANCEL_REASON;
  if (CADENCE_EXIT_EVENT_TYPES.has(eventType))
    return CADENCE_EXIT_CANCEL_REASON;
  return null;
}

/**
 * Garante ativação estritamente não retroativa (PB-036):
 * somente eventos ocorridos estritamente APÓS `regra.ativadaEm` são elegíveis.
 */
export function isEventEligibleForRuleActivation(
  eventCreatedAt: Date,
  ruleActivatedAt: Date | null | undefined,
): boolean {
  if (!ruleActivatedAt) return false;
  const eventMs = eventCreatedAt.getTime();
  const activatedMs = ruleActivatedAt.getTime();
  if (!Number.isFinite(eventMs) || !Number.isFinite(activatedMs)) return false;
  return eventMs > activatedMs;
}

/** Verifica compatibilidade dos filtros opcionais de origem, classificação e etapa. */
export function matchesAutomationRuleConditions(
  rule: {
    tipoEvento: string;
    origemId: string | null;
    classificacao: string | null;
    etapaCaptacaoId: string | null;
  },
  contact: {
    origemId: string;
    classificacao: string;
  },
  eventStageId: string | null,
): boolean {
  if (rule.origemId && rule.origemId !== contact.origemId) return false;
  if (rule.classificacao && rule.classificacao !== contact.classificacao)
    return false;
  if (
    rule.tipoEvento === "entrada_etapa" &&
    rule.etapaCaptacaoId &&
    rule.etapaCaptacaoId !== eventStageId
  )
    return false;
  return true;
}

/** Calcula o instante previsto de disparo com base no atraso da regra. */
export function computeAutomationScheduledFor(
  eventCreatedAt: Date,
  delayMinutes: number,
): Date {
  const safeMinutes = Math.max(0, Math.trunc(delayMinutes));
  return new Date(eventCreatedAt.getTime() + safeMinutes * 60_000);
}

/** Chave natural determinística na fila durável para uma execução de automação. */
export function buildAutomationExecutionJobDedupKey(
  executionId: string,
): string {
  if (!isStrictUuid(executionId)) {
    throw new RangeError("executionId deve ser um UUID válido.");
  }
  return `automacao:execucao:${executionId}`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );
}

function formatCurrencyBrl(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^R\$/i.test(trimmed)) return trimmed;
    const numeric = Number(trimmed.replace(",", "."));
    if (Number.isFinite(numeric)) {
      return numeric.toLocaleString("pt-BR", {
        style: "currency",
        currency: "BRL",
      });
    }
  }
  return null;
}

/** Interpola placeholders `{{variavel}}` recusando dados obrigatórios ausentes. */
export function renderAutomationTemplate(
  template: string,
  variables: Record<string, string | null | undefined>,
): { ok: true; text: string } | { ok: false; missingVariable: string } {
  let missing: string | null = null;
  const text = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const value = variables[key];
    if (value === undefined || value === null || String(value).trim() === "") {
      if (!missing) missing = key;
      return "";
    }
    return String(value).trim();
  });
  if (missing) return { ok: false, missingVariable: missing };
  return { ok: true, text };
}

export function buildAutomationEmailMessage(input: {
  recipientEmail: string;
  subject: string;
  body: string;
  executionId: string;
  ruleId: string;
  correlationId: string;
}): EmailMessage {
  const safeSubject = escapeHtml(input.subject);
  const paragraphs = input.body
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map(
      (block) =>
        `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#2f3a2f;">${escapeHtml(block).replace(/\r?\n/g, "<br>")}</p>`,
    )
    .join("");

  const html = [
    "<!doctype html>",
    '<html lang="pt-BR">',
    "<body style=\"margin:0;padding:24px;background:#f4f3ef;font-family:'Segoe UI',Arial,sans-serif;color:#2f3a2f;\">",
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2dfd7;border-radius:10px;overflow:hidden;">',
    '<tr><td style="padding:20px 28px;background:#2f5233;color:#ffffff;font-size:14px;font-weight:600;">CRM Luz da Esperança</td></tr>',
    `<tr><td style="padding:26px 28px;">${paragraphs || `<p style="margin:0;font-size:15px;line-height:1.6;color:#2f3a2f;">${escapeHtml(input.body)}</p>`}</td></tr>`,
    `<tr><td style="padding:14px 28px;background:#f9f8f5;border-top:1px solid #ece9e1;font-size:12px;color:#6e7268;">${safeSubject}</td></tr>`,
    "</table>",
    "</body>",
    "</html>",
  ].join("");

  return {
    to: input.recipientEmail,
    subject: input.subject,
    text: input.body,
    html,
    idempotencyKey: `automacao:${input.executionId}`,
    correlationId: input.correlationId,
    tags: {
      flow: "automation_rule",
      ruleId: input.ruleId,
      executionId: input.executionId,
    },
  };
}

/**
 * Cancela atomicamente apenas execuções ainda `agendada` de um contato
 * (saída da cadência PB-015 ou opt-out PB-011), preservando estados terminais
 * para respeitar as triggers de imutabilidade (`SQLSTATE 55000`).
 */
export async function cancelPendingAutomationExecutionsForContact(
  db: AutomationDb,
  input: {
    contactId: string;
    reason: string;
    cancelledByEventId?: string | null;
    now?: Date;
  },
): Promise<{ cancelledCount: number; cancelledIds: string[] }> {
  if (!isStrictUuid(input.contactId)) {
    return { cancelledCount: 0, cancelledIds: [] };
  }
  const eventId =
    input.cancelledByEventId && isStrictUuid(input.cancelledByEventId)
      ? input.cancelledByEventId
      : null;

  const rows = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE automacao_execucoes
    SET
      status = 'cancelada',
      cancelada_em = COALESCE(${input.now ?? null}::timestamptz, clock_timestamp()),
      motivo_status = ${input.reason}::varchar,
      cancelada_por_evento_id = ${eventId}::uuid
    WHERE contato_id = ${input.contactId}::uuid
      AND status = 'agendada'
    RETURNING id
  `;

  return {
    cancelledCount: rows.length,
    cancelledIds: rows.map((r) => r.id),
  };
}

function resolveContactIdFromEvent(
  evento: AutomationDomainEventInput,
): string | null {
  if (evento.contatoId && isStrictUuid(evento.contatoId)) {
    return evento.contatoId;
  }
  const payloadContactId = evento.payload?.contatoId;
  if (typeof payloadContactId === "string" && isStrictUuid(payloadContactId)) {
    return payloadContactId;
  }
  return null;
}

async function resolveStageIdForEvent(
  prisma: PrismaClient,
  evento: AutomationDomainEventInput,
  fallbackStageId: string,
): Promise<string> {
  const explicitId = evento.payload?.etapaCaptacaoId;
  if (typeof explicitId === "string" && isStrictUuid(explicitId)) {
    return explicitId;
  }
  const stageCode =
    typeof evento.payload?.etapaNova === "string"
      ? evento.payload.etapaNova.trim()
      : "";
  if (stageCode) {
    const stage = await prisma.etapaCaptacao.findUnique({
      where: { codigo: stageCode },
      select: { id: true },
    });
    if (stage) return stage.id;
  }
  return fallbackStageId;
}

/**
 * Consome um evento de domínio proveniente da Outbox (`caixa_saida` → `outbox.publicar`):
 * - Em eventos de cancelamento (`captacao.saida_cadencia` / `comunicacao.descadastro`),
 *   cancela execuções ainda `agendada` do contato vinculando `cancelada_por_evento_id`.
 * - Em eventos disparadores (`cadastro`, `entrada_etapa`, `contribuicao`), seleciona
 *   exclusivamente regras `ativa` cujo `ativada_em < evento.criado_em` (estritamente
 *   não retroativo) e grava `automacao_execucoes` de forma idempotente com
 *   `ON CONFLICT (regra_id, evento_id, contato_id) DO NOTHING`, enfileirando o job
 *   `automacao.executar` na fila durável (`fila_trabalhos`).
 */
export async function consumeAutomationDomainEvent(
  prisma: PrismaClient,
  evento: AutomationDomainEventInput,
  options: { now?: Date } = {},
): Promise<ConsumeAutomationEventResult> {
  const cancelReason = mapDomainEventToCancellationReason(evento.tipo);
  if (cancelReason) {
    const contactId = resolveContactIdFromEvent(evento);
    if (!contactId) {
      return {
        action: "ignored",
        eventType: evento.tipo,
        contactId: null,
        reason: "missing_contact",
        matchedRules: 0,
        scheduledCount: 0,
        blockedOrCancelledCount: 0,
        deduplicatedCount: 0,
        cancelledCount: 0,
        executionIds: [],
      };
    }
    const cancelled = await cancelPendingAutomationExecutionsForContact(prisma, {
      contactId,
      reason: cancelReason,
      cancelledByEventId: evento.id,
      now: options.now,
    });
    return {
      action: "cancelled_pending",
      eventType: evento.tipo,
      contactId,
      reason: cancelReason,
      matchedRules: 0,
      scheduledCount: 0,
      blockedOrCancelledCount: 0,
      deduplicatedCount: 0,
      cancelledCount: cancelled.cancelledCount,
      executionIds: cancelled.cancelledIds,
    };
  }

  const trigger = mapDomainEventToAutomationTrigger(evento.tipo);
  if (!trigger) {
    return {
      action: "ignored",
      eventType: evento.tipo,
      reason: "unmapped_event",
      matchedRules: 0,
      scheduledCount: 0,
      blockedOrCancelledCount: 0,
      deduplicatedCount: 0,
      cancelledCount: 0,
      executionIds: [],
    };
  }

  const contactId = resolveContactIdFromEvent(evento);
  if (!contactId) {
    return {
      action: "ignored",
      eventType: evento.tipo,
      trigger,
      contactId: null,
      reason: "missing_contact",
      matchedRules: 0,
      scheduledCount: 0,
      blockedOrCancelledCount: 0,
      deduplicatedCount: 0,
      cancelledCount: 0,
      executionIds: [],
    };
  }

  const contact = await prisma.contato.findFirst({
    where: { id: contactId, excluidoEm: null },
    select: {
      id: true,
      origemId: true,
      classificacao: true,
      etapaCaptacaoId: true,
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        orderBy: [{ vigenteDesde: "desc" }],
        take: 1,
        select: { situacao: true },
      },
      episodiosPerda: {
        where: { encerradoEm: null },
        take: 1,
        select: { id: true },
      },
    },
  });

  if (!contact) {
    return {
      action: "ignored",
      eventType: evento.tipo,
      trigger,
      contactId,
      reason: "contact_not_found",
      matchedRules: 0,
      scheduledCount: 0,
      blockedOrCancelledCount: 0,
      deduplicatedCount: 0,
      cancelledCount: 0,
      executionIds: [],
    };
  }

  const eventStageId =
    trigger === "entrada_etapa"
      ? await resolveStageIdForEvent(prisma, evento, contact.etapaCaptacaoId)
      : null;

  // Filtro estritamente não retroativo: ativada_em < evento.criado_em.
  const candidateRules = await prisma.regraAutomacao.findMany({
    where: {
      status: "ativa",
      tipoEvento: trigger,
      ativadaEm: { not: null, lt: evento.criadoEm },
    },
    orderBy: [{ criadoEm: "asc" }, { id: "asc" }],
  });

  const matchedRules = candidateRules.filter(
    (rule) =>
      isEventEligibleForRuleActivation(evento.criadoEm, rule.ativadaEm) &&
      matchesAutomationRuleConditions(rule, contact, eventStageId),
  );

  if (matchedRules.length === 0) {
    return {
      action: "scheduled",
      eventType: evento.tipo,
      trigger,
      contactId,
      matchedRules: 0,
      scheduledCount: 0,
      blockedOrCancelledCount: 0,
      deduplicatedCount: 0,
      cancelledCount: 0,
      executionIds: [],
    };
  }

  const isOptOut =
    contact.preferenciasComunicacao[0]?.situacao === "descadastrado";
  const isOutsideCadence =
    trigger !== "contribuicao" && contact.episodiosPerda.length > 0;

  let scheduledCount = 0;
  let blockedOrCancelledCount = 0;
  let deduplicatedCount = 0;
  const executionIds: string[] = [];

  for (const rule of matchedRules) {
    const scheduledFor = computeAutomationScheduledFor(
      evento.criadoEm,
      rule.atrasoMinutos,
    );

    const outcome = await prisma.$transaction(async (tx) => {
      if (isOptOut) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO automacao_execucoes (
            regra_id,
            versao_regra,
            evento_id,
            contato_id,
            correlacao_id,
            agendado_para,
            status,
            bloqueada_em,
            motivo_status
          )
          VALUES (
            ${rule.id}::uuid,
            ${rule.versao}::integer,
            ${evento.id}::uuid,
            ${contact.id}::uuid,
            ${evento.correlacaoId}::uuid,
            ${scheduledFor}::timestamptz,
            'bloqueada',
            COALESCE(${options.now ?? null}::timestamptz, clock_timestamp()),
            ${OPT_OUT_CANCEL_REASON}::varchar
          )
          ON CONFLICT (regra_id, evento_id, contato_id) DO NOTHING
          RETURNING id
        `;
        return rows.length > 0
          ? { kind: "blocked" as const, id: rows[0].id }
          : { kind: "deduplicated" as const, id: null };
      }

      if (isOutsideCadence) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO automacao_execucoes (
            regra_id,
            versao_regra,
            evento_id,
            contato_id,
            correlacao_id,
            agendado_para,
            status,
            cancelada_em,
            motivo_status
          )
          VALUES (
            ${rule.id}::uuid,
            ${rule.versao}::integer,
            ${evento.id}::uuid,
            ${contact.id}::uuid,
            ${evento.correlacaoId}::uuid,
            ${scheduledFor}::timestamptz,
            'cancelada',
            COALESCE(${options.now ?? null}::timestamptz, clock_timestamp()),
            ${CADENCE_EXIT_CANCEL_REASON}::varchar
          )
          ON CONFLICT (regra_id, evento_id, contato_id) DO NOTHING
          RETURNING id
        `;
        return rows.length > 0
          ? { kind: "cancelled" as const, id: rows[0].id }
          : { kind: "deduplicated" as const, id: null };
      }

      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO automacao_execucoes (
          regra_id,
          versao_regra,
          evento_id,
          contato_id,
          correlacao_id,
          agendado_para,
          status
        )
        VALUES (
          ${rule.id}::uuid,
          ${rule.versao}::integer,
          ${evento.id}::uuid,
          ${contact.id}::uuid,
          ${evento.correlacaoId}::uuid,
          ${scheduledFor}::timestamptz,
          'agendada'
        )
        ON CONFLICT (regra_id, evento_id, contato_id) DO NOTHING
        RETURNING id
      `;

      if (rows.length === 0) {
        return { kind: "deduplicated" as const, id: null };
      }

      const execId = rows[0].id;
      await enqueueJob(tx, {
        tipo: AUTOMATION_JOB_TYPE,
        fila: AUTOMATION_QUEUE_NAME,
        prioridade: 45,
        chaveDeduplicacao: buildAutomationExecutionJobDedupKey(execId),
        eventoDominioId: evento.id,
        correlacaoId: evento.correlacaoId,
        disponivelEm: scheduledFor,
        payload: {
          execucaoId: execId,
          regraId: rule.id,
          versaoRegra: rule.versao,
          eventoId: evento.id,
          contatoId: contact.id,
        },
      });

      return { kind: "scheduled" as const, id: execId };
    });

    if (outcome.kind === "scheduled") {
      scheduledCount += 1;
      executionIds.push(outcome.id);
    } else if (outcome.kind === "blocked" || outcome.kind === "cancelled") {
      blockedOrCancelledCount += 1;
      executionIds.push(outcome.id);
    } else {
      deduplicatedCount += 1;
    }
  }

  return {
    action: "scheduled",
    eventType: evento.tipo,
    trigger,
    contactId,
    matchedRules: matchedRules.length,
    scheduledCount,
    blockedOrCancelledCount,
    deduplicatedCount,
    cancelledCount: 0,
    executionIds,
  };
}

/**
 * Rede de segurança do agendador do worker: enfileira `automacao.executar`
 * (idempotente via `chaveDeduplicacao`) para execuções `agendada` já vencidas.
 */
export async function scheduleDueAutomationExecutions(
  prisma: PrismaClient,
  options: { now?: Date; limit: number; correlationId: string },
): Promise<{ enqueued: number; deduplicated: number }> {
  const dueRows = await prisma.$queryRaw<
    Array<{
      id: string;
      regra_id: string;
      versao_regra: number;
      evento_id: string;
      contato_id: string;
      correlacao_id: string;
      agendado_para: Date;
    }>
  >`
    WITH referencia AS (
      SELECT COALESCE(${options.now ?? null}::timestamptz, clock_timestamp()) AS agora
    )
    SELECT
      e.id,
      e.regra_id,
      e.versao_regra,
      e.evento_id,
      e.contato_id,
      e.correlacao_id,
      e.agendado_para
    FROM automacao_execucoes AS e
    CROSS JOIN referencia AS r
    WHERE e.status = 'agendada'
      AND e.agendado_para <= r.agora
    ORDER BY e.agendado_para ASC, e.id ASC
    LIMIT ${options.limit}::integer
  `;

  let enqueued = 0;
  let deduplicated = 0;

  for (const row of dueRows) {
    const res = await enqueueJob(prisma, {
      tipo: AUTOMATION_JOB_TYPE,
      fila: AUTOMATION_QUEUE_NAME,
      prioridade: 45,
      chaveDeduplicacao: buildAutomationExecutionJobDedupKey(row.id),
      eventoDominioId: row.evento_id,
      correlacaoId: row.correlacao_id || options.correlationId,
      disponivelEm: options.now ?? row.agendado_para,
      payload: {
        execucaoId: row.id,
        regraId: row.regra_id,
        versaoRegra: Number(row.versao_regra),
        eventoId: row.evento_id,
        contatoId: row.contato_id,
      },
    });
    if (res.deduplicated) deduplicated += 1;
    else enqueued += 1;
  }

  return { enqueued, deduplicated };
}

interface PreparedAutomationDispatch {
  execucaoId: string;
  regraId: string;
  eventoId: string;
  contatoId: string;
  correlacaoId: string;
  envioId: string;
  provider: EmailProvider;
  emailMessage: EmailMessage;
}

/**
 * Executa uma `automacao_execucoes` vencida em 3 fases sem I/O externo dentro
 * de `$transaction`:
 * 1. Fase 1 (TX curta 1): trava execução + revalida regra ativa/versão, contato,
 *    opt-out (`FOR SHARE` na ordem PB-058), saída da cadência, suspensão e template;
 *    cria `envios` (`origem_tipo = 'automacao'`) e marca `processando`.
 * 2. Fase 2 (fora de TX): envia pelo `EmailProvider` configurado.
 * 3. Fase 3 (TX curta 2): grava `envio_tentativas`, conclui `envios` e transita
 *    `automacao_execucoes` para `enviada` ou `falha` + auditoria sanitizada.
 */
export async function executeAutomationExecution(
  prisma: PrismaClient,
  execucaoId: string,
  options: { now?: Date; emailProvider?: EmailProvider } = {},
): Promise<ExecuteAutomationResult> {
  if (!isStrictUuid(execucaoId)) {
    return { execucaoId, outcome: "skipped", reason: "invalid_execution_id" };
  }

  const now = options.now ?? new Date();

  const phase1 = await prisma.$transaction(
    async (
      tx,
    ): Promise<
      | { kind: "done"; result: ExecuteAutomationResult }
      | { kind: "dispatch"; prepared: PreparedAutomationDispatch }
    > => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          regra_id: string;
          versao_regra: number;
          evento_id: string;
          contato_id: string;
          correlacao_id: string;
          agendado_para: Date;
          status: string;
        }>
      >`
        SELECT
          id,
          regra_id,
          versao_regra,
          evento_id,
          contato_id,
          correlacao_id,
          agendado_para,
          status
        FROM automacao_execucoes
        WHERE id = ${execucaoId}::uuid
        FOR UPDATE
      `;

      const exec = locked[0];
      if (!exec || exec.status !== "agendada") {
        return {
          kind: "done",
          result: {
            execucaoId,
            outcome: "skipped",
            reason: exec ? `status_${exec.status}` : "not_found",
          },
        };
      }

      const scheduledFor =
        exec.agendado_para instanceof Date
          ? exec.agendado_para
          : new Date(exec.agendado_para);
      if (scheduledFor.getTime() > now.getTime()) {
        return {
          kind: "done",
          result: {
            execucaoId,
            outcome: "deferred",
            reason: "not_due_yet",
          },
        };
      }

      const markCancelled = async (reason: string) => {
        await tx.automacaoExecucao.updateMany({
          where: { id: exec.id, status: "agendada" },
          data: { status: "cancelada", canceladaEm: now, motivoStatus: reason },
        });
        return {
          kind: "done" as const,
          result: { execucaoId: exec.id, outcome: "cancelled" as const, reason },
        };
      };

      const markBlocked = async (reason: string) => {
        await tx.automacaoExecucao.updateMany({
          where: { id: exec.id, status: "agendada" },
          data: { status: "bloqueada", bloqueadaEm: now, motivoStatus: reason },
        });
        return {
          kind: "done" as const,
          result: { execucaoId: exec.id, outcome: "blocked" as const, reason },
        };
      };

      const markFailed = async (reason: string) => {
        await tx.automacaoExecucao.updateMany({
          where: { id: exec.id, status: "agendada" },
          data: { status: "falha", falhouEm: now, motivoStatus: reason },
        });
        return {
          kind: "done" as const,
          result: { execucaoId: exec.id, outcome: "failed" as const, reason },
        };
      };

      const rule = await tx.regraAutomacao.findUnique({
        where: { id: exec.regra_id },
      });
      if (
        !rule ||
        rule.status !== "ativa" ||
        rule.versao !== Number(exec.versao_regra)
      ) {
        return markCancelled("regra_inativa_ou_atualizada");
      }

      // Mesma ordem de locks de respostas_aplicar_descadastro (PB-058):
      // contatos -> preferencias_comunicacao.
      const contactRows = await tx.$queryRaw<
        Array<{
          id: string;
          nome: string;
          email: string | null;
          excluido_em: Date | null;
          origem_nome: string;
          etapa_nome: string;
        }>
      >`
        SELECT
          c.id,
          c.nome,
          c.email,
          c.excluido_em,
          o.nome AS origem_nome,
          e.nome AS etapa_nome
        FROM contatos AS c
        INNER JOIN origens AS o ON o.id = c.origem_id
        INNER JOIN etapas_captacao AS e ON e.id = c.etapa_captacao_id
        WHERE c.id = ${exec.contato_id}::uuid
        FOR SHARE OF c
      `;
      const contact = contactRows[0];
      if (!contact || contact.excluido_em) {
        return markBlocked("contato_indisponivel");
      }

      const prefRows = await tx.$queryRaw<Array<{ situacao: string }>>`
        SELECT situacao
        FROM preferencias_comunicacao
        WHERE contato_id = ${contact.id}::uuid
          AND canal = 'email'
          AND vigente_desde <= clock_timestamp()
          AND (vigente_ate IS NULL OR vigente_ate > clock_timestamp())
        ORDER BY vigente_desde DESC, criado_em DESC
        LIMIT 1
        FOR SHARE
      `;
      const preference = prefRows[0];
      if (preference?.situacao === "descadastrado") {
        return markBlocked(OPT_OUT_CANCEL_REASON);
      }
      if (preference?.situacao !== "permitido") {
        return markBlocked("preferencia_ausente");
      }

      if (rule.tipoEvento !== "contribuicao") {
        const openLoss = await tx.episodioPerda.findFirst({
          where: { contatoId: contact.id, encerradoEm: null },
          select: { id: true },
        });
        if (openLoss) {
          return markCancelled(CADENCE_EXIT_CANCEL_REASON);
        }

        const suspendedPlan = await tx.planoAdesao.findFirst({
          where: { contatoId: contact.id, status: "suspenso" },
          select: { id: true },
        });
        if (suspendedPlan) {
          return markBlocked("doador_suspenso");
        }
      }

      if (!contact.email?.trim()) {
        return markBlocked("email_invalido");
      }
      let normalizedEmail: string;
      try {
        normalizedEmail = extractAddress(contact.email);
      } catch {
        return markBlocked("email_invalido");
      }

      const domainEvent = await tx.eventoDominio.findUnique({
        where: { id: exec.evento_id },
        select: { payload: true },
      });
      const eventPayload =
        domainEvent?.payload &&
        typeof domainEvent.payload === "object" &&
        !Array.isArray(domainEvent.payload)
          ? (domainEvent.payload as Record<string, unknown>)
          : {};

      const templateVariables: Record<string, string | null> = {
        nome: contact.nome,
        origem: contact.origem_nome,
        etapa: contact.etapa_nome,
        valor: formatCurrencyBrl(
          eventPayload.valor ?? eventPayload.valorRecebido ?? eventPayload.amount,
        ),
        recibo:
          typeof eventPayload.recibo === "string"
            ? eventPayload.recibo
            : typeof eventPayload.codigoRecibo === "string"
              ? eventPayload.codigoRecibo
              : null,
      };

      const renderedSubject = renderAutomationTemplate(
        rule.assunto,
        templateVariables,
      );
      if (!renderedSubject.ok) {
        return markFailed(`dado_ausente:${renderedSubject.missingVariable}`);
      }
      const renderedBody = renderAutomationTemplate(
        rule.corpo,
        templateVariables,
      );
      if (!renderedBody.ok) {
        return markFailed(`dado_ausente:${renderedBody.missingVariable}`);
      }

      let provider: EmailProvider;
      try {
        provider = options.emailProvider ?? getEmailProvider();
      } catch {
        return markFailed("provedor_email_indisponivel");
      }

      const emailMessage = buildAutomationEmailMessage({
        recipientEmail: normalizedEmail,
        subject: renderedSubject.text,
        body: renderedBody.text,
        executionId: exec.id,
        ruleId: rule.id,
        correlationId: exec.correlacao_id,
      });

      const contentDigest = createHash("sha256")
        .update(`${renderedSubject.text}\n${renderedBody.text}`)
        .digest("hex");

      const envio = await tx.envio.create({
        data: {
          origemTipo: "automacao",
          canal: "email",
          contatoId: contact.id,
          eventoDominioId: exec.evento_id,
          emailDestino: normalizedEmail,
          nomeDestino: contact.nome.trim() || null,
          assunto: renderedSubject.text.slice(0, 180),
          hashConteudo: contentDigest,
          estado: "pendente",
          chaveIdempotencia: emailMessage.idempotencyKey,
        },
      });

      await tx.automacaoExecucao.updateMany({
        where: { id: exec.id, status: "agendada" },
        data: { status: "processando" },
      });

      return {
        kind: "dispatch",
        prepared: {
          execucaoId: exec.id,
          regraId: rule.id,
          eventoId: exec.evento_id,
          contatoId: contact.id,
          correlacaoId: exec.correlacao_id,
          envioId: envio.id,
          provider,
          emailMessage,
        },
      };
    },
  );

  if (phase1.kind === "done") {
    return phase1.result;
  }

  const { prepared } = phase1;
  const startedAt = Date.now();
  let sent: EmailSendResult | undefined;
  let errorCode: string | undefined;
  let transient = false;

  try {
    sent = await prepared.provider.send(prepared.emailMessage);
  } catch (error) {
    errorCode =
      error instanceof EmailProviderError ? error.code : "EMAIL_SEND_FAILED";
    transient = error instanceof EmailProviderError ? error.transient : true;
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  const finishedAt = options.now ?? new Date();

  return prisma.$transaction(async (tx): Promise<ExecuteAutomationResult> => {
    if (sent) {
      await tx.envioTentativa.create({
        data: {
          envioId: prepared.envioId,
          numeroTentativa: 1,
          resultado: "aceito",
          provedor: sent.driver,
          mensagemProvedorId: sent.providerMessageId,
          detalhe: sent.simulated
            ? "Envio de automação simulado aceito em desenvolvimento."
            : "Envio de automação aceito pelo provedor configurado.",
          duracaoMs: durationMs,
          metadados: {
            flow: "automation_rule",
            ruleId: prepared.regraId,
            executionId: prepared.execucaoId,
            simulated: sent.simulated,
          },
        },
      });

      await tx.envio.updateMany({
        where: { id: prepared.envioId, estado: "pendente" },
        data: {
          estado: "aceito",
          provedor: sent.driver,
          mensagemProvedorId: sent.providerMessageId,
          aceitoEm: new Date(sent.acceptedAt),
        },
      });

      await tx.automacaoExecucao.updateMany({
        where: { id: prepared.execucaoId, status: "processando" },
        data: {
          status: "enviada",
          envioId: prepared.envioId,
          executadaEm: finishedAt,
        },
      });

      await recordAuditEvent(
        {
          actorType: "sistema",
          actorId: null,
          contactId: prepared.contatoId,
          action: "automacao.execucao_enviada",
          entityType: "automacao_execucoes",
          entityId: prepared.execucaoId,
          correlationId: prepared.correlacaoId,
          after: {
            regraId: prepared.regraId,
            eventoId: prepared.eventoId,
            envioId: prepared.envioId,
            provedor: sent.driver,
          },
        },
        tx,
      );

      return {
        execucaoId: prepared.execucaoId,
        outcome: "sent",
        envioId: prepared.envioId,
      };
    }

    const safeCode = (errorCode ?? "EMAIL_SEND_FAILED").slice(0, 80);
    const safeReason = transient
      ? "Falha transitória ao enviar e-mail de automação."
      : "Falha definitiva ao enviar e-mail de automação.";

    await tx.envioTentativa.create({
      data: {
        envioId: prepared.envioId,
        numeroTentativa: 1,
        resultado: transient ? "falha_transitoria" : "falha",
        provedor: prepared.provider.driver,
        codigoErro: safeCode,
        detalhe: safeReason,
        duracaoMs: durationMs,
        metadados: {
          flow: "automation_rule",
          ruleId: prepared.regraId,
          executionId: prepared.execucaoId,
          transient,
        },
      },
    });

    await tx.envio.updateMany({
      where: { id: prepared.envioId, estado: "pendente" },
      data: {
        estado: "falha",
        falhouEm: finishedAt,
        motivoFalha: safeReason,
        codigoErroProvedor: safeCode,
      },
    });

    await tx.automacaoExecucao.updateMany({
      where: { id: prepared.execucaoId, status: "processando" },
      data: {
        status: "falha",
        falhouEm: finishedAt,
        motivoStatus: safeCode,
      },
    });

    await recordAuditEvent(
      {
        actorType: "sistema",
        actorId: null,
        contactId: prepared.contatoId,
        action: "automacao.execucao_falhou",
        entityType: "automacao_execucoes",
        entityId: prepared.execucaoId,
        correlationId: prepared.correlacaoId,
        after: {
          regraId: prepared.regraId,
          eventoId: prepared.eventoId,
          envioId: prepared.envioId,
          codigoErro: safeCode,
        },
      },
      tx,
    );

    return {
      execucaoId: prepared.execucaoId,
      outcome: "failed",
      reason: safeCode,
      envioId: prepared.envioId,
    };
  });
}
