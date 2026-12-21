import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import type { Prisma } from "@/generated/prisma/client.ts";

export type EmailDriver = "dev" | "api" | "smtp";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  from?: string;
  replyTo?: string;
  idempotencyKey?: string;
  correlationId?: string;
  tags?: Record<string, string>;
}

export interface EmailSendResult {
  driver: EmailDriver;
  providerMessageId: string;
  acceptedAt: string;
  simulated: boolean;
}

export interface EmailProvider {
  readonly driver: EmailDriver;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export interface EmailProviderErrorOptions {
  transient?: boolean;
  status?: number;
  cause?: unknown;
}

export class EmailProviderError extends Error {
  code: string;
  transient: boolean;
  status?: number;

  constructor(
    code: string,
    message: string,
    options: EmailProviderErrorOptions = {},
  ) {
    super(message);
    this.name = "EmailProviderError";
    this.code = code;
    this.transient = Boolean(options.transient);
    this.status = options.status;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface ApiEmailProviderConfig {
  apiUrl: string;
  apiKey: string;
  from: string;
  replyTo?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface SmtpEmailProviderConfig {
  host: string;
  port: number;
  secure?: boolean;
  requireTls?: boolean;
  user?: string;
  pass?: string;
  from: string;
  replyTo?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  heloHost?: string;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface DevEmailProviderConfig {
  from?: string;
  logger?: (line: string) => void;
  sink?: (record: {
    providerMessageId: string;
    to: string;
    from: string;
    subject: string;
    text: string;
    html?: string;
    acceptedAt: string;
    correlationId?: string;
  }) => void;
}

const DEFAULT_FROM = "CRM Luz da Esperança <no-reply@luzdaesperanca.local>";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const BASIC_EMAIL_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNoCrlf(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new EmailProviderError(
      "INVALID_EMAIL_HEADER",
      `Cabeçalho de e-mail inválido (${field}).`,
      { transient: false },
    );
  }
  return trimmed;
}

export function extractAddress(mailbox: string): string {
  const safe = assertNoCrlf(mailbox, "mailbox");
  const match = safe.match(/<([^<>]+)>/);
  const address = (match ? match[1] : safe).trim().toLowerCase();
  if (!BASIC_EMAIL_REGEX.test(address) || address.length > 254) {
    throw new EmailProviderError(
      "INVALID_EMAIL_ADDRESS",
      "Endereço de e-mail inválido.",
      { transient: false },
    );
  }
  return address;
}

export function maskEmailForLog(email: string): string {
  const trimmed = String(email ?? "").trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  return `${local[0]}***@${domain}`;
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

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "sim"].includes(normalized)) return true;
  if (["0", "false", "no", "nao", "não"].includes(normalized)) return false;
  return fallback;
}

function validateMessage(
  message: EmailMessage,
  defaultFrom: string,
  defaultReplyTo?: string,
): {
  to: string;
  from: string;
  fromAddress: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
} {
  const to = extractAddress(message.to);
  const from = assertNoCrlf(message.from || defaultFrom, "from");
  const fromAddress = extractAddress(from);
  const replyToRaw = message.replyTo ?? defaultReplyTo;
  const replyTo = replyToRaw ? assertNoCrlf(replyToRaw, "replyTo") : undefined;
  if (replyTo) extractAddress(replyTo);
  const subject = assertNoCrlf(message.subject, "subject");
  if (typeof message.text !== "string" || !message.text.trim()) {
    throw new EmailProviderError(
      "INVALID_EMAIL_BODY",
      "Conteúdo textual do e-mail é obrigatório.",
      { transient: false },
    );
  }
  return {
    to,
    from,
    fromAddress,
    replyTo,
    subject,
    text: message.text,
    html: message.html,
  };
}

/**
 * Fallback seguro exclusivo para desenvolvimento/teste.
 * Nunca registra corpo, link ou token bruto em logs — apenas metadados mascarados.
 */
export class DevEmailProvider implements EmailProvider {
  readonly driver: EmailDriver = "dev";
  private readonly from: string;
  private readonly logger: (line: string) => void;
  private readonly sink?: DevEmailProviderConfig["sink"];

