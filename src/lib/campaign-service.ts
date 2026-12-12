import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import D from "./domain.cjs";

export const CAMPAIGN_BLOCK_REASONS = {
  OPT_OUT: "opt_out",
  EMAIL_AUSENTE: "email_ausente",
  EMAIL_INVALIDO: "email_invalido",
  CONTATO_INDISPONIVEL: "contato_indisponivel",
  PREFERENCIA_AUSENTE: "preferencia_ausente",
} as const;

export type CampaignBlockReason =
  (typeof CAMPAIGN_BLOCK_REASONS)[keyof typeof CAMPAIGN_BLOCK_REASONS];

export const CAMPAIGN_REASON_LABELS: Record<CampaignBlockReason, string> = {
  [CAMPAIGN_BLOCK_REASONS.OPT_OUT]: "Descadastrado (opt-out)",
  [CAMPAIGN_BLOCK_REASONS.EMAIL_AUSENTE]: "E-mail ausente",
  [CAMPAIGN_BLOCK_REASONS.EMAIL_INVALIDO]: "E-mail inválido",
  [CAMPAIGN_BLOCK_REASONS.CONTATO_INDISPONIVEL]: "Contato indisponível",
  [CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE]: "Preferência de e-mail ausente",
};

export const CAMPAIGN_SUBJECT_MAX_LENGTH = 180;
export const CAMPAIGN_BODY_MAX_LENGTH = 100_000;
export const CAMPAIGN_PREVIEW_TTL_MS = 30 * 60 * 1000;
export const CAMPAIGN_DEFAULT_PAGE_SIZE = 50;
export const CAMPAIGN_MAX_PAGE_SIZE = 100;

export class CampaignServiceError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "CampaignServiceError";
    this.status = status;
    this.code = code;
  }
}

type CampaignDatabase = Pick<
  Prisma.TransactionClient,
  | "contato"
  | "listaContato"
  | "listaContatoVinculo"
  | "campanhaPrevia"
  | "campanha"
  | "campanhaDestinatario"
>;

export interface CampaignPreferenceSnapshot {
  situacao: string;
  vigenteDesde?: Date | string | null;
  vigenteAte?: Date | string | null;
}

export interface CampaignEligibilityInput {
  contactAvailable: boolean;
  email: string | null | undefined;
  preference: CampaignPreferenceSnapshot | null | undefined;
}

export interface CampaignEligibilityResult {
  eligible: boolean;
  reason: CampaignBlockReason | null;
}

export interface CampaignRecipient extends CampaignEligibilityResult {
  contactId: string;
  nome: string;
  email: string | null;
  available: boolean;
  preference: CampaignPreferenceSnapshot | null;
}

export interface CampaignPreviewRecipient {
  contactId: string;
  name: string;
  email: string | null;
  status: "elegivel" | "bloqueado";
  reason: CampaignBlockReason | null;
  reasonLabel: string | null;
}

export interface CampaignPreviewInput {
  subject?: unknown;
  body?: unknown;
  page?: unknown;
  pageSize?: unknown;
  list?: unknown;
  contactIds?: unknown;
}

export interface CampaignPreviewResult {
  previewToken: string;
  listId: string;
  subject: string;
  total: number;
  eligibleCount: number;
  blockedCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  expiresAt: string;
  recipients: CampaignPreviewRecipient[];
}

export interface ConfirmCampaignInput {
  listId?: unknown;
  subject?: unknown;
  body?: unknown;
  previewToken?: unknown;
}

