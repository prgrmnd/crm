import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import {
  EmailProviderError,
  extractAddress,
  getEmailProvider,
  type EmailDriver,
  type EmailMessage,
  type EmailProvider,
  type EmailSendResult,
} from "@/lib/email-provider.ts";

export const MAX_SUBJECT_LENGTH = 180;
export const MAX_BODY_LENGTH = 10_000;

export class ContactEmailError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "ContactEmailError";
    this.status = status;
    this.code = code;
  }
}

export interface IndividualEmailInput {
  assunto?: unknown;
  subject?: unknown;
  mensagem?: unknown;
  body?: unknown;
}

export interface NormalizedIndividualEmailInput {
  assunto: string;
  mensagem: string;
}

export interface ContactEmailDb {
  contato: {
    findFirst(args: {
      where: Prisma.ContatoWhereInput;
      select: {
        id: true;
        nome: true;
        email: true;
      };
    }): Promise<{ id: string; nome: string; email: string | null } | null>;
  };
  preferenciaComunicacao: {
    findFirst(args: {
      where: Prisma.PreferenciaComunicacaoWhereInput;
      orderBy?: Prisma.PreferenciaComunicacaoOrderByWithRelationInput[];
      select: { id: true; situacao: true };
    }): Promise<{ id: string; situacao: string } | null>;
  };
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
  eventoAuditoria: {
    create(args: { data: Prisma.EventoAuditoriaUncheckedCreateInput }): Promise<unknown>;
  };
  $queryRaw?: <T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T>;
  $transaction?: <T>(fn: (tx: Omit<ContactEmailDb, "$transaction">) => Promise<T>) => Promise<T>;
}

export type ContactEmailTx = Omit<ContactEmailDb, "$transaction">;

export interface PreparedIndividualContactEmail {
  envioId: string;
  contact: { id: string; nome: string; email: string | null };
  normalizedEmail: string;
  assunto: string;
  provider: EmailProvider;
  emailMessage: EmailMessage;
}

export interface ContactEmailDispatchOutcome {
  sent?: EmailSendResult;
  errorCode?: string;
  transient: boolean;
  durationMs: number;
}

export interface IndividualEmailDispatchResult {
  dispatched: boolean;
  envioId: string;
  estado: "aceito" | "falha";
  emailDestino: string;
  assunto: string;
  provedor: EmailDriver;
  providerMessageId?: string;
  acceptedAt?: string;
  simulated?: boolean;
  errorCode?: string;
  errorMessage?: string;
  correlationId: string;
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

export function normalizeIndividualEmailInput(
  input: IndividualEmailInput,
): NormalizedIndividualEmailInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ContactEmailError(400, "Requisição inválida.", "INVALID_PAYLOAD");
  }

  const rawSubject = input.assunto ?? input.subject;
  const rawBody = input.mensagem ?? input.body;

  const assunto = typeof rawSubject === "string" ? rawSubject.trim() : "";
  if (!assunto) {
    throw new ContactEmailError(
      400,
      "Informe o assunto da mensagem.",
      "MISSING_SUBJECT",
    );
  }
  if (/[\r\n\0]/.test(assunto)) {
    throw new ContactEmailError(
      400,
      "O assunto contém caracteres inválidos.",
      "INVALID_SUBJECT",
    );
  }
  if (assunto.length > MAX_SUBJECT_LENGTH) {
    throw new ContactEmailError(
      400,
      `O assunto não pode ultrapassar ${MAX_SUBJECT_LENGTH} caracteres.`,
      "SUBJECT_TOO_LONG",
    );
  }

  const mensagem = typeof rawBody === "string" ? rawBody.trim() : "";
  if (!mensagem) {
    throw new ContactEmailError(
      400,
      "Informe o conteúdo da mensagem.",
      "MISSING_BODY",
    );
  }
  if (mensagem.length > MAX_BODY_LENGTH) {
    throw new ContactEmailError(
      400,
      `A mensagem não pode ultrapassar ${MAX_BODY_LENGTH} caracteres.`,
      "BODY_TOO_LONG",
    );
  }

  return { assunto, mensagem };
}