  constructor(config: DevEmailProviderConfig = {}) {
    this.from = config.from?.trim() || DEFAULT_FROM;
    this.logger = config.logger ?? ((line) => console.info(line));
    this.sink = config.sink;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const validated = validateMessage(message, this.from);
    const providerMessageId = `dev-${randomUUID()}`;
    const acceptedAt = new Date().toISOString();

    this.sink?.({
      providerMessageId,
      to: validated.to,
      from: validated.from,
      subject: validated.subject,
      text: validated.text,
      html: validated.html,
      acceptedAt,
      correlationId: message.correlationId,
    });

    this.logger(
      `[EMAIL:DEV] Envio simulado aceito | id=${providerMessageId} | para=${maskEmailForLog(validated.to)} | assunto="${validated.subject}"`,
    );

    return {
      driver: "dev",
      providerMessageId,
      acceptedAt,
      simulated: true,
    };
  }
}

/**
 * Adaptador HTTP para APIs transacionais (ex.: Resend, gateway próprio ou API
 * compatível com payload `{ from, to, subject, text, html }`).
 */
export class ApiEmailProvider implements EmailProvider {
  readonly driver: EmailDriver = "api";
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly from: string;
  private readonly replyTo?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(config: ApiEmailProviderConfig) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(config.apiUrl);
    } catch {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_EMAIL_API_URL inválida.",
        { transient: false },
      );
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_EMAIL_API_URL deve usar HTTP ou HTTPS.",
        { transient: false },
      );
    }
    if (!config.apiKey?.trim()) {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_EMAIL_API_KEY é obrigatória para o driver api.",
        { transient: false },
      );
    }
    this.apiUrl = parsedUrl.toString();
    this.apiKey = config.apiKey.trim();
    this.from = assertNoCrlf(config.from, "CRM_EMAIL_FROM");
    extractAddress(this.from);
    this.replyTo = config.replyTo?.trim() || undefined;
    if (this.replyTo) extractAddress(this.replyTo);
    this.timeoutMs = Math.min(
      config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    this.maxRetries = Math.max(0, config.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(
      0,
      config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.sleepImpl = config.sleepImpl ?? defaultSleep;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const validated = validateMessage(message, this.from, this.replyTo);
    const payload: Record<string, unknown> = {
      from: validated.from,
      to: [validated.to],
      subject: validated.subject,
      text: validated.text,
      ...(validated.html ? { html: validated.html } : {}),
      ...(validated.replyTo ? { reply_to: validated.replyTo } : {}),
      ...(message.tags && Object.keys(message.tags).length > 0
        ? {
            tags: Object.entries(message.tags).map(([name, value]) => ({
              name,
              value,
            })),
          }
        : {}),
    };

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
    };
    if (message.idempotencyKey) {
      headers["idempotency-key"] = assertNoCrlf(
        message.idempotencyKey,
        "idempotencyKey",
      );
    }
    if (message.correlationId) {
      headers["x-correlation-id"] = assertNoCrlf(
        message.correlationId,
        "correlationId",
      );
    }

    let attempt = 0;
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(this.apiUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timer);

        const body = (await response.json().catch(() => null)) as {
          id?: unknown;
          messageId?: unknown;
          message?: unknown;
          error?: unknown;
        } | null;

        if (response.ok) {
          const providerMessageId =
            (typeof body?.id === "string" && body.id.trim()) ||
            (typeof body?.messageId === "string" && body.messageId.trim()) ||
            `api-${randomUUID()}`;
          return {
            driver: "api",
            providerMessageId,
            acceptedAt: new Date().toISOString(),
            simulated: false,
          };
        }

        const transient =
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500;
        const providerError = new EmailProviderError(
          transient ? "EMAIL_TRANSIENT_FAILURE" : "EMAIL_PERMANENT_FAILURE",
          `Provedor de e-mail respondeu HTTP ${response.status}.`,
          { transient, status: response.status },
        );
        if (transient && attempt < this.maxRetries) {
          attempt++;
          if (this.retryDelayMs > 0) {
            await this.sleepImpl(this.retryDelayMs * attempt);
          }
          continue;
        }
        throw providerError;
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof EmailProviderError) {
          throw error;
        }
        const transientError = new EmailProviderError(
          "EMAIL_TRANSIENT_FAILURE",
          "Falha de comunicação com o provedor de e-mail.",
          { transient: true, cause: error },
        );
        if (attempt < this.maxRetries) {
          attempt++;
          if (this.retryDelayMs > 0) {
            await this.sleepImpl(this.retryDelayMs * attempt);
          }
          continue;
        }
        throw transientError;
      }
    }
  }
}

function encodeMimeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function chunkBase64(value: string): string {
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return b64.replace(/.{1,76}/g, "$&\r\n").replace(/\r\n$/, "");
}