export interface CampaignRecipientDetail {
  id: string;
  contactId: string;
  name: string;
  email: string;
  status: string;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignDetail {
  id: string;
  listId: string;
  listName: string;
  createdById: string;
  createdByName: string;
  previewId: string;
  subject: string;
  body: string;
  status: string;
  confirmedAt: string;
  snapshotHash: string;
  totalAnalyzed: number;
  eligibleCount: number;
  blockedCount: number;
  recipients: CampaignRecipientDetail[];
}

function normalizeEmail(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().toLowerCase();
  return trimmed || null;
}

function dateValue(raw: Date | string | null | undefined): Date | null {
  if (raw === undefined || raw === null) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function blocked(reason: CampaignBlockReason): CampaignEligibilityResult {
  return { eligible: false, reason };
}

/**
 * Regra única de elegibilidade de campanha. É usada pela prévia e pela
 * confirmação; nenhuma camada de UI decide autorização de e-mail.
 */
export function classifyCampaignRecipient(
  input: CampaignEligibilityInput,
  now: Date = new Date(),
): CampaignEligibilityResult {
  if (!input.contactAvailable) {
    return blocked(CAMPAIGN_BLOCK_REASONS.CONTATO_INDISPONIVEL);
  }

  const preference = input.preference;
  const from = dateValue(preference?.vigenteDesde);
  const until = dateValue(preference?.vigenteAte);
  const preferenceIsCurrent =
    Boolean(preference) &&
    (from === null || from.getTime() <= now.getTime()) &&
    (until === null || until.getTime() > now.getTime());

  // Opt-out vigente é bloqueio compulsório e tem precedência na exibição.
  if (preferenceIsCurrent && preference?.situacao === "descadastrado") {
    return blocked(CAMPAIGN_BLOCK_REASONS.OPT_OUT);
  }

  const email = normalizeEmail(input.email);
  if (!email) {
    return blocked(CAMPAIGN_BLOCK_REASONS.EMAIL_AUSENTE);
  }
  if (email.length > 254 || !D.emailValid(email)) {
    return blocked(CAMPAIGN_BLOCK_REASONS.EMAIL_INVALIDO);
  }

  if (!preferenceIsCurrent) {
    // Ausência de preferência vigente não presume consentimento (PB-058).
    return blocked(CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE);
  }
  if (preference?.situacao !== "permitido") {
    return blocked(CAMPAIGN_BLOCK_REASONS.PREFERENCIA_AUSENTE);
  }

  return { eligible: true, reason: null };
}

export function hashCampaignContent(subject: string, body: string): string {
  return createHash("sha256")
    .update(`${subject.trim()}\u0000${body.trim()}`)
    .digest("hex");
}

export function hashCampaignRecipients(
  recipients: Array<{
    contactId: string;
    nome: string;
    email: string | null;
    classification?: CampaignEligibilityResult;
    eligible?: boolean;
    reason?: CampaignBlockReason | null;
  }>,
): string {
  const lines = recipients
    .map((recipient) => {
      const classification = recipient.classification ?? {
        eligible: recipient.eligible === true,
        reason: recipient.reason ?? null,
      };
      return [
        recipient.contactId,
        recipient.nome,
        normalizeEmail(recipient.email) ?? "",
        classification.eligible
          ? "elegivel"
          : `bloqueado:${classification.reason}`,
      ].join("\u0000");
    })
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function validateCampaignContent(rawSubject: unknown, rawBody: unknown) {
  const subject = typeof rawSubject === "string" ? rawSubject.trim() : "";
  if (!subject) {
    throw new CampaignServiceError(
      422,
      "Informe o assunto da campanha.",
      "CONTEUDO_INVALIDO",
    );
  }
  if (subject.length > CAMPAIGN_SUBJECT_MAX_LENGTH) {
    throw new CampaignServiceError(
      422,
      `O assunto deve ter até ${CAMPAIGN_SUBJECT_MAX_LENGTH} caracteres.`,
      "CONTEUDO_INVALIDO",
    );
  }

  const body = typeof rawBody === "string" ? rawBody.trim() : "";
  if (!body) {
    throw new CampaignServiceError(
      422,
      "Informe o corpo da campanha.",
      "CONTEUDO_INVALIDO",
    );
  }
  if (body.length > CAMPAIGN_BODY_MAX_LENGTH) {
    throw new CampaignServiceError(
      422,
      `O corpo deve ter até ${CAMPAIGN_BODY_MAX_LENGTH} caracteres.`,
      "CONTEUDO_INVALIDO",
    );
  }

  return { subject, body };
}

function positiveInt(value: unknown, fallback: number, max?: number): number {
  const parsed =
    typeof value === "number"
      ? Math.trunc(value)
      : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return typeof max === "number" ? Math.min(parsed, max) : parsed;
}

async function requireList(client: CampaignDatabase, listId: string) {
  if (!isValidUuid(listId)) {
    throw new CampaignServiceError(400, "Lista de contatos inválida.");
  }
  const list = await client.listaContato.findUnique({
    where: { id: listId },
    select: { id: true, nome: true },
  });
  if (!list) {
    throw new CampaignServiceError(
      404,
      "Lista de contatos não encontrada.",
      "LISTA_NAO_ENCONTRADA",
    );
  }
  return list;
}

interface CampaignListMetadata {
  name: string;
  category: string;
  description: string | null;
  compatibility: boolean;
}

function normalizeListMetadata(raw: unknown): CampaignListMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const meta = raw as Record<string, unknown>;
  const name = typeof meta.name === "string" ? meta.name.trim() : "";
  if (!name) return null;

  const category =
    typeof meta.category === "string" && meta.category.trim()
      ? meta.category.trim().slice(0, 100)
      : "Sem categoria";
  const description =
    typeof meta.description === "string" && meta.description.trim()
      ? meta.description.trim().slice(0, 2000)
      : null;

  return {
    name: name.slice(0, 180),
    category,
    description,
    // Somente listas explicitamente marcadas pela UI legada podem ter os
    // vínculos reconciliados. Listas gerenciadas pelo servidor são soberanas.
    compatibility: meta.compatibility === true,
  };
}

function normalizeContactIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !isValidUuid(item)) continue;
    const id = item.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

async function syncCompatibilityListLinks(
  client: CampaignDatabase,
  listId: string,
  actorId: string,
  rawContactIds: unknown,
) {
  const contactIds = normalizeContactIds(rawContactIds);
  if (contactIds === null) return;

  const contacts =
    contactIds.length > 0
      ? await client.contato.findMany({
          where: { id: { in: contactIds }, excluidoEm: null },
          select: { id: true },
        })
      : [];
  const validIds = contacts.map((contact) => contact.id);

  await client.listaContatoVinculo.deleteMany({
    where: {
      listaId: listId,
      ...(validIds.length > 0 ? { contatoId: { notIn: validIds } } : {}),
    },
  });

  if (validIds.length > 0) {
    await client.listaContatoVinculo.createMany({
      data: validIds.map((contatoId) => ({
        listaId: listId,
        contatoId,
        adicionadoPorId: actorId,
      })),
      skipDuplicates: true,
    });
  }
}

/**
 * Compatibilidade temporária com o editor legado, que mantém listas no
 * localStorage. Quando a UI envia os metadados de uma lista ainda inexistente,
 * criamos o registro mínimo e sincronizamos os vínculos informados. A
 * elegibilidade continua sendo recalculada pelo servidor na prévia.
 */
async function ensureCampaignPreviewList(
  client: CampaignDatabase,
  actor: AuthenticatedUser,
  listId: string,
  input: CampaignPreviewInput,
) {
  if (!isValidUuid(listId)) {
    throw new CampaignServiceError(400, "Lista de contatos inválida.");
  }

  let list = await client.listaContato.findUnique({
    where: { id: listId },
    select: { id: true, nome: true, criadoPorId: true },
  });
  const metadata = normalizeListMetadata(input.list);
  let created = false;

  if (!list) {
    if (!metadata) {
      throw new CampaignServiceError(
        404,
        "Lista de contatos não encontrada.",
        "LISTA_NAO_ENCONTRADA",
      );
    }

    try {
      list = await client.listaContato.create({
        data: {
          id: listId,
          nome: metadata.name,
          categoria: metadata.category,
          descricao: metadata.description,
          criadoPorId: actor.id,
        },
        select: { id: true, nome: true, criadoPorId: true },
      });
      created = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      list = await client.listaContato.findUnique({
        where: { id: listId },
        select: { id: true, nome: true, criadoPorId: true },
      });
    }
  }

  if (!list) {
    throw new CampaignServiceError(
      404,
      "Lista de contatos não encontrada.",
      "LISTA_NAO_ENCONTRADA",
    );
  }

  // A reconciliação de vínculos é exclusiva da lista criada/gerida pelo
  // próprio usuário; listas de terceiros permanecem somente leitura.
  if (
    metadata?.compatibility &&
    (created || input.contactIds !== undefined) &&
    (created || list.criadoPorId === actor.id)
  ) {
    await syncCompatibilityListLinks(client, list.id, actor.id, input.contactIds);
  }

  return list;
}

async function loadListRecipients(
  client: CampaignDatabase,
  listId: string,
  now: Date = new Date(),
): Promise<CampaignRecipient[]> {
  const rows = await client.listaContatoVinculo.findMany({
    where: { listaId: listId },
    include: {
      contato: {
        include: {
          preferenciasComunicacao: {
            where: {
              canal: "email",
              vigenteDesde: { lte: now },
              vigenteAte: null,
            },
            orderBy: { vigenteDesde: "desc" },
            take: 1,
          },
        },
      },
    },
    orderBy: [{ contato: { nome: "asc" } }, { contatoId: "asc" }],
  });

  const seen = new Set<string>();
  const recipients: CampaignRecipient[] = [];

  for (const row of rows) {
    if (seen.has(row.contatoId)) continue;
    seen.add(row.contatoId);

    const contato = row.contato;
    const preference = contato.preferenciasComunicacao[0] ?? null;
    const available = contato.excluidoEm === null;
    const classification = classifyCampaignRecipient(
      {
        contactAvailable: available,
        email: contato.email,
        preference,
      },
      now,
    );

    recipients.push({
      contactId: contato.id,
      nome: contato.nome,
      email: contato.email,
      available,
      preference,
      ...classification,
    });
  }

  return recipients;
}

function summarizeRecipients(recipients: CampaignRecipient[]) {
  const eligibleCount = recipients.filter((r) => r.eligible).length;
  return {
    total: recipients.length,
    eligibleCount,
    blockedCount: recipients.length - eligibleCount,
  };
}

function mapPreviewRecipient(
  recipient: CampaignRecipient,
): CampaignPreviewRecipient {
  return {
    contactId: recipient.contactId,
    name: recipient.nome,
    email: recipient.email,
    status: recipient.eligible ? "elegivel" : "bloqueado",
    reason: recipient.reason,
    reasonLabel: recipient.reason
      ? CAMPAIGN_REASON_LABELS[recipient.reason]
      : null,
  };
}

export async function createCampaignPreview(
  client: CampaignDatabase,
  actor: AuthenticatedUser,
  listId: string,
  input: CampaignPreviewInput,
): Promise<CampaignPreviewResult> {
  const { subject, body } = validateCampaignContent(input.subject, input.body);
  const list = await ensureCampaignPreviewList(client, actor, listId, input);
  const now = new Date();
  const recipients = await loadListRecipients(client, listId, now);
  const summary = summarizeRecipients(recipients);
  const pageSize = positiveInt(
    input.pageSize,
    CAMPAIGN_DEFAULT_PAGE_SIZE,
    CAMPAIGN_MAX_PAGE_SIZE,
  );
  const requestedPage = positiveInt(input.page, 1);
  const totalPages = Math.max(1, Math.ceil(summary.total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;

  const preview = await client.campanhaPrevia.create({
    data: {
      criadoEm: now,
      listaId: list.id,
      criadaPorId: actor.id,
      hashConteudo: hashCampaignContent(subject, body),
      hashDestinatarios: hashCampaignRecipients(recipients),
      totalAnalisado: summary.total,
      totalElegiveis: summary.eligibleCount,
      totalBloqueados: summary.blockedCount,
      expiraEm: new Date(now.getTime() + CAMPAIGN_PREVIEW_TTL_MS),
    },
  });

  return {
    previewToken: preview.id,
    listId: list.id,
    subject,
    total: summary.total,
    eligibleCount: summary.eligibleCount,
    blockedCount: summary.blockedCount,
    page,
    pageSize,
    totalPages,
    expiresAt: preview.expiraEm.toISOString(),
    recipients: recipients
      .slice(start, start + pageSize)
      .map(mapPreviewRecipient),
  };
}

function dateToIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export async function getCampaignById(
  client: CampaignDatabase,
  campaignId: string,
): Promise<CampaignDetail | null> {
  if (!isValidUuid(campaignId)) return null;

  const campaign = await client.campanha.findUnique({
    where: { id: campaignId },
    include: {
      lista: { select: { id: true, nome: true } },
      criadaPor: { select: { id: true, nome: true } },
      destinatarios: {
        orderBy: [{ nomeSnapshot: "asc" }, { contatoId: "asc" }],
      },
    },
  });

  if (!campaign) return null;

  return {
    id: campaign.id,
    listId: campaign.listaId,
    listName: campaign.lista.nome,
    createdById: campaign.criadaPor.id,
    createdByName: campaign.criadaPor.nome,
    previewId: campaign.previaId,
    subject: campaign.assunto,
    body: campaign.corpo,
    status: campaign.status,
    confirmedAt: dateToIso(campaign.confirmadaEm),
    snapshotHash: campaign.snapshotHash,
    totalAnalyzed: campaign.totalAnalisado,
    eligibleCount: campaign.totalElegiveis,
    blockedCount: campaign.totalBloqueados,
    recipients: campaign.destinatarios.map((recipient) => ({
      id: recipient.id,
      contactId: recipient.contatoId,
      name: recipient.nomeSnapshot,
      email: recipient.emailSnapshot,
      status: recipient.status,
      reason: recipient.motivoBloqueio,
      createdAt: dateToIso(recipient.criadoEm),
      updatedAt: dateToIso(recipient.atualizadoEm),
    })),
  };
}

export async function confirmCampaign(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  input: ConfirmCampaignInput,
  correlationId: string,
): Promise<CampaignDetail> {
  if (!isValidUuid(input.listId)) {
    throw new CampaignServiceError(400, "Lista de contatos inválida.");
  }
  if (!isValidUuid(input.previewToken)) {
    throw new CampaignServiceError(
      400,
      "Token de prévia inválido.",
      "PREVIA_INVALIDA",
    );
  }

  const { subject, body } = validateCampaignContent(input.subject, input.body);
  const list = await requireList(tx, input.listId);
  const now = new Date();

  const preview = await tx.campanhaPrevia.findUnique({
    where: { id: input.previewToken },
  });
  if (!preview) {
    throw new CampaignServiceError(
      409,
      "A revisão não foi encontrada. Gere uma nova prévia antes de confirmar.",
      "PREVIA_INVALIDA",
    );
  }
  if (preview.criadaPorId !== actor.id) {
    throw new CampaignServiceError(
      403,
      "A prévia pertence a outro usuário.",
      "PREVIA_DE_OUTRO_USUARIO",
    );
  }
  if (preview.listaId !== list.id) {
    throw new CampaignServiceError(
      409,
      "A lista informada não corresponde à revisão apresentada.",
      "PREVIA_DESATUALIZADA",
    );
  }
  if (preview.consumidaEm) {
    throw new CampaignServiceError(
      409,
      "Esta revisão já foi confirmada. Gere uma nova prévia.",
      "PREVIA_CONSUMIDA",
    );
  }
  if (preview.expiraEm.getTime() <= now.getTime()) {
    throw new CampaignServiceError(
      409,
      "A revisão expirou. Gere uma nova prévia antes de confirmar.",
      "PREVIA_EXPIRADA",
    );
  }

  const hashConteudo = hashCampaignContent(subject, body);
  if (hashConteudo !== preview.hashConteudo) {
    throw new CampaignServiceError(
      409,
      "O conteúdo da campanha mudou desde a revisão. Gere uma nova prévia.",
      "PREVIA_DESATUALIZADA",
    );
  }

  // Nunca confiar na seleção do cliente: recalcula a partir do estado atual.
  const recipients = await loadListRecipients(tx, list.id, now);
  const summary = summarizeRecipients(recipients);
  const hashDestinatarios = hashCampaignRecipients(recipients);

  if (
    hashDestinatarios !== preview.hashDestinatarios ||
    summary.total !== preview.totalAnalisado ||
    summary.eligibleCount !== preview.totalElegiveis ||
    summary.blockedCount !== preview.totalBloqueados
  ) {
    throw new CampaignServiceError(
      409,
      "A lista ou a elegibilidade dos contatos mudou desde a revisão. Gere uma nova prévia.",
      "PREVIA_DESATUALIZADA",
    );
  }

  if (summary.eligibleCount === 0) {
    throw new CampaignServiceError(
      422,
      "Não há destinatários elegíveis nesta lista.",
      "SEM_DESTINATARIOS_ELEGIVEIS",
    );
  }

  const eligible = recipients.filter((recipient) => recipient.eligible);
  const claim = await tx.campanhaPrevia.updateMany({
    where: {
      id: preview.id,
      criadaPorId: actor.id,
      consumidaEm: null,
      expiraEm: { gt: now },
    },
    data: { consumidaEm: now },
  });
  if (claim.count !== 1) {
    throw new CampaignServiceError(
      409,
      "Esta revisão já foi consumida ou expirou. Gere uma nova prévia.",
      "PREVIA_CONSUMIDA",
    );
  }

  const snapshotHash = createHash("sha256")
    .update(`${hashConteudo}:${hashDestinatarios}`)
    .digest("hex");

  const campaign = await tx.campanha.create({
    data: {
      criadoEm: now,
      listaId: list.id,
      criadaPorId: actor.id,
      previaId: preview.id,
      assunto: subject,
      corpo: body,
      status: "confirmada",
      confirmadaEm: now,
      snapshotHash,
      totalAnalisado: summary.total,
      totalElegiveis: summary.eligibleCount,
      totalBloqueados: summary.blockedCount,
    },
  });

  await tx.campanhaDestinatario.createMany({
    data: eligible.map((recipient) => ({
      campanhaId: campaign.id,
      contatoId: recipient.contactId,
      emailSnapshot: normalizeEmail(recipient.email)!,
      nomeSnapshot: recipient.nome,
      status: "pendente",
    })),
  });

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "Campanha confirmada",
      entityType: "Campanha",
      entityId: campaign.id,
      correlationId,
      after: {
        listaId: list.id,
        previaId: preview.id,
        assunto: subject,
        totalAnalisado: summary.total,
        totalElegiveis: summary.eligibleCount,
        totalBloqueados: summary.blockedCount,
      },
    },
    tx,
  );

  const detail = await getCampaignById(tx, campaign.id);
  if (!detail) {
    throw new CampaignServiceError(
      500,
      "Não foi possível carregar a campanha confirmada.",
      "CAMPANHA_NAO_ENCONTRADA",
    );
  }
  return detail;
}