export function buildIndividualContactEmail(input: {
  recipientEmail: string;
  recipientName?: string | null;
  subject: string;
  body: string;
  contactId: string;
  correlationId: string;
  idempotencyKey?: string;
}): EmailMessage {
  const safeName = escapeHtml(input.recipientName?.trim() || "Olá");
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
    `<tr><td style="padding:26px 28px;"><p style="margin:0 0 14px;font-size:15px;color:#2f3a2f;">Olá, <strong>${safeName}</strong>,</p>${paragraphs || `<p style="margin:0;font-size:15px;line-height:1.6;color:#2f3a2f;">${escapeHtml(input.body)}</p>`}</td></tr>`,
    `<tr><td style="padding:14px 28px;background:#f9f8f5;border-top:1px solid #ece9e1;font-size:12px;color:#6e7268;">Assunto: ${safeSubject}</td></tr>`,
    "</table>",
    "</body>",
    "</html>",
  ].join("");

  return {
    to: input.recipientEmail,
    subject: input.subject,
    text: input.body,
    html,
    idempotencyKey: (
      input.idempotencyKey ||
      `manual:${input.contactId}:${input.correlationId}`
    ).slice(0, 200),
    correlationId: input.correlationId,
    tags: {
      flow: "manual_contact_email",
      contactId: input.contactId,
    },
  };
}

/**
 * Valida contato e opt-out em transação usando FOR SHARE na mesma ordem de locks
 * de `respostas_aplicar_descadastro` (contatos -> preferencias_comunicacao) e
 * `clock_timestamp()` do PostgreSQL para evitar TOCTOU e deadlocks.
 */
async function validateAndLockRecipient(
  tx: Omit<ContactEmailDb, "$transaction">,
  contactId: string,
): Promise<{
  contact: { id: string; nome: string; email: string | null };
  normalizedEmail: string;
}> {
  let contact: { id: string; nome: string; email: string | null } | null = null;
  let activePreference: { id: string; situacao: string } | null = null;

  if (typeof tx.$queryRaw === "function") {
    const contacts = await tx.$queryRaw<
      Array<{ id: string; nome: string; email: string | null }>
    >`SELECT id, nome, email
        FROM contatos
       WHERE id = ${contactId}::uuid
         AND excluido_em IS NULL
       FOR SHARE`;
    contact = contacts[0] ?? null;

    if (!contact) {
      throw new ContactEmailError(
        404,
        "Contato não encontrado.",
        "CONTACT_NOT_FOUND",
      );
    }

    const preferences = await tx.$queryRaw<
      Array<{ id: string; situacao: string }>
    >`SELECT id, situacao
        FROM preferencias_comunicacao
       WHERE contato_id = ${contact.id}::uuid
         AND canal = 'email'
         AND vigente_desde <= clock_timestamp()
         AND (vigente_ate IS NULL OR vigente_ate > clock_timestamp())
       ORDER BY vigente_desde DESC, criado_em DESC
       LIMIT 1
       FOR SHARE`;
    activePreference = preferences[0] ?? null;
  } else {
    contact = await tx.contato.findFirst({
      where: { id: contactId, excluidoEm: null },
      select: { id: true, nome: true, email: true },
    });

    if (!contact) {
      throw new ContactEmailError(
        404,
        "Contato não encontrado.",
        "CONTACT_NOT_FOUND",
      );
    }

    const now = new Date();
    activePreference = await tx.preferenciaComunicacao.findFirst({
      where: {
        contatoId: contact.id,
        canal: "email",
        vigenteDesde: { lte: now },
        OR: [{ vigenteAte: null }, { vigenteAte: { gt: now } }],
      },
      orderBy: [{ vigenteDesde: "desc" }, { criadoEm: "desc" }],
      select: { id: true, situacao: true },
    });
  }

  if (!contact.email?.trim()) {
    throw new ContactEmailError(
      422,
      "Este contato não possui e-mail cadastrado.",
      "CONTACT_EMAIL_MISSING",
    );
  }

  let normalizedEmail: string;
  try {
    normalizedEmail = extractAddress(contact.email);
  } catch {
    throw new ContactEmailError(
      422,
      "O e-mail cadastrado neste contato é inválido.",
      "CONTACT_EMAIL_INVALID",
    );
  }

  if (activePreference?.situacao === "descadastrado") {
    throw new ContactEmailError(
      409,
      "Envio recusado: contato descadastrado (opt-out ativo) para e-mail.",
      "CONTACT_OPT_OUT",
    );
  }

  return { contact, normalizedEmail };
}