function dotStuff(data: string): string {
  return data.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

function buildMimeMessage(input: {
  messageId: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
}): string {
  const headers = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${input.messageId}`,
    `From: ${input.from}`,
    `To: ${input.to}`,
    ...(input.replyTo ? [`Reply-To: ${input.replyTo}`] : []),
    `Subject: ${encodeMimeHeader(input.subject)}`,
    "MIME-Version: 1.0",
  ];

  if (!input.html) {
    headers.push(
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
    );
    return `${headers.join("\r\n")}\r\n\r\n${chunkBase64(input.text)}\r\n`;
  }

  const boundary = `luz-crm-${randomUUID().replace(/-/g, "")}`;
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return [
    headers.join("\r\n"),
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    chunkBase64(input.text),
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    chunkBase64(input.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private readonly timeoutMs: number;

  constructor(socket: net.Socket | tls.TLSSocket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.socket.setTimeout(timeoutMs);
  }

  upgradeToTls(servername: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const upgraded = tls.connect(
        {
          socket: this.socket,
          servername,
          rejectUnauthorized: true,
        },
        () => {
          this.socket = upgraded;
          this.socket.setTimeout(this.timeoutMs);
          resolve();
        },
      );
      upgraded.once("error", reject);
    });
  }

  readResponse(): Promise<SmtpResponse> {
    return new Promise((resolve, reject) => {
      const lines: string[] = [];

      const cleanup = () => {
        this.socket.off("data", onData);
        this.socket.off("error", onError);
        this.socket.off("timeout", onTimeout);
        this.socket.off("close", onClose);
      };

      const tryConsume = () => {
        while (true) {
          const idx = this.buffer.indexOf("\n");
          if (idx === -1) return false;
          const line = this.buffer.slice(0, idx).replace(/\r$/, "");
          this.buffer = this.buffer.slice(idx + 1);
          lines.push(line);
          if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
            const code = Number.parseInt(line.slice(0, 3), 10);
            cleanup();
            resolve({ code, lines });
            return true;
          }
        }
      };

      const onData = (chunk: Buffer | string) => {
        this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        tryConsume();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onTimeout = () => {
        cleanup();
        reject(new Error("Tempo limite excedido na conexão SMTP."));
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Conexão SMTP encerrada inesperadamente."));
      };

      if (tryConsume()) return;
      this.socket.on("data", onData);
      this.socket.once("error", onError);
      this.socket.once("timeout", onTimeout);
      this.socket.once("close", onClose);
    });
  }

  async command(line: string, expectedCodes: number[]): Promise<SmtpResponse> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${line}\r\n`, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    const response = await this.readResponse();
    if (!expectedCodes.includes(response.code)) {
      const transient = response.code >= 400 && response.code < 500;
      throw new EmailProviderError(
        transient ? "EMAIL_TRANSIENT_FAILURE" : "EMAIL_PERMANENT_FAILURE",
        `Servidor SMTP recusou comando com código ${response.code}.`,
        { transient, status: response.code },
      );
    }
    return response;
  }

  async writeRaw(raw: string): Promise<SmtpResponse> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(raw, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    return this.readResponse();
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Cliente SMTP nativo (TLS implícito ou STARTTLS + AUTH PLAIN) sem dependências
 * externas, compatível com gateways SMTP institucionais e serviços de e-mail.
 */
export class SmtpEmailProvider implements EmailProvider {
  readonly driver: EmailDriver = "smtp";
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly requireTls: boolean;
  private readonly user?: string;
  private readonly pass?: string;
  private readonly from: string;
  private readonly replyTo?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly heloHost: string;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(config: SmtpEmailProviderConfig) {
    if (!config.host?.trim()) {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_SMTP_HOST é obrigatório para o driver smtp.",
        { transient: false },
      );
    }
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_SMTP_PORT inválido.",
        { transient: false },
      );
    }
    this.host = config.host.trim();
    this.port = config.port;
    this.secure = config.secure ?? config.port === 465;
    this.requireTls = config.requireTls ?? true;
    this.user = config.user?.trim() || undefined;
    this.pass = config.pass ?? undefined;
    this.from = assertNoCrlf(config.from, "CRM_EMAIL_FROM");
    extractAddress(this.from);
    this.replyTo = config.replyTo?.trim() || undefined;
    if (this.replyTo) extractAddress(this.replyTo);
    this.timeoutMs = Math.min(
      config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    this.maxRetries = Math.max(0, config.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(
      0,
      config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
    this.heloHost = config.heloHost?.trim() || "localhost";
    this.sleepImpl = config.sleepImpl ?? defaultSleep;
  }

  private async openSocket(): Promise<net.Socket | tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = this.secure
        ? tls.connect({
            host: this.host,
            port: this.port,
            servername: this.host,
            rejectUnauthorized: true,
          })
        : net.createConnection({ host: this.host, port: this.port });

      const onConnect = () => {
        socket.off("error", onError);
        socket.off("timeout", onTimeout);
        resolve(socket);
      };
      const onError = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      const onTimeout = () => {
        socket.destroy();
        reject(new Error("Tempo limite excedido ao conectar ao servidor SMTP."));
      };
      socket.setTimeout(this.timeoutMs);
      socket.once(this.secure ? "secureConnect" : "connect", onConnect);
      socket.once("error", onError);
      socket.once("timeout", onTimeout);
    });
  }

  private async sendOnce(
    validated: ReturnType<typeof validateMessage>,
  ): Promise<EmailSendResult> {
    const socket = await this.openSocket();
    const session = new SmtpSession(socket, this.timeoutMs);
    const domain = validated.fromAddress.split("@")[1] || "luzdaesperanca.local";
    const messageId = `<${randomUUID()}@${domain}>`;

    try {
      const greeting = await session.readResponse();
      if (greeting.code !== 220) {
        throw new EmailProviderError(
          greeting.code >= 400 && greeting.code < 500
            ? "EMAIL_TRANSIENT_FAILURE"
            : "EMAIL_PERMANENT_FAILURE",
          `Saudação SMTP inesperada: ${greeting.code}.`,
          {
            transient: greeting.code >= 400 && greeting.code < 500,
            status: greeting.code,
          },
        );
      }

      let ehlo = await session.command(`EHLO ${this.heloHost}`, [250]);
      const supportsStartTls = ehlo.lines.some((line) =>
        /\bSTARTTLS\b/i.test(line),
      );

      if (!this.secure && supportsStartTls) {
        await session.command("STARTTLS", [220]);
        await session.upgradeToTls(this.host);
        ehlo = await session.command(`EHLO ${this.heloHost}`, [250]);
      } else if (!this.secure && this.requireTls) {
        throw new EmailProviderError(
          "SMTP_TLS_REQUIRED",
          "Servidor SMTP não suporta STARTTLS e TLS é obrigatório.",
          { transient: false },
        );
      }

      if (this.user && this.pass !== undefined) {
        const authToken = Buffer.from(
          `\u0000${this.user}\u0000${this.pass}`,
          "utf8",
        ).toString("base64");
        await session.command(`AUTH PLAIN ${authToken}`, [235]);
      }

      await session.command(`MAIL FROM:<${validated.fromAddress}>`, [250]);
      await session.command(`RCPT TO:<${validated.to}>`, [250, 251]);
      await session.command("DATA", [354]);

      const mime = buildMimeMessage({
        messageId,
        from: validated.from,
        to: validated.to,
        replyTo: validated.replyTo,
        subject: validated.subject,
        text: validated.text,
        html: validated.html,
      });
      const dataResp = await session.writeRaw(`${dotStuff(mime)}\r\n.\r\n`);
      if (dataResp.code !== 250) {
        const transient = dataResp.code >= 400 && dataResp.code < 500;
        throw new EmailProviderError(
          transient ? "EMAIL_TRANSIENT_FAILURE" : "EMAIL_PERMANENT_FAILURE",
          `Servidor SMTP recusou corpo da mensagem com código ${dataResp.code}.`,
          { transient, status: dataResp.code },
        );
      }

      try {
        await session.command("QUIT", [221]);
      } catch {
        // Alguns servidores encerram o socket imediatamente após aceitar DATA.
      }

      return {
        driver: "smtp",
        providerMessageId: messageId.replace(/^<|>$/g, ""),
        acceptedAt: new Date().toISOString(),
        simulated: false,
      };
    } finally {
      session.close();
    }
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const validated = validateMessage(message, this.from, this.replyTo);
    let attempt = 0;
    while (true) {
      try {
        return await this.sendOnce(validated);
      } catch (error) {
        const providerError =
          error instanceof EmailProviderError
            ? error
            : new EmailProviderError(
                "EMAIL_TRANSIENT_FAILURE",
                "Falha de rede na comunicação SMTP.",
                { transient: true, cause: error },
              );
        if (providerError.transient && attempt < this.maxRetries) {
          attempt++;
          if (this.retryDelayMs > 0) {
            await this.sleepImpl(this.retryDelayMs * attempt);
          }
          continue;
        }
        throw providerError;
      }
    }
  }
}

