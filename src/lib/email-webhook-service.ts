import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Estados canônicos de entrega do Hub Central de Envios (PB-065 / #73 e INFRA-01 / #126).
 */
export type EmailDeliveryStatus = "aceito" | "entregue" | "falha";

export interface NormalizedEmailWebhookEvent {
  eventId: string;
  providerMessageId: string;
  status: EmailDeliveryStatus;
  occurredAt: string;
  reason: string | null;
  recipient: string | null;
  rawType: string;
}

export interface WebhookProcessResult {
  deduplicated: boolean;
  applied: boolean;
  eventId: string;
  providerMessageId: string;
  previousStatus: EmailDeliveryStatus | null;
  currentStatus: EmailDeliveryStatus;
}

export interface EmailDeliveryRecord {
  providerMessageId: string;
  status: EmailDeliveryStatus;
  updatedAt: string;
  reason: string | null;
  recipient: string | null;
  eventIds: string[];
}

/**
 * Contrato de persistência idempotente de eventos de webhook.
 *
 * TODO(#73 / PB-065): Assim que a migration do Hub Central de Envios (`envios`
 * e trilha de tentativas/deduplicação) for mergeada na `develop`, implementar
 * `PrismaEmailDeliveryStore` aqui e torná-lo o store padrão em `getEmailDeliveryStore()`.
 */
export interface EmailDeliveryStore {
  recordWebhookEvent(
    event: NormalizedEmailWebhookEvent,
  ): Promise<WebhookProcessResult>;
}

export class EmailWebhookError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "EmailWebhookError";
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_TOLERANCE_SECONDS = 300;
const MAX_TOLERANCE_SECONDS = 3600;
const MAX_ID_LENGTH = 255;
const MAX_REASON_LENGTH = 500;

const STATUS_ALIASES: Record<string, EmailDeliveryStatus> = {
  aceito: "aceito",
  accepted: "aceito",
  queued: "aceito",
  sent: "aceito",
  "email.sent": "aceito",
  "email.queued": "aceito",
  entregue: "entregue",
  delivered: "entregue",
  "email.delivered": "entregue",
  falha: "falha",
  failed: "falha",
  bounce: "falha",
  bounced: "falha",
  hard_bounce: "falha",
  soft_bounce: "falha",
  dropped: "falha",
  rejected: "falha",
  complained: "falha",
  "email.bounced": "falha",
  "email.failed": "falha",
  "email.complained": "falha",
  "email.delivery_delayed": "falha",
};

export function normalizeDeliveryStatus(
  rawType: unknown,
): EmailDeliveryStatus | null {
  if (typeof rawType !== "string") return null;
  const normalized = rawType.trim().toLowerCase();
  return STATUS_ALIASES[normalized] ?? null;
}

/**
 * Regras monotônicas de transição de estado de entrega para evitar regressões
 * causadas por webhooks recebidos fora de ordem.
 */
export function canTransitionDeliveryStatus(
  current: EmailDeliveryStatus | null,
  next: EmailDeliveryStatus,
): boolean {
  if (current === null) return true;
  if (current === next) return false;
  if (current === "aceito") return next === "entregue" || next === "falha";
  if (current === "entregue") return next === "falha";
  return false;
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseTimestampSeconds(raw: string | null): number | null {
  if (!raw?.trim()) return null;
  if (!/^\d{9,12}$/.test(raw.trim())) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function resolveWebhookToleranceSeconds(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.CRM_EMAIL_WEBHOOK_TOLERANCE_SECONDS?.trim();
  if (!raw) return DEFAULT_TOLERANCE_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TOLERANCE_SECONDS;
  return Math.min(parsed, MAX_TOLERANCE_SECONDS);
}

/**
 * Gera cabeçalhos assinados no formato padrão CRM (`HMAC-SHA256` sobre
 * `${timestamp}.${rawBody}`). Útil para gateways internos e testes.
 */
export function signCrmWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): {
  timestamp: string;
  signature: string;
} {
  const timestamp = String(timestampSeconds);
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  return {
    timestamp,
    signature: `sha256=${digest}`,
  };
}

/**
 * Gera cabeçalho assinado no formato Svix/Resend (`v1,<base64>`).
 */
export function signSvixWebhookPayload(
  rawBody: string,
  secret: string,
  svixId: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): {
  svixId: string;
  svixTimestamp: string;
  svixSignature: string;
} {
  const svixTimestamp = String(timestampSeconds);
  const key = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  const digest = createHmac("sha256", key)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`, "utf8")
    .digest("base64");
  return {
    svixId,
    svixTimestamp,
    svixSignature: `v1,${digest}`,
  };
}

export function verifyEmailWebhookSignature(input: {
  rawBody: string;
  headers: Headers;
  secret?: string;
  toleranceSeconds?: number;
  nowMs?: number;
}): void {
  const secret = input.secret?.trim();
  if (!secret) {
    throw new EmailWebhookError(
      "WEBHOOK_NOT_CONFIGURED",
      "Segredo de webhook de e-mail não configurado.",
      503,
    );
  }

  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);

  // 1. Formato padrão CRM: x-crm-webhook-timestamp + x-crm-webhook-signature
  const crmSignature = input.headers.get("x-crm-webhook-signature")?.trim();
  const crmTimestampRaw = input.headers.get("x-crm-webhook-timestamp")?.trim();
  if (crmSignature || crmTimestampRaw) {
    const timestamp = parseTimestampSeconds(crmTimestampRaw ?? null);
    if (timestamp === null || Math.abs(nowSeconds - timestamp) > tolerance) {
      throw new EmailWebhookError(
        "INVALID_WEBHOOK_SIGNATURE",
        "Timestamp do webhook inválido ou expirado.",
        401,
      );
    }
    const expectedHex = createHmac("sha256", secret)
      .update(`${timestamp}.${input.rawBody}`, "utf8")
      .digest("hex");

    const candidates = (crmSignature ?? "")
      .split(/[\s,]+/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => part.replace(/^(sha256|v1)=/i, "").toLowerCase());

    const matched = candidates.some((candidate) =>
      safeEqualUtf8(candidate, expectedHex),
    );
    if (!matched) {
      throw new EmailWebhookError(
        "INVALID_WEBHOOK_SIGNATURE",
        "Assinatura do webhook inválida.",
        401,
      );
    }
    return;
  }

  // 2. Formato Svix / Resend: svix-id + svix-timestamp + svix-signature
  const svixId = input.headers.get("svix-id")?.trim();
  const svixTimestampRaw = input.headers.get("svix-timestamp")?.trim();
  const svixSignature = input.headers.get("svix-signature")?.trim();
  if (svixId && svixTimestampRaw && svixSignature) {
    const timestamp = parseTimestampSeconds(svixTimestampRaw);
    if (timestamp === null || Math.abs(nowSeconds - timestamp) > tolerance) {
      throw new EmailWebhookError(
        "INVALID_WEBHOOK_SIGNATURE",
        "Timestamp Svix inválido ou expirado.",
        401,
      );
    }
    const key = secret.startsWith("whsec_")
      ? Buffer.from(secret.slice("whsec_".length), "base64")
      : Buffer.from(secret, "utf8");
    const expectedBase64 = createHmac("sha256", key)
      .update(`${svixId}.${timestamp}.${input.rawBody}`, "utf8")
      .digest("base64");

    const candidates = svixSignature
      .split(/\s+/)
      .map((part) => part.trim())
      .filter((part) => part.startsWith("v1,"))
      .map((part) => part.slice(3));

    const matched = candidates.some((candidate) =>
      safeEqualUtf8(candidate, expectedBase64),
    );
    if (!matched) {
      throw new EmailWebhookError(
        "INVALID_WEBHOOK_SIGNATURE",
        "Assinatura Svix inválida.",
        401,
      );
    }
    return;
  }

  throw new EmailWebhookError(
    "INVALID_WEBHOOK_SIGNATURE",
    "Cabeçalhos de assinatura do webhook ausentes.",
    401,
  );
}

function readOptionalString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/[\r\n\0]+/g, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function readOccurredAt(value: unknown): string {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const parsed = new Date(ms);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function parseAndNormalizeWebhookPayload(
  rawBody: string,
  headers: Headers,
): NormalizedEmailWebhookEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new EmailWebhookError(
      "INVALID_WEBHOOK_PAYLOAD",
      "Payload JSON do webhook inválido.",
      400,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EmailWebhookError(
      "INVALID_WEBHOOK_PAYLOAD",
      "Payload do webhook deve ser um objeto JSON.",
      400,
    );
  }

  const body = parsed as Record<string, unknown>;
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : null;
  const bounce =
    data?.bounce &&
    typeof data.bounce === "object" &&
    !Array.isArray(data.bounce)
      ? (data.bounce as Record<string, unknown>)
      : null;

  const eventId =
    readOptionalString(body.eventId, MAX_ID_LENGTH) ??
    readOptionalString(body.event_id, MAX_ID_LENGTH) ??
    readOptionalString(headers.get("svix-id"), MAX_ID_LENGTH) ??
    readOptionalString(headers.get("x-webhook-event-id"), MAX_ID_LENGTH) ??
    readOptionalString(body.id, MAX_ID_LENGTH);

  if (!eventId) {
    throw new EmailWebhookError(
      "INVALID_WEBHOOK_PAYLOAD",
      "Identificador do evento de webhook (eventId) é obrigatório.",
      400,
    );
  }

  const providerMessageId =
    readOptionalString(body.providerMessageId, MAX_ID_LENGTH) ??
    readOptionalString(body.provider_message_id, MAX_ID_LENGTH) ??
    readOptionalString(body.messageId, MAX_ID_LENGTH) ??
    readOptionalString(body.message_id, MAX_ID_LENGTH) ??
    readOptionalString(data?.email_id, MAX_ID_LENGTH) ??
    readOptionalString(data?.message_id, MAX_ID_LENGTH) ??
    readOptionalString(data?.id, MAX_ID_LENGTH);

  if (!providerMessageId) {
    throw new EmailWebhookError(
      "INVALID_WEBHOOK_PAYLOAD",
      "Identificador da mensagem no provedor (providerMessageId) é obrigatório.",
      400,
    );
  }

  const rawType =
    readOptionalString(body.status, 80) ??
    readOptionalString(body.event, 80) ??
    readOptionalString(body.type, 80);

  const status = normalizeDeliveryStatus(rawType);
  if (!status || !rawType) {
    throw new EmailWebhookError(
      "UNSUPPORTED_WEBHOOK_EVENT",
      "Tipo/estado de evento de webhook não suportado.",
      400,
    );
  }

  const reason =
    readOptionalString(body.reason, MAX_REASON_LENGTH) ??
    readOptionalString(body.error, MAX_REASON_LENGTH) ??
    readOptionalString(bounce?.message, MAX_REASON_LENGTH) ??
    readOptionalString(data?.reason, MAX_REASON_LENGTH);

  const rawTo = Array.isArray(data?.to) ? data?.to[0] : data?.to;
  const recipient =
    readOptionalString(body.recipient, 254)?.toLowerCase() ??
    readOptionalString(body.email, 254)?.toLowerCase() ??
    readOptionalString(rawTo, 254)?.toLowerCase() ??
    null;

  const occurredAt = readOccurredAt(
    body.occurredAt ?? body.occurred_at ?? body.created_at ?? body.timestamp,
  );

  return {
    eventId,
    providerMessageId,
    status,
    occurredAt,
    reason,
    recipient,
    rawType,
  };
}

/**
 * Implementação em memória com deduplicação idempotente por `eventId` para
 * ambiente de desenvolvimento e testes automatizados enquanto a DDL `PB-065`
 * (`#73`) ainda não foi integrada à `develop`.
 */
export class InMemoryEmailDeliveryStore implements EmailDeliveryStore {
  private readonly processedEventIds = new Set<string>();
  private readonly records = new Map<string, EmailDeliveryRecord>();

  async recordWebhookEvent(
    event: NormalizedEmailWebhookEvent,
  ): Promise<WebhookProcessResult> {
    const existing = this.records.get(event.providerMessageId) ?? null;

    if (this.processedEventIds.has(event.eventId)) {
      return {
        deduplicated: true,
        applied: false,
        eventId: event.eventId,
        providerMessageId: event.providerMessageId,
        previousStatus: existing?.status ?? null,
        currentStatus: existing?.status ?? event.status,
      };
    }

    this.processedEventIds.add(event.eventId);

    const previousStatus = existing?.status ?? null;
    const applied = canTransitionDeliveryStatus(previousStatus, event.status);

    if (!existing) {
      this.records.set(event.providerMessageId, {
        providerMessageId: event.providerMessageId,
        status: event.status,
        updatedAt: event.occurredAt,
        reason: event.reason,
        recipient: event.recipient,
        eventIds: [event.eventId],
      });
      return {
        deduplicated: false,
        applied: true,
        eventId: event.eventId,
        providerMessageId: event.providerMessageId,
        previousStatus: null,
        currentStatus: event.status,
      };
    }

    existing.eventIds.push(event.eventId);
    if (applied) {
      existing.status = event.status;
      existing.updatedAt = event.occurredAt;
      if (event.reason) existing.reason = event.reason;
      if (event.recipient && !existing.recipient) {
        existing.recipient = event.recipient;
      }
    }

    return {
      deduplicated: false,
      applied,
      eventId: event.eventId,
      providerMessageId: event.providerMessageId,
      previousStatus,
      currentStatus: existing.status,
    };
  }

  getRecord(providerMessageId: string): EmailDeliveryRecord | null {
    return this.records.get(providerMessageId) ?? null;
  }

  clear(): void {
    this.processedEventIds.clear();
    this.records.clear();
  }
}

const defaultDevStore = new InMemoryEmailDeliveryStore();
let testStoreOverride: EmailDeliveryStore | null = null;

export function setEmailDeliveryStoreForTests(
  store: EmailDeliveryStore | null,
): void {
  testStoreOverride = store;
}

export function resetDevEmailDeliveryStore(): void {
  defaultDevStore.clear();
}

export function getEmailDeliveryStore(
  env: Record<string, string | undefined> = process.env,
): EmailDeliveryStore {
  if (testStoreOverride) return testStoreOverride;

  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  if (nodeEnv === "production") {
    // Fail-closed em produção até o merge da Issue #73 (PB-065 - tabela `envios`).
    throw new EmailWebhookError(
      "HUB_ENVIOS_NOT_CONFIGURED",
      "Persistência do Hub Central de Envios (PB-065 / #73) ainda não está disponível neste ambiente.",
      503,
    );
  }

  return defaultDevStore;
}

export async function processEmailWebhook(input: {
  rawBody: string;
  headers: Headers;
  env?: Record<string, string | undefined>;
  store?: EmailDeliveryStore;
  nowMs?: number;
}): Promise<WebhookProcessResult> {
  const env = input.env ?? process.env;
  verifyEmailWebhookSignature({
    rawBody: input.rawBody,
    headers: input.headers,
    secret: env.CRM_EMAIL_WEBHOOK_SECRET,
    toleranceSeconds: resolveWebhookToleranceSeconds(env),
    nowMs: input.nowMs,
  });

  const normalized = parseAndNormalizeWebhookPayload(
    input.rawBody,
    input.headers,
  );
  const store = input.store ?? getEmailDeliveryStore(env);
  return store.recordWebhookEvent(normalized);
}