/**
 * Fase 1 (Transação curta 1): valida payload, trava contato + preferência de
 * comunicação (`FOR SHARE`), valida configuração do provedor e cria o registro
 * inicial em `envios` com estado `pendente`, sem qualquer I/O de rede.
 */
export async function prepareIndividualContactEmail(input: {
  tx: ContactEmailTx;
  actor: AuthenticatedUser;
  contactId: string;
  payload: IndividualEmailInput;
  correlationId: string;
  idempotencyKey?: string | null;
  provider?: EmailProvider;
}): Promise<PreparedIndividualContactEmail> {
  if (!isValidUuid(input.contactId)) {
    throw new ContactEmailError(
      404,
      "Contato não encontrado.",
      "CONTACT_NOT_FOUND",
    );
  }

  const { assunto, mensagem } = normalizeIndividualEmailInput(input.payload);
  const { contact, normalizedEmail } = await validateAndLockRecipient(
    input.tx,
    input.contactId,
  );

  let provider: EmailProvider;
  if (input.provider) {
    provider = input.provider;
  } else {
    try {
      provider = getEmailProvider();
    } catch (error) {
      const safeCode =
        error instanceof EmailProviderError && error.code
          ? error.code
          : "EMAIL_CONFIG_INVALID";
      throw new ContactEmailError(
        502,
        "Não foi possível enviar o e-mail: configuração do provedor de e-mail inválida ou indisponível.",
        safeCode,
      );
    }
  }

  const hubIdempotencyKey = (
    input.idempotencyKey
      ? `manual:${contact.id}:${input.idempotencyKey}`
      : `manual:${contact.id}:${input.correlationId}`
  ).slice(0, 200);

  const emailMessage = buildIndividualContactEmail({
    recipientEmail: normalizedEmail,
    recipientName: contact.nome,
    subject: assunto,
    body: mensagem,
    contactId: contact.id,
    correlationId: input.correlationId,
    idempotencyKey: hubIdempotencyKey,
  });

  const contentDigest = createHash("sha256")
    .update(`${assunto}\n${mensagem}`)
    .digest("hex");

  const envio = await input.tx.envio.create({
    data: {
      origemTipo: "manual",
      canal: "email",
      contatoId: contact.id,
      solicitadoPorId: input.actor.id,
      emailDestino: normalizedEmail,
      nomeDestino: contact.nome.trim() || null,
      assunto,
      hashConteudo: contentDigest,
      estado: "pendente",
      chaveIdempotencia: hubIdempotencyKey,
    },
  });

  return {
    envioId: envio.id,
    contact,
    normalizedEmail,
    assunto,
    provider,
    emailMessage,
  };
}

/**
 * Fase 2 (fora de qualquer transação DB): executa o envio no provedor de e-mail.
 */