export function createEmailProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides: {
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
    devConfig?: DevEmailProviderConfig;
  } = {},
): EmailProvider {
  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  const isProduction = nodeEnv === "production";
  const rawDriver = (env.CRM_EMAIL_DRIVER ?? "").trim().toLowerCase();

  let driver: EmailDriver;
  if (!rawDriver) {
    if (isProduction) {
      throw new EmailProviderError(
        "EMAIL_PROVIDER_NOT_CONFIGURED",
        "CRM_EMAIL_DRIVER é obrigatório em produção (use 'api' ou 'smtp').",
        { transient: false },
      );
    }
    driver = "dev";
  } else if (rawDriver === "dev" || rawDriver === "api" || rawDriver === "smtp") {
    driver = rawDriver;
  } else {
    throw new EmailProviderError(
      "EMAIL_CONFIG_INVALID",
      `CRM_EMAIL_DRIVER inválido: '${rawDriver}'. Use 'api', 'smtp' ou 'dev'.`,
      { transient: false },
    );
  }

  if (driver === "dev") {
    if (isProduction) {
      throw new EmailProviderError(
        "EMAIL_PROVIDER_NOT_CONFIGURED",
        "Fallback simulado de e-mail ('dev') é proibido em produção.",
        { transient: false },
      );
    }
    return new DevEmailProvider({
      from: env.CRM_EMAIL_FROM,
      ...overrides.devConfig,
    });
  }

  const from = env.CRM_EMAIL_FROM?.trim() || "";
  if (!from) {
    throw new EmailProviderError(
      "EMAIL_CONFIG_INVALID",
      "CRM_EMAIL_FROM é obrigatório para envio real de e-mail.",
      { transient: false },
    );
  }
  const timeoutMs = parsePositiveInt(
    env.CRM_EMAIL_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  const replyTo = env.CRM_EMAIL_REPLY_TO?.trim() || undefined;

  if (driver === "api") {
    return new ApiEmailProvider({
      apiUrl: env.CRM_EMAIL_API_URL ?? "",
      apiKey: env.CRM_EMAIL_API_KEY ?? "",
      from,
      replyTo,
      timeoutMs,
      fetchImpl: overrides.fetchImpl,
      sleepImpl: overrides.sleepImpl,
    });
  }

  const port = parsePositiveInt(env.CRM_SMTP_PORT, 587, 65535);
  return new SmtpEmailProvider({
    host: env.CRM_SMTP_HOST ?? "",
    port,
    secure: parseBoolean(env.CRM_SMTP_SECURE, port === 465),
    requireTls: parseBoolean(env.CRM_SMTP_REQUIRE_TLS, isProduction),
    user: env.CRM_SMTP_USER,
    pass: env.CRM_SMTP_PASS,
    from,
    replyTo,
    timeoutMs,
    sleepImpl: overrides.sleepImpl,
  });
}

let testEmailProviderOverride: EmailProvider | null = null;

/** Permite injetar um provedor controlado em testes automatizados. */
export function setEmailProviderForTests(provider: EmailProvider | null): void {
  testEmailProviderOverride = provider;
}

export function getEmailProvider(): EmailProvider {
  if (testEmailProviderOverride) return testEmailProviderOverride;
  return createEmailProviderFromEnv(process.env);
}

/**
 * Resolve a URL base institucional usada em links enviados por e-mail
 * (ex.: redefinição de senha), validando protocolo HTTP/HTTPS.
 */
export function resolveAppBaseUrl(
  env: Record<string, string | undefined> = process.env,
  fallbackRequestUrl?: string,
): string {
  const configured = env.CRM_APP_URL?.trim();
  if (configured) {
    const parsed = new URL(configured);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new EmailProviderError(
        "EMAIL_CONFIG_INVALID",
        "CRM_APP_URL deve usar HTTP ou HTTPS.",
        { transient: false },
      );
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }

  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  if (nodeEnv !== "production" && fallbackRequestUrl) {
    try {
      const parsed = new URL(fallbackRequestUrl);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // ignora URL malformada
    }
  }
  return "http://127.0.0.1:3000";
}

function resolveInstitutionalLogoUrl(resetUrl: string): string | null {
  try {
    const parsed = new URL(resetUrl);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return null;
    }
    return `${parsed.origin}/favicon.png`;
  } catch {
    return null;
  }
}

export function buildPasswordRecoveryEmail(input: {
  recipientEmail: string;
  recipientName?: string | null;
  resetUrl: string;
  ttlMinutes: number;
  correlationId: string;
}): EmailMessage {
  const greetingName = input.recipientName?.trim()
    ? `Olá, ${input.recipientName.trim()},`
    : "Olá,";
  const safeGreeting = escapeHtml(greetingName);
  const safeResetUrl = escapeHtml(input.resetUrl);
  const safeTtlMinutes = escapeHtml(String(input.ttlMinutes));
  const logoUrl = resolveInstitutionalLogoUrl(input.resetUrl);
  const safeLogoUrl = logoUrl ? escapeHtml(logoUrl) : null;

  const preheader = `Use este link de uso único em até ${input.ttlMinutes} minutos para redefinir sua senha no CRM Luz da Esperança.`;
  const safePreheader = escapeHtml(preheader);

  const text = [
    "CRM LUZ DA ESPERANÇA — REDEFINIÇÃO DE SENHA",
    "------------------------------------------------------------",
    "",
    greetingName,
    "",
    "Recebemos uma solicitação para redefinir a senha da sua conta no CRM Luz da Esperança.",
    `Use o link de uso único abaixo em até ${input.ttlMinutes} minutos:`,
    "",
    input.resetUrl,
    "",
    "Se você não solicitou esta alteração, ignore este e-mail com segurança — sua senha atual permanecerá inalterada.",
    "",
    "Centro Espírita e Obras Sociais Luz da Esperança",
    "Mensagem automática de segurança · Por favor, não responda a este e-mail.",
  ].join("\n");

  const logoCell = safeLogoUrl
    ? `<td width="52" valign="middle" style="padding-right:14px;">` +
      `<img src="${safeLogoUrl}" alt="Luz da Esperança" width="42" height="42" style="display:block;width:42px;height:42px;border:0;outline:none;text-decoration:none;border-radius:10px;" />` +
      `</td>`
    : "";

  const html = [
    "<!doctype html>",
    '<html lang="pt-BR">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width,initial-scale=1.0" />',
    '<meta name="x-apple-disable-message-reformatting" />',
    "<title>Redefinição de senha — CRM Luz da Esperança</title>",
    "</head>",
    '<body style="margin:0;padding:0;background-color:#faf7f2;color:#394034;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">',
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:#faf7f2;mso-hide:all;">${safePreheader}</div>`,
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#faf7f2;">',
    "<tr>",
    '<td align="center" style="padding:32px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background-color:#fffdf9;border:1px solid #e7e9df;border-radius:16px;overflow:hidden;border-collapse:separate;">',
    // Faixa superior institucional (--green)
    "<tr>",
    '<td style="height:4px;line-height:4px;font-size:4px;background-color:#5b8c3e;">&nbsp;</td>',
    "</tr>",
    // Cabeçalho com identidade visual do CRM (.welcome / .brand)
    "<tr>",
    '<td style="background-color:#eaf0e2;border-bottom:1px solid #e0e8d7;padding:24px 32px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">',
    "<tr>",
    logoCell,
    '<td valign="middle">',
    `<div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.15;color:#36572b;font-weight:400;">Luz da Esperança</div>`,
    `<div style="font-family:'Nunito Sans','Nunito','Segoe UI',Helvetica,Arial,sans-serif;font-size:10px;line-height:1.4;letter-spacing:2px;text-transform:uppercase;color:#8c6d46;font-weight:700;margin-top:5px;">CRM Institucional</div>`,
    "</td>",
    "</tr>",
    "</table>",
    "</td>",
    "</tr>",
    // Corpo principal
    "<tr>",
    `<td style="padding:32px 32px 28px;font-family:'Nunito Sans','Nunito','Segoe UI',Helvetica,Arial,sans-serif;color:#394034;">`,
    '<div style="font-size:10px;line-height:1.4;letter-spacing:1.8px;text-transform:uppercase;color:#8c6d46;font-weight:700;margin-bottom:10px;">Segurança e acesso</div>',
    `<h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-size:25px;line-height:1.25;font-weight:400;color:#36572b;">Redefinição de senha</h1>`,
    `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;font-weight:600;color:#394034;">${safeGreeting}</p>`,
    '<p style="margin:0 0 24px;font-size:14px;line-height:1.65;color:#4a5343;">Recebemos uma solicitação para redefinir a senha da sua conta no <strong style="color:#36572b;">CRM Luz da Esperança</strong>. Clique no botão abaixo para cadastrar uma nova senha:</p>',
    // Botão CTA principal (.btn)
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">',
    "<tr>",
    '<td align="center" bgcolor="#5b8c3e" style="background-color:#5b8c3e;border-radius:8px;">',
    `<a href="${safeResetUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 28px;font-family:'Nunito Sans','Nunito','Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;font-weight:700;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:8px;">Redefinir minha senha</a>`,
    "</td>",
    "</tr>",
    "</table>",
    // Aviso de validade e segurança (.notice)
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#fcf8ef;border:1px solid #ece2c7;border-radius:10px;margin:0 0 24px;">',
    "<tr>",
    '<td style="padding:14px 16px;">',
    '<div style="font-size:11px;line-height:1.4;letter-spacing:0.6px;text-transform:uppercase;color:#8c6d46;font-weight:700;margin-bottom:6px;">Validade e segurança</div>',
    `<p style="margin:0;font-size:13px;line-height:1.6;color:#6b573b;">Este link é de <strong>uso único</strong> e expira em <strong>${safeTtlMinutes} minutos</strong>. Se você não solicitou esta alteração, ignore este e-mail com segurança — sua senha atual continuará protegida.</p>`,
    "</td>",
    "</tr>",
    "</table>",
    // Fallback com link copiável
    '<div style="border-top:1px solid #e7e9df;padding-top:20px;">',
    '<p style="margin:0 0 10px;font-size:12px;line-height:1.55;color:#777d71;">Caso o botão não abra automaticamente, copie e cole o endereço abaixo no navegador:</p>',
    '<div style="background-color:#faf7f2;border:1px solid #e7e9df;border-radius:8px;padding:10px 12px;word-break:break-all;font-size:12px;line-height:1.5;">',
    `<a href="${safeResetUrl}" target="_blank" rel="noopener noreferrer" style="color:#36572b;text-decoration:underline;">${safeResetUrl}</a>`,
    "</div>",
    "</div>",
    "</td>",
    "</tr>",
    // Rodapé institucional
    "<tr>",
    `<td style="background-color:#f7f8f2;border-top:1px solid #e7e9df;padding:18px 32px;font-family:'Nunito Sans','Nunito','Segoe UI',Helvetica,Arial,sans-serif;">`,
    '<div style="font-size:12px;line-height:1.5;font-weight:700;color:#36572b;">Centro Espírita e Obras Sociais Luz da Esperança</div>',
    '<div style="font-size:11px;line-height:1.5;color:#777d71;margin-top:3px;">Mensagem automática de segurança do CRM Institucional · Por favor, não responda a este e-mail.</div>',
    "</td>",
    "</tr>",
    "</table>",
    "</td>",
    "</tr>",
    "</table>",
    "</body>",
    "</html>",
  ].join("");

  return {
    to: input.recipientEmail,
    subject: "Redefinição de senha — CRM Luz da Esperança",
    text,
    html,
    idempotencyKey: input.correlationId,
    correlationId: input.correlationId,
    tags: { flow: "password_recovery" },
  };
}