export async function dispatchPreparedContactEmail(
  prepared: PreparedIndividualContactEmail,
): Promise<ContactEmailDispatchOutcome> {
  const startedAt = Date.now();
  let sent: EmailSendResult | undefined;
  let errorCode: string | undefined;
  let transient = false;

  try {
    sent = await prepared.provider.send(prepared.emailMessage);
  } catch (error) {
    errorCode =
      error instanceof EmailProviderError ? error.code : "EMAIL_SEND_FAILED";
    transient =
      error instanceof EmailProviderError ? error.transient : true;
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  return { sent, errorCode, transient, durationMs };
}

/**
 * Fase 3 (Transação curta 2): registra `envio_tentativas`, atualiza `envios`
 * (`aceito` ou `falha`) e grava `eventos_auditoria` quando aceito.
 */
export async function finalizeIndividualContactEmail(input: {
  tx: ContactEmailTx;
  actor: AuthenticatedUser;
  prepared: PreparedIndividualContactEmail;
  outcome: ContactEmailDispatchOutcome;
  correlationId: string;
}): Promise<IndividualEmailDispatchResult> {
  const { tx, actor, prepared, outcome, correlationId } = input;
  const { envioId, contact, normalizedEmail, assunto, provider } = prepared;

  if (outcome.sent) {
    const sent = outcome.sent;
    await tx.envioTentativa.create({
      data: {
        envioId,
        numeroTentativa: 1,
        resultado: "aceito",
        provedor: sent.driver,
        mensagemProvedorId: sent.providerMessageId,
        detalhe: sent.simulated
          ? "Envio individual simulado aceito em desenvolvimento."
          : "Envio individual aceito pelo provedor configurado.",
        duracaoMs: outcome.durationMs,
        metadados: {
          flow: "manual_contact_email",
          simulated: sent.simulated,
        },
      },
    });

    await tx.envio.updateMany({
      where: { id: envioId, estado: "pendente" },
      data: {
        estado: "aceito",
        provedor: sent.driver,
        mensagemProvedorId: sent.providerMessageId,
        aceitoEm: new Date(sent.acceptedAt),
      },
    });

    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: actor.id,
        contactId: contact.id,
        action: "E-mail individual enviado",
        entityType: "envios",
        entityId: envioId,
        reason: `Assunto: ${assunto} · Para ${normalizedEmail}`,
        correlationId,
        after: {
          envioId,
          origemTipo: "manual",
          canal: "email",
          emailDestino: normalizedEmail,
          assunto,
          estado: "aceito",
          provedor: sent.driver,
        },
      },
      tx as unknown as Prisma.TransactionClient,
    );

    return {
      dispatched: true,
      envioId,
      estado: "aceito" as const,
      emailDestino: normalizedEmail,
      assunto,
      provedor: sent.driver,
      providerMessageId: sent.providerMessageId,
      acceptedAt: sent.acceptedAt,
      simulated: sent.simulated,
      correlationId,
    };
  }

  const safeCode = (outcome.errorCode ?? "EMAIL_SEND_FAILED").slice(0, 80);
  const safeReason = outcome.transient
    ? "Falha transitória ao enviar e-mail individual pelo provedor."
    : "Falha definitiva ao enviar e-mail individual pelo provedor.";

  await tx.envioTentativa.create({
    data: {
      envioId,
      numeroTentativa: 1,
      resultado: outcome.transient ? "falha_transitoria" : "falha",
      provedor: provider.driver,
      codigoErro: safeCode,
      detalhe: safeReason,
      duracaoMs: outcome.durationMs,
      metadados: {
        flow: "manual_contact_email",
        transient: outcome.transient,
      },
    },
  });

  await tx.envio.updateMany({
    where: { id: envioId, estado: "pendente" },
    data: {
      estado: "falha",
      falhouEm: new Date(),
      motivoFalha: safeReason,
      codigoErroProvedor: safeCode,
    },
  });

  return {
    dispatched: false,
    envioId,
    estado: "falha" as const,
    emailDestino: normalizedEmail,
    assunto,
    provedor: provider.driver,
    errorCode: safeCode,
    errorMessage: "Não foi possível enviar o e-mail pelo provedor configurado.",
    correlationId,
  };
}

/**
 * Envia um e-mail individual personalizado a partir da Ficha 360° (Issue #96),
 * validando a trava mandatória de opt-out (PB-058), persistindo no Hub
 * Central de Envios (PB-065) com origem_tipo = 'manual' e refletindo na linha
 * do tempo do contato via EventoAuditoria em 3 fases sem I/O dentro de transação.
 */
export async function sendIndividualContactEmail(input: {
  db: ContactEmailDb;
  actor: AuthenticatedUser;
  contactId: string;
  payload: IndividualEmailInput;
  correlationId: string;
  idempotencyKey?: string | null;
  provider?: EmailProvider;
}): Promise<IndividualEmailDispatchResult> {
  const runPrepare = (tx: ContactEmailTx) =>
    prepareIndividualContactEmail({
      tx,
      actor: input.actor,
      contactId: input.contactId,
      payload: input.payload,
      correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey,
      provider: input.provider,
    });

  const prepared =
    typeof input.db.$transaction === "function"
      ? await input.db.$transaction(runPrepare)
      : await runPrepare(input.db);

  const outcome = await dispatchPreparedContactEmail(prepared);

  const runFinalize = (tx: ContactEmailTx) =>
    finalizeIndividualContactEmail({
      tx,
      actor: input.actor,
      prepared,
      outcome,
      correlationId: input.correlationId,
    });

  if (typeof input.db.$transaction === "function") {
    return input.db.$transaction(runFinalize);
  }
  return runFinalize(input.db);
}