export interface PasswordRecoveryEnvioDb {
  envio: {
    create(args: {
      data: Prisma.EnvioUncheckedCreateInput;
    }): Promise<{ id: string }>;
    updateMany(args: {
      where: Prisma.EnvioWhereInput;
      data: Prisma.EnvioUpdateManyMutationInput;
    }): Promise<{ count: number }>;
  };
  envioTentativa: {
    create(args: {
      data: Prisma.EnvioTentativaUncheckedCreateInput;
    }): Promise<unknown>;
  };
  $transaction<T>(
    fn: (tx: Omit<PasswordRecoveryEnvioDb, "$transaction">) => Promise<T>,
  ): Promise<T>;
}

export interface PasswordRecoveryDispatchResult {
  dispatched: boolean;
  envioId?: string;
  providerMessageId?: string;
  errorCode?: string;
  transient?: boolean;
}

async function recordPasswordRecoveryEnvio(input: {
  db: PasswordRecoveryEnvioDb;
  recipientEmail: string;
  recipientName?: string | null;
  subject: string;
  correlationId: string;
  driver: EmailDriver;
  durationMs: number;
  sent?: EmailSendResult;
  errorCode?: string;
  transient?: boolean;
}): Promise<string> {
  const now = new Date();
  const normalizedEmail = input.recipientEmail.trim().toLowerCase();
  const normalizedName = input.recipientName?.trim() || null;

  return input.db.$transaction(async (tx) => {
    const envio = await tx.envio.create({
      data: {
        origemTipo: "transacional",
        canal: "email",
        emailDestino: normalizedEmail,
        nomeDestino: normalizedName,
        assunto: input.subject,
        estado: "pendente",
        chaveIdempotencia: `pb-002:${input.correlationId}`.slice(0, 200),
      },
    });

    if (input.sent) {
      await tx.envioTentativa.create({
        data: {
          envioId: envio.id,
          numeroTentativa: 1,
          resultado: "aceito",
          provedor: input.sent.driver,
          mensagemProvedorId: input.sent.providerMessageId,
          detalhe: input.sent.simulated
            ? "Envio simulado aceito em desenvolvimento."
            : "Envio aceito pelo provedor configurado.",
          duracaoMs: input.durationMs,
          metadados: {
            flow: "password_recovery",
            simulated: input.sent.simulated,
          },
        },
      });
      await tx.envio.updateMany({
        where: { id: envio.id, estado: "pendente" },
        data: {
          estado: "aceito",
          provedor: input.sent.driver,
          mensagemProvedorId: input.sent.providerMessageId,
          aceitoEm: new Date(input.sent.acceptedAt),
        },
      });
    } else {
      const code = (input.errorCode ?? "EMAIL_SEND_FAILED").slice(0, 80);
      const safeReason = input.transient
        ? "Falha transitória ao enviar e-mail de recuperação."
        : "Falha definitiva ao enviar e-mail de recuperação.";

      await tx.envioTentativa.create({
        data: {
          envioId: envio.id,
          numeroTentativa: 1,
          resultado: input.transient ? "falha_transitoria" : "falha",
          provedor: input.driver,
          codigoErro: code,
          detalhe: safeReason,
          duracaoMs: input.durationMs,
          metadados: {
            flow: "password_recovery",
            transient: Boolean(input.transient),
          },
        },
      });
      await tx.envio.updateMany({
        where: { id: envio.id, estado: "pendente" },
        data: {
          estado: "falha",
          falhouEm: now,
          motivoFalha: safeReason,
          codigoErroProvedor: code,
        },
      });
    }

    return envio.id;
  });
}

/**
 * Despacha o e-mail de recuperação de senha (PB-002) via adaptador configurado
 * e, quando `db` é informado, registra a trilha sanitizada (`origem_tipo =
 * 'transacional'`, sem token ou link) no Hub Central de Envios (PB-065 / #73).
 * Nunca propaga exceções para fora (preservando resposta neutra
 * anti-enumeração) e nunca escreve o token bruto ou o link em logs.
 */
export async function dispatchPasswordRecoveryEmail(input: {
  recipientEmail: string;
  recipientName?: string | null;
  token: string;
  ttlMinutes: number;
  correlationId: string;
  requestUrl?: string;
  env?: Record<string, string | undefined>;
  provider?: EmailProvider;
  db?: PasswordRecoveryEnvioDb;
  errorLogger?: (line: string) => void;
}): Promise<PasswordRecoveryDispatchResult> {
  const errorLogger = input.errorLogger ?? ((line) => console.error(line));
  const startedAt = Date.now();
  let resolvedDriver: EmailDriver = "dev";
  let emailSubject = "Redefinição de senha — CRM Luz da Esperança";

  try {
    const baseUrl = resolveAppBaseUrl(
      input.env ?? process.env,
      input.requestUrl,
    );
    const resetUrl = `${baseUrl}/#redefinir=${encodeURIComponent(input.token)}`;
    const emailMessage = buildPasswordRecoveryEmail({
      recipientEmail: input.recipientEmail,
      recipientName: input.recipientName,
      resetUrl,
      ttlMinutes: input.ttlMinutes,
      correlationId: input.correlationId,
    });
    emailSubject = emailMessage.subject;
    const provider = input.provider ?? getEmailProvider();
    resolvedDriver = provider.driver;
    const sent = await provider.send(emailMessage);
    const durationMs = Math.max(0, Date.now() - startedAt);

    let envioId: string | undefined;
    if (input.db) {
      try {
        envioId = await recordPasswordRecoveryEnvio({
          db: input.db,
          recipientEmail: input.recipientEmail,
          recipientName: input.recipientName,
          subject: emailSubject,
          correlationId: input.correlationId,
          driver: sent.driver,
          durationMs,
          sent,
        });
      } catch {
        errorLogger(
          `Falha ao registrar envio PB-002 no hub | correlationId=${input.correlationId}`,
        );
      }
    }

    return {
      dispatched: true,
      ...(envioId ? { envioId } : {}),
      providerMessageId: sent.providerMessageId,
    };
  } catch (sendError) {
    const code =
      sendError instanceof EmailProviderError
        ? sendError.code
        : "EMAIL_SEND_FAILED";
    const transient =
      sendError instanceof EmailProviderError ? sendError.transient : true;
    const durationMs = Math.max(0, Date.now() - startedAt);

    errorLogger(
      `Falha ao enviar e-mail de recuperação | correlationId=${input.correlationId} | code=${code} | transient=${transient}`,
    );

    let envioId: string | undefined;
    if (input.db) {
      try {
        envioId = await recordPasswordRecoveryEnvio({
          db: input.db,
          recipientEmail: input.recipientEmail,
          recipientName: input.recipientName,
          subject: emailSubject,
          correlationId: input.correlationId,
          driver: resolvedDriver,
          durationMs,
          errorCode: code,
          transient,
        });
      } catch {
        errorLogger(
          `Falha ao registrar erro de envio PB-002 no hub | correlationId=${input.correlationId}`,
        );
      }
    }

    return {
      dispatched: false,
      ...(envioId ? { envioId } : {}),
      errorCode: code,
      transient,
    };
  }
}
