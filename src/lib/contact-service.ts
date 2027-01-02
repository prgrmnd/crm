import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import {
  OPT_OUT_CANCEL_REASON,
  OPT_OUT_EVENT_TYPE,
  cancelPendingAutomationExecutionsForContact,
} from "@/lib/automation-engine-service.ts";
import { executePostRegistrationTriage } from "@/lib/post-registration-triage-service.ts";
import type {
  AdhesionReceiptFile,
  CanDeleteContactResult,
  Contact,
  ContactOptOutDetails,
  CRMState,
  DonationPlan,
  HistoryEvent,
  Origin,
  Payment,
  User,
} from "../types/crm";
import D from "./domain.cjs";

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STRICT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const OFFICIAL_STAGES = [
  "Aprendizado e descoberta",
  "Reconhecimento do problema",
  "Consideração da solução",
  "Decisão de doação",
] as const;

const INTERACTION_LABELS: Record<string, string> = {
  telefone: "Telefone",
  whatsapp: "WhatsApp",
  reuniao: "Reunião presencial",
  email: "E-mail",
};

const RESPONSE_LABELS: Record<string, string> = {
  positiva: "Positiva",
  negativa: "Negativa",
  descadastro: "Pedido de descadastro",
};

const DEFAULT_OPTOUT_CONTENT = "Pedido de descadastro registrado manualmente";

export class ContactServiceError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ContactServiceError";
    this.status = status;
    this.code = code;
  }
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

export interface ContactQueryParams {
  page?: number;
  pageSize?: number;
  tab?: "all" | "leads" | "donors" | string;
  donorsOnly?: boolean;
  enrolled?: boolean;
  mode?: string;
  q?: string;
  origin?: string;
  owner?: string;
  period?: string;
  lossReason?: string;
  funnel?: string;
  status?: string;
  stage?: string | number;
  ids?: string[];
}

export interface PaginatedContactsResult {
  contacts: Contact[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ContactMutationInput {
  name?: unknown;
  type?: unknown;
  email?: unknown;
  phone?: unknown;
  document?: unknown;
  origin?: unknown;
  funnel?: unknown;
  stage?: unknown;
  owner?: unknown;
  version?: unknown;
  dataCadastro?: unknown;
}

export interface InteractionInput {
  canal?: unknown;
  channel?: unknown;
  ocorridoEm?: unknown;
  date?: unknown;
  resumo?: unknown;
  summary?: unknown;
}

export interface ResponseInput {
  classificacao?: unknown;
  classification?: unknown;
  conteudo?: unknown;
  message?: unknown;
  motivo?: unknown;
  reason?: unknown;
  observacao?: unknown;
  envioDestinatarioId?: unknown;
}

function formatDateTimeBR(value: Date | string): string {
  try {
    return new Date(value).toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(value);
  }
}

function normalizeEmail(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function normalizeDigits(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const digits = String(raw).replace(/\D/g, "");
  return digits ? digits : null;
}

function normalizePhone(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const digits = D.normalizePhoneDigits(raw);
  return digits ? digits : null;
}

function normalizeOriginCode(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeFunnel(raw: unknown): "inbound" | "outbound" | null {
  if (typeof raw !== "string") return null;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "inbound" || lowered === "outbound") return lowered;
  return null;
}

export function normalizeInteractionChannelInput(
  raw: unknown,
): "telefone" | "whatsapp" | "reuniao" | "email" | null {
  if (typeof raw !== "string") return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (normalized === "telefone" || normalized === "phone") return "telefone";
  if (normalized === "whatsapp") return "whatsapp";
  if (
    normalized === "reuniao" ||
    normalized === "reuniao presencial" ||
    normalized === "presencial"
  ) {
    return "reuniao";
  }
  if (normalized === "email" || normalized === "e-mail") return "email";
  return null;
}

export function normalizeResponseClassificationInput(
  raw: unknown,
): "positiva" | "negativa" | "descadastro" | null {
  if (typeof raw !== "string") return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (normalized === "positiva") return "positiva";
  if (normalized === "negativa") return "negativa";
  if (
    normalized === "descadastro" ||
    normalized === "pedido de descadastro" ||
    normalized === "optout" ||
    normalized === "opt-out" ||
    normalized === "unsubscribe"
  ) {
    return "descadastro";
  }
  return null;
}

function normalizeDonationMode(raw: unknown): "Pontual" | "Recorrente" | null {
  if (typeof raw !== "string") return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (normalized === "pontual") return "Pontual";
  if (normalized === "recorrente") return "Recorrente";
  return null;
}

function normalizeStatusFilter(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const normalized = trimmed
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (normalized === "socio inscrito") return "Sócio Inscrito";
  if (normalized === "potencial doador") return "Potencial doador";
  if (normalized === "ativo") return "Ativo";
  if (normalized === "suspenso") return "Suspenso";
  if (normalized === "inadimplente") return "Inadimplente";
  if (normalized === "pausado") return "Pausado";
  if (normalized === "cancelado") return "Cancelado";
  return trimmed;
}

function toNumericAmount(value: unknown): number {
  if (value && typeof value === "object" && "toNumber" in value) {
    const num = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) ? num : 0;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

export function isContactSocioInscrito(
  contact: Contact | null | undefined,
  payments: Payment[] = [],
): boolean {
  if (!contact?.plan) return false;
  if (typeof contact.socioInscrito === "boolean") {
    return contact.socioInscrito;
  }
  if (typeof contact.receivedCount === "number") {
    return contact.receivedCount === 0;
  }
  return !payments.some((p) => p.contactId === contact.id && p.amount > 0);
}

interface DatabasePaymentSummary {
  count: number;
  total: number;
}

function summarizeRecebimentosRows(rows: any[] | undefined): DatabasePaymentSummary {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { count: 0, total: 0 };
  }
  let count = 0;
  let total = 0;
  for (const row of rows) {
    const amount = toNumericAmount(row?.valorRecebido);
    if (amount > 0) {
      count += 1;
      total += amount;
    }
  }
  return { count, total: Math.round(total * 100) / 100 };
}

function mapDatabaseArquivoToReceiptFile(
  arquivo: any,
): AdhesionReceiptFile | null {
  if (!arquivo) return null;
  return {
    id: arquivo.id,
    nomeOriginal: arquivo.nomeOriginal,
    mimeType: arquivo.mimeType,
    tamanhoBytes: Number(arquivo.tamanhoBytes),
    caminho: arquivo.caminho,
    hashSha256: arquivo.hashSha256,
    categoria: arquivo.categoria,
    criadoEm:
      arquivo.criadoEm instanceof Date
        ? arquivo.criadoEm.toISOString()
        : String(arquivo.criadoEm),
  };
}

function mapDatabasePlanToDonationPlan(plan: any): DonationPlan | undefined {
  if (!plan) return undefined;
  const amount = toNumericAmount(plan.valorPactuado);
  const date =
    plan.dataAdesao instanceof Date
      ? plan.dataAdesao.toISOString()
      : String(plan.dataAdesao);
  const hasActiveSuspension =
    Array.isArray(plan.suspensoes) && plan.suspensoes.length > 0;
  return {
    ...(plan.id ? { id: plan.id } : {}),
    mode: plan.modalidade === "Pontual" ? "Pontual" : "Recorrente",
    amount,
    due: plan.diaVencimento ?? null,
    since: date.slice(0, 10),
    adheredAt: date,
    status: hasActiveSuspension ? "Suspenso" : "Ativo",
    ...(plan.comprovanteArquivo !== undefined
      ? { receiptFile: mapDatabaseArquivoToReceiptFile(plan.comprovanteArquivo) }
      : {}),
  };
}

function mapDatabaseRecebimentoToPayment(rec: any): Payment {
  const dataPagamento =
    rec.dataPagamento instanceof Date
      ? rec.dataPagamento.toISOString().slice(0, 10)
      : String(rec.dataPagamento).slice(0, 10);
  const period = rec.competencia?.competencia
    ? (rec.competencia.competencia instanceof Date
        ? rec.competencia.competencia.toISOString()
        : String(rec.competencia.competencia)
      ).slice(0, 7)
    : dataPagamento.slice(0, 7);
  return {
    id: rec.id,
    contactId: rec.contatoId,
    amount: toNumericAmount(rec.valorRecebido),
    date: dataPagamento,
    period,
    mode: rec.planoAdesao?.modalidade === "Pontual" ? "Pontual" : "Recorrente",
    pix: rec.referenciaPix || "",
    destination: "",
    attachment: rec.comprovanteArquivoId ?? null,
    at:
      rec.criadoEm instanceof Date
        ? rec.criadoEm.toISOString()
        : String(rec.criadoEm),
    actor: rec.registradoPorId,
    actorName: rec.registradoPor?.nome || "—",
    receipt: rec.recibo?.codigo || "",
  };
}

function mapPreferenceToOptOutDetails(pref: any): ContactOptOutDetails | null {
  if (!pref || pref.situacao !== "descadastrado") return null;
  return {
    at:
      pref.vigenteDesde instanceof Date
        ? pref.vigenteDesde.toISOString()
        : String(pref.vigenteDesde),
    actorId: pref.autorId ?? null,
    actorName: pref.autor?.nome || undefined,
    reason: pref.motivo || undefined,
  };
}

const activeLossEpisode = {
  where: { encerradoEm: null },
  include: {
    motivo: true,
    etapaPerda: true,
    etapaCaptacaoSaida: true,
    usuarioRegistro: { select: { nome: true } },
  },
} satisfies Prisma.Contato$episodiosPerdaArgs;

function mapDatabaseRowToContact(
  r: any,
  history: HistoryEvent[] = [],
  paymentSummary?: DatabasePaymentSummary,
): Contact {
  const activeDescadastro = (r.preferenciasComunicacao || []).find(
    (p: any) => p.situacao === "descadastrado",
  );
  const plan = mapDatabasePlanToDonationPlan(r.planosAdesao?.[0]);
  const summary =
    paymentSummary ?? summarizeRecebimentosRows(r.recebimentos);
  const socioInscrito = Boolean(plan && summary.count === 0);
  const episode = r.episodiosPerda?.[0];
  return {
    id: r.id,
    name: r.nome,
    email: r.email || "",
    phone: r.telefone || "",
    document: r.documento || "",
    type: r.tipoPessoa as "PF" | "PJ",
    origin: (r.origem?.nome || "Site") as Origin,
    funnel: (r.classificacao === "inbound" ? "Inbound" : "Outbound") as
      | "Inbound"
      | "Outbound",
    stage: Math.max(0, (r.etapaCaptacao?.ordem ?? 1) - 1),
    owner: r.responsavelId,
    ownerName: r.responsavel?.nome || "",
    version: r.versao,
    created:
      r.dataCadastro instanceof Date
        ? r.dataCadastro.toISOString()
        : String(r.dataCadastro),
    optOut: Boolean(activeDescadastro),
    optOutDetails: mapPreferenceToOptOutDetails(activeDescadastro),
    plan,
    ...(episode && {
      cadenceExit: {
        episodeId: episode.id,
        reason: episode.motivo.nome,
        note: episode.observacao ?? "",
        date: episode.dataSaida.toISOString().slice(0, 10),
        actorName: episode.usuarioRegistro.nome,
        stage: (episode.etapaCaptacaoSaida?.ordem ?? 0) - 1,
        captureStageName: episode.etapaCaptacaoSaida?.nome || "Não informada",
        lossStage: episode.etapaPerda.ordem - 1,
        followUpDate: episode.dataRetomada?.toISOString().slice(0, 10),
      },
    }),
    socioInscrito,
    receivedCount: summary.count,
    totalReceived: summary.total,
    history,
  };
}

function buildContactAuditSnapshot(contact: Contact) {
  return {
    id: contact.id,
    name: contact.name,
    email: contact.email || null,
    phone: contact.phone || null,
    document: contact.document || null,
    type: contact.type,
    origin: contact.origin,
    funnel: contact.funnel,
    stage: contact.stage,
    owner: contact.owner,
    version: contact.version,
  };
}

function describeAuditEvent(event: any): string {
  if (event.motivo) return String(event.motivo);
  if (event.depois && typeof event.depois === "object") {
    const d = event.depois as Record<string, unknown>;
    if (d.origin && d.funnel) {
      if (event.antes && typeof event.antes === "object") {
        const a = event.antes as Record<string, unknown>;
        if (a.origin !== d.origin || a.funnel !== d.funnel) {
          return `${a.origin || "—"} / ${a.funnel || "—"} → ${d.origin} / ${d.funnel}`;
        }
      }
      return `${d.origin} · ${d.funnel}`;
    }
    if (d.resumo) return String(d.resumo);
  }
  return "";
}

async function resolveOrigin(tx: Prisma.TransactionClient, rawOrigin: unknown) {
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) {
    throw new ContactServiceError(400, "Selecione uma origem válida.");
  }
  const trimmed = rawOrigin.trim();
  const normalizedCode = normalizeOriginCode(trimmed);
  const origin = await tx.origem.findFirst({
    where: {
      ativo: true,
      OR: [
        { codigo: normalizedCode },
        { codigo: trimmed.toLowerCase() },
        { nome: { equals: trimmed, mode: "insensitive" } },
      ],
    },
  });
  if (!origin) {
    throw new ContactServiceError(400, "Origem informada não encontrada.");
  }
  return origin;
}

async function resolveStageByZeroBasedIndex(
  tx: Prisma.TransactionClient,
  rawStage: unknown,
) {
  const index = rawStage === undefined || rawStage === "" ? 0 : Number(rawStage);
  if (!Number.isInteger(index) || index < 0 || index > 3) {
    throw new ContactServiceError(400, "Selecione uma etapa de captação válida.");
  }
  const etapa = await tx.etapaCaptacao.findUnique({
    where: { ordem: index + 1 },
  });
  if (!etapa) {
    throw new ContactServiceError(400, "Etapa de captação não encontrada.");
  }
  return etapa;
}

async function resolveOwnerId(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  rawOwner: unknown,
  fallbackOwnerId: string,
): Promise<string> {
  if (rawOwner === undefined || rawOwner === null || rawOwner === "") {
    return fallbackOwnerId;
  }
  if (!isValidUuid(rawOwner)) {
    throw new ContactServiceError(400, "Operador responsável inválido.");
  }
  if (actor.profile !== "administrador" && rawOwner !== fallbackOwnerId) {
    throw new ContactServiceError(
      403,
      "Somente administradores podem atribuir outro operador responsável.",
    );
  }
  const owner = await tx.usuario.findFirst({
    where: { id: rawOwner, ativo: true },
    select: { id: true },
  });
  if (!owner) {
    throw new ContactServiceError(
      400,
      "Operador responsável não encontrado ou inativo.",
    );
  }
  return owner.id;
}

export function filterContactsList(
  contacts: Contact[],
  params: ContactQueryParams = {},
  payments: Payment[] = [],
): Contact[] {
  const q = (params.q || "").trim().toLocaleLowerCase("pt-BR");
  const tab = params.tab || "all";
  const normalizedStatus = normalizeStatusFilter(params.status);
  const normalizedMode = params.mode ? normalizeDonationMode(params.mode) : null;
  if (params.mode && !normalizedMode) return [];

  return contacts.filter((c) => {
    if (params.ids && params.ids.length > 0) {
      if (!params.ids.includes(c.id)) return false;
    }

    if (params.donorsOnly && !c.plan) {
      return false;
    }

    if (tab === "captacao") {
      if (c.plan || c.cadenceExit) return false;
    } else if (tab === "perdas") {
      if (!c.cadenceExit || (params.lossReason && c.cadenceExit.reason !== params.lossReason)) return false;
    } else if (tab === "leads" || tab === "Potenciais" || tab === "Potenciais doadores") {
      if (c.plan) return false;
    } else if (tab === "donors" || tab === "Doadores") {
      if (!c.plan) return false;
    }

    if (normalizedMode) {
      if (!c.plan || c.plan.mode !== normalizedMode) return false;
    }

    if (typeof params.enrolled === "boolean") {
      const isEnrolled = isContactSocioInscrito(c, payments);
      if (params.enrolled !== isEnrolled) return false;
    }

    if (q) {
      const match = [c.name, c.email, c.phone, c.document].some((v) =>
        (v || "").toLocaleLowerCase("pt-BR").includes(q),
      );
      if (!match) return false;
    }

    if (params.origin && c.origin !== params.origin) {
      return false;
    }

    if (params.owner && c.owner !== params.owner) {
      return false;
    }

    if (params.funnel && c.funnel.toLowerCase() !== params.funnel.toLowerCase()) {
      return false;
    }

    if (normalizedStatus) {
      if (normalizedStatus === "Sócio Inscrito") {
        if (!isContactSocioInscrito(c, payments)) return false;
      } else {
        const contactStatus = c.plan?.status || "Potencial doador";
        if (contactStatus !== normalizedStatus) return false;
      }
    }

    if (params.stage !== undefined && params.stage !== "") {
      if (String(c.stage) !== String(params.stage)) return false;
    }

    if (params.period) {
      const contactPeriod = c.cadenceExit?.date
        ? c.cadenceExit.date.slice(0, 7)
        : (c.created || "").slice(0, 7);
      if (contactPeriod !== params.period) return false;
    }

    return true;
  });
}

export function paginateContacts(
  filtered: Contact[],
  page: number = 1,
  pageSize: number = 10,
): PaginatedContactsResult {
  const safePageSize = Math.max(1, pageSize);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const safePage = Math.max(1, Math.min(page, totalPages));

  const start = (safePage - 1) * safePageSize;
  const contacts = total === 0 ? [] : filtered.slice(start, start + safePageSize);

  return {
    contacts,
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages,
  };
}

export function exportContactsToCSV(
  contacts: Contact[],
  payments: Payment[] = [],
): string {
  const escapeCSVValue = (val: unknown): string => {
    const str = String(val ?? "");
    const sanitized = str
      .replace(/^(?:[\t\r\n ]*[=+\-@]|[\t\r])/, "'$&")
      .replace(/"/g, '""');
    return `"${sanitized}"`;
  };

  const headers = [
    "Nome",
    "Email",
    "Telefone",
    "Tipo",
    "Origem",
    "Funil",
    "Etapa",
    "Status",
    "Identificação",
  ];

  const rows = contacts.map((c) => {
    const isEnrolled = isContactSocioInscrito(c, payments);
    const stageName = OFFICIAL_STAGES[c.stage] || "";
    const status = c.plan?.status || "Potencial doador";
    const identificacao = isEnrolled ? "Sócio Inscrito" : "";

    return [
      escapeCSVValue(c.name),
      escapeCSVValue(c.email || ""),
      escapeCSVValue(c.phone || ""),
      escapeCSVValue(c.type || "PF"),
      escapeCSVValue(c.origin || ""),
      escapeCSVValue(c.funnel || ""),
      escapeCSVValue(stageName),
      escapeCSVValue(status),
      escapeCSVValue(identificacao),
    ].join(";");
  });

  return "\uFEFF" + [headers.join(";"), ...rows].join("\r\n");
}

export interface ContactFilterBuildResult {
  where: any;
  empty: boolean;
}

export function buildContactWhere(
  params: ContactQueryParams = {},
  now: Date = new Date(),
): ContactFilterBuildResult {
  const activeSuspensionWhere = {
    inicioEm: { lte: now },
    OR: [{ fimEm: null }, { fimEm: { gt: now } }],
  };
  const positivePaymentWhere = { valorRecebido: { gt: 0 } };
  const emptyResult = (): ContactFilterBuildResult => ({ where: {}, empty: true });
  const where: any = {
    excluidoEm: null,
  };
  const andClauses: any[] = [];

  const isCaptacao = params.tab === "captacao";
  const isLosses = params.tab === "perdas";
  const lossFilter: Prisma.EpisodioPerdaWhereInput = { encerradoEm: null };
  if (isLosses) {
    where.episodiosPerda = { some: lossFilter };
    if (params.lossReason) lossFilter.motivo = { nome: params.lossReason };
  }
  const isLeadsTab =
    params.tab === "leads" ||
    params.tab === "Potenciais" ||
    params.tab === "Potenciais doadores";
  const isDonorsTab =
    params.tab === "donors" ||
    params.tab === "Doadores" ||
    params.donorsOnly === true;

  if (params.donorsOnly === true && (isCaptacao || isLeadsTab)) {
    return emptyResult();
  }

  const normalizedMode = params.mode ? normalizeDonationMode(params.mode) : null;
  if (params.mode && !normalizedMode) {
    return emptyResult();
  }

  const normalizedStatus = normalizeStatusFilter(params.status);

  let requiresPlan = isDonorsTab || Boolean(normalizedMode);
  let requiresNoPlan = isCaptacao || isLeadsTab;
  let requiresNoPayments = false;
  let requiresPayments = false;
  const planSome: any = {};

  if (normalizedMode) {
    planSome.modalidade = normalizedMode;
  }

  if (params.enrolled === true) {
    requiresPlan = true;
    requiresNoPayments = true;
  } else if (params.enrolled === false) {
    if (normalizedStatus === "Sócio Inscrito") {
      return emptyResult();
    }
    if (requiresPlan) {
      requiresPayments = true;
    } else if (!requiresNoPlan) {
      andClauses.push({
        OR: [
          { planosAdesao: { none: {} } },
          { recebimentos: { some: positivePaymentWhere } },
        ],
      });
    }
  }

  if (normalizedStatus) {
    if (isCaptacao && normalizedStatus !== "Potencial doador") {
      return emptyResult();
    }
    if (normalizedStatus === "Potencial doador") {
      requiresNoPlan = true;
    } else if (normalizedStatus === "Sócio Inscrito") {
      requiresPlan = true;
      requiresNoPayments = true;
    } else if (normalizedStatus === "Ativo") {
      requiresPlan = true;
      planSome.suspensoes = { none: activeSuspensionWhere };
    } else if (normalizedStatus === "Suspenso") {
      requiresPlan = true;
      planSome.suspensoes = { some: activeSuspensionWhere };
    } else {
      return emptyResult();
    }
  }

  if (requiresPlan && requiresNoPlan) {
    return emptyResult();
  }
  if (requiresNoPayments && requiresPayments) {
    return emptyResult();
  }

  if (isCaptacao) {
    // Funil de captação (PB-012): potenciais doadores dentro da cadência, isto é,
    // sem plano de adesão e sem episódio de perda aberto.
    where.planosAdesao = { none: {} };
    where.episodiosPerda = { none: { encerradoEm: null } };
  } else if (requiresNoPlan) {
    where.planosAdesao = { none: {} };
  } else if (requiresPlan) {
    where.planosAdesao = { some: planSome };
  }

  if (requiresNoPayments) {
    where.recebimentos = { none: positivePaymentWhere };
  } else if (requiresPayments) {
    where.recebimentos = { some: positivePaymentWhere };
  }

  if (params.ids && params.ids.length > 0) {
    const validIds = params.ids.slice(0, 1000).filter(isValidUuid);
    if (validIds.length === 0) return emptyResult();
    where.id = { in: validIds };
  }

  if (params.q) {
    const q = params.q.trim();
    const digits = q.replace(/\D/g, "");
    const orClauses: any[] = [
      { nome: { contains: q, mode: "insensitive" } },
      { email: { contains: q, mode: "insensitive" } },
      { telefone: { contains: q } },
      { documento: { contains: q } },
    ];
    if (digits && digits !== q) {
      orClauses.push({ telefone: { contains: digits } });
      orClauses.push({ documento: { contains: digits } });
    }
    where.OR = orClauses;
  }

  if (params.origin) {
    where.origem = {
      is: {
        OR: [
          { nome: { equals: params.origin, mode: "insensitive" } },
          { codigo: { equals: normalizeOriginCode(params.origin) } },
          { codigo: { equals: params.origin.toLowerCase() } },
        ],
      },
    };
  }

  if (params.owner) {
    if (!isValidUuid(params.owner)) return { where, empty: true };
    where.responsavelId = params.owner;
  }

  if (params.funnel) {
    const funnel = normalizeFunnel(params.funnel);
    if (!funnel) return { where, empty: true };
    where.classificacao = { equals: funnel };
  }

  if (params.stage !== undefined && params.stage !== "") {
    const stageIdx = Number(params.stage);
    if (!Number.isInteger(stageIdx) || stageIdx < 0 || stageIdx > 3) {
      return { where, empty: true };
    }
    where.etapaCaptacao = { is: { ordem: stageIdx + 1 } };
  }

  if (params.period) {
    const [year, month] = params.period.split("-").map(Number);
    if (Number.isFinite(year) && Number.isFinite(month) && month >= 1 && month <= 12) {
      const dateRange = {
        gte: new Date(Date.UTC(year, month - 1, 1)),
        lt: new Date(Date.UTC(year, month, 1)),
      };
      if (isLosses) lossFilter.dataSaida = dateRange;
      else where.dataCadastro = dateRange;
    }
  }

  if (andClauses.length > 0) {
    where.AND = andClauses;
  }

  return { where, empty: false };
}

export async function queryContactsFromDatabase(
  prisma: any,
  params: ContactQueryParams = {},
): Promise<PaginatedContactsResult> {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(1000, Math.max(1, Number(params.pageSize) || 10));
  const emptyPage = (): PaginatedContactsResult => ({
    contacts: [],
    total: 0,
    page: 1,
    pageSize,
    totalPages: 1,
  });

  const now = new Date();
  const activeSuspensionWhere = {
    inicioEm: { lte: now },
    OR: [{ fimEm: null }, { fimEm: { gt: now } }],
  };
  const built = buildContactWhere(params, now);
  if (built.empty) return emptyPage();
  const where = built.where;
  const total = await prisma.contato.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(1, Math.min(page, totalPages));

  const rows = await prisma.contato.findMany({
    where,
    include: {
      origem: true,
      etapaCaptacao: true,
      episodiosPerda: activeLossEpisode,
      responsavel: { select: { id: true, nome: true, email: true } },
      planosAdesao: {
        orderBy: { criadoEm: "desc" },
        include: {
          comprovanteArquivo: true,
          suspensoes: {
            where: activeSuspensionWhere,
            select: { id: true },
          },
        },
      },
      preferenciasComunicacao: {
        where: {
          canal: "email",
          situacao: "descadastrado",
          vigenteDesde: { lte: now },
          OR: [{ vigenteAte: null }, { vigenteAte: { gt: now } }],
        },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
    skip: (safePage - 1) * pageSize,
    take: pageSize,
    orderBy: [{ dataCadastro: "desc" }, { criadoEm: "desc" }, { id: "asc" }],
  });

  const paymentSummaryByContactId = new Map<string, DatabasePaymentSummary>();
  const rowIds = rows.map((r: any) => r.id);
  if (rowIds.length > 0 && typeof prisma.recebimento?.groupBy === "function") {
    const grouped = await prisma.recebimento.groupBy({
      by: ["contatoId"],
      where: {
        contatoId: { in: rowIds },
        valorRecebido: { gt: 0 },
      },
      _count: { _all: true },
      _sum: { valorRecebido: true },
    });
    for (const g of grouped) {
      paymentSummaryByContactId.set(g.contatoId, {
        count: Number(g._count?._all ?? 0),
        total: Math.round(toNumericAmount(g._sum?.valorRecebido) * 100) / 100,
      });
    }
  }

  const contacts: Contact[] = rows.map((r: any) =>
    mapDatabaseRowToContact(
      r,
      [],
      paymentSummaryByContactId.get(r.id) ?? { count: 0, total: 0 },
    ),
  );

  return {
    contacts,
    total,
    page: safePage,
    pageSize,
    totalPages,
  };
}

export async function resolveContactIdsByFilters(
  prisma: any,
  params: ContactQueryParams = {},
): Promise<string[]> {
  const built = buildContactWhere(params);
  if (built.empty) return [];

  const ids: string[] = [];
  const pageSize = 1000;
  let page = 1;
  for (;;) {
    const rows = await prisma.contato.findMany({
      where: built.where,
      select: { id: true },
      orderBy: [{ dataCadastro: "desc" }, { criadoEm: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    rows.forEach((row: { id: string }) => ids.push(row.id));
    if (rows.length < pageSize) break;
    page += 1;
  }

  return ids;
}

/**
 * Busca todos os contatos que satisfazem os filtros, percorrendo as páginas do
 * banco. Usado pela exportação para não limitar o arquivo ao tamanho de uma
 * página da listagem.
 */
export async function queryAllContactsFromDatabase(
  prisma: any,
  params: ContactQueryParams = {},
): Promise<Contact[]> {
  const pageSize = 1000;
  const contacts = new Map<string, Contact>();
  let page = 1;
  let totalPages = 1;

  do {
    const result = await queryContactsFromDatabase(prisma, {
      ...params,
      page,
      pageSize,
    });
    result.contacts.forEach((contact) => contacts.set(contact.id, contact));
    totalPages = result.totalPages;
    page++;
  } while (page <= totalPages);

  return [...contacts.values()];
}

export async function createContactInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  input: ContactMutationInput,
  correlationId: string,
): Promise<Contact> {
  const name = typeof input.name === "string" ? D.normalizeName(input.name) : "";
  if (!name || name.length > 180) {
    throw new ContactServiceError(
      400,
      "Informe o nome ou razão social (até 180 caracteres).",
    );
  }
  if (!D.nameValid(name)) {
    throw new ContactServiceError(
      400,
      "Informe um nome ou razão social válido (mínimo 2 caracteres com letras).",
    );
  }

  const type = input.type === "PJ" ? "PJ" : input.type === "PF" || !input.type ? "PF" : null;
  if (!type) {
    throw new ContactServiceError(400, "Tipo de pessoa inválido (use PF ou PJ).");
  }

  const email = normalizeEmail(input.email);
  const phone = normalizePhone(input.phone);
  const document = normalizeDigits(input.document);

  if (!email && !phone) {
    throw new ContactServiceError(
      400,
      "Informe pelo menos um e-mail ou telefone.",
    );
  }
  if (email && (email.length > 254 || !D.emailValid(email))) {
    throw new ContactServiceError(400, "Informe um e-mail válido.");
  }
  if (phone && !D.phoneValid(phone)) {
    throw new ContactServiceError(
      400,
      "Informe um telefone válido com DDD (10 ou 11 dígitos).",
    );
  }
  if (document && !D.documentValid(document, type)) {
    throw new ContactServiceError(
      400,
      type === "PF"
        ? "CPF inválido. Confira os 11 dígitos."
        : "CNPJ inválido. Confira os 14 dígitos.",
    );
  }

  const origem = await resolveOrigin(tx, input.origin);
  const requestedFunnel =
    input.funnel === undefined || input.funnel === ""
      ? origem.classificacaoFixa === "inbound"
        ? "inbound"
        : "inbound"
      : normalizeFunnel(input.funnel);

  if (!requestedFunnel) {
    throw new ContactServiceError(
      400,
      "Classificação inválida (use Inbound ou Outbound).",
    );
  }
  if (origem.classificacaoFixa === "inbound" && requestedFunnel !== "inbound") {
    throw new ContactServiceError(
      400,
      `Contatos de origem ${origem.nome} devem ser Inbound.`,
    );
  }
  const classificacao =
    origem.classificacaoFixa === "inbound" ? "inbound" : requestedFunnel;

  const etapa = await resolveStageByZeroBasedIndex(tx, input.stage);
  const responsavelId = await resolveOwnerId(tx, actor, input.owner, actor.id);

  // Pre-check uniqueness across active AND soft-deleted records so we return 409
  // cleanly without aborting an outer idempotency transaction in PostgreSQL.
  const duplicateConditions: Prisma.ContatoWhereInput[] = [];
  if (email) duplicateConditions.push({ email });
  if (document) duplicateConditions.push({ documento: document });
  if (duplicateConditions.length > 0) {
    const duplicate = await tx.contato.findFirst({
      where: { OR: duplicateConditions },
      select: { id: true },
    });
    if (duplicate) {
      throw new ContactServiceError(
        409,
        "Já existe um contato com este e-mail ou CPF/CNPJ.",
        "DUPLICATE_CONTACT",
      );
    }
  }

  let dataCadastro = new Date();
  if (input.dataCadastro) {
    const parsed = new Date(String(input.dataCadastro));
    if (Number.isNaN(parsed.getTime())) {
      throw new ContactServiceError(400, "Data de cadastro inválida.");
    }
    dataCadastro = parsed;
  }

  // Trigger contatos_inicializar_preferencia automatically inserts initial 'permitido' preference.
  const created = await tx.contato.create({
    data: {
      nome: name,
      tipoPessoa: type,
      email,
      telefone: phone,
      documento: document,
      origemId: origem.id,
      classificacao,
      etapaCaptacaoId: etapa.id,
      responsavelId,
      dataCadastro,
      criadoPorId: actor.id,
    },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });

  const mapped = mapDatabaseRowToContact(created);
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId: created.id,
      action: "Contato cadastrado",
      entityType: "Contato",
      entityId: created.id,
      correlationId,
      after: buildContactAuditSnapshot(mapped),
    },
    tx,
  );

  // Triagem operacional exclusiva do cadastro, na mesma transação.
  await executePostRegistrationTriage(tx, {
    contactId: created.id,
    actor,
    correlationId,
  });

  const finalContact = await tx.contato.findUniqueOrThrow({
    where: { id: created.id },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });

  return mapDatabaseRowToContact(finalContact);
}

export async function updateContactInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  id: string,
  input: ContactMutationInput,
  correlationId: string,
): Promise<Contact> {
  if (!isValidUuid(id)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const existing = await tx.contato.findFirst({
    where: { id, excluidoEm: null },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });
  if (!existing) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const expectedVersion =
    input.version === undefined || input.version === null
      ? existing.versao
      : Number(input.version);
  if (!Number.isInteger(expectedVersion) || expectedVersion <= 0) {
    throw new ContactServiceError(400, "Versão do registro inválida.");
  }
  if (expectedVersion !== existing.versao) {
    throw new ContactServiceError(
      409,
      "Este contato foi alterado por outro operador. Recarregue a ficha e tente novamente.",
      "VERSION_CONFLICT",
    );
  }

  const name =
    input.name !== undefined ? D.normalizeName(input.name) : existing.nome;
  if (!name || name.length > 180) {
    throw new ContactServiceError(
      400,
      "Informe o nome ou razão social (até 180 caracteres).",
    );
  }
  if (!D.nameValid(name)) {
    throw new ContactServiceError(
      400,
      "Informe um nome ou razão social válido (mínimo 2 caracteres com letras).",
    );
  }

  const type =
    input.type !== undefined
      ? input.type === "PJ"
        ? "PJ"
        : input.type === "PF"
          ? "PF"
          : null
      : (existing.tipoPessoa as "PF" | "PJ");
  if (!type) {
    throw new ContactServiceError(400, "Tipo de pessoa inválido (use PF ou PJ).");
  }

  const email =
    input.email !== undefined ? normalizeEmail(input.email) : existing.email;
  const phone =
    input.phone !== undefined ? normalizePhone(input.phone) : existing.telefone;
  const document =
    input.document !== undefined
      ? normalizeDigits(input.document)
      : existing.documento;

  if (!email && !phone) {
    throw new ContactServiceError(
      400,
      "Informe pelo menos um e-mail ou telefone.",
    );
  }
  if (email && (email.length > 254 || !D.emailValid(email))) {
    throw new ContactServiceError(400, "Informe um e-mail válido.");
  }
  if (phone && !D.phoneValid(phone)) {
    throw new ContactServiceError(
      400,
      "Informe um telefone válido com DDD (10 ou 11 dígitos).",
    );
  }
  if (document && !D.documentValid(document, type)) {
    throw new ContactServiceError(
      400,
      type === "PF"
        ? "CPF inválido. Confira os 11 dígitos."
        : "CNPJ inválido. Confira os 14 dígitos.",
    );
  }

  const origem =
    input.origin !== undefined
      ? await resolveOrigin(tx, input.origin)
      : existing.origem;

  const requestedFunnel =
    input.funnel !== undefined
      ? normalizeFunnel(input.funnel)
      : (existing.classificacao as "inbound" | "outbound");

  if (!requestedFunnel) {
    throw new ContactServiceError(
      400,
      "Classificação inválida (use Inbound ou Outbound).",
    );
  }
  if (origem.classificacaoFixa === "inbound" && requestedFunnel !== "inbound") {
    throw new ContactServiceError(
      400,
      `Contatos de origem ${origem.nome} devem ser Inbound.`,
    );
  }
  const classificacao =
    origem.classificacaoFixa === "inbound" ? "inbound" : requestedFunnel;

  const responsavelId =
    input.owner !== undefined
      ? await resolveOwnerId(tx, actor, input.owner, existing.responsavelId)
      : existing.responsavelId;

  // Check duplicates against all other rows (including soft-deleted).
  const duplicateConditions: Prisma.ContatoWhereInput[] = [];
  if (email) duplicateConditions.push({ email });
  if (document) duplicateConditions.push({ documento: document });
  if (duplicateConditions.length > 0) {
    const duplicate = await tx.contato.findFirst({
      where: {
        id: { not: id },
        OR: duplicateConditions,
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new ContactServiceError(
        409,
        "Já existe um contato com este e-mail ou CPF/CNPJ.",
        "DUPLICATE_CONTACT",
      );
    }
  }

  const beforeMapped = mapDatabaseRowToContact(existing);

  // Optimistic locking update; NEVER alters etapaCaptacaoId (regra PB-008 / #15).
  const result = await tx.contato.updateMany({
    where: { id, excluidoEm: null, versao: expectedVersion },
    data: {
      nome: name,
      tipoPessoa: type,
      email,
      telefone: phone,
      documento: document,
      origemId: origem.id,
      classificacao,
      responsavelId,
      versao: { increment: 1 },
    },
  });

  if (result.count === 0) {
    throw new ContactServiceError(
      409,
      "Este contato foi alterado por outro operador. Recarregue a ficha e tente novamente.",
      "VERSION_CONFLICT",
    );
  }

  const now = new Date();
  const updated = await tx.contato.findUniqueOrThrow({
    where: { id },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      planosAdesao: {
        orderBy: { criadoEm: "desc" },
        include: {
          comprovanteArquivo: true,
          suspensoes: {
            where: {
              inicioEm: { lte: now },
              OR: [{ fimEm: null }, { fimEm: { gt: now } }],
            },
            select: { id: true },
          },
        },
      },
      recebimentos: {
        where: { valorRecebido: { gt: 0 } },
        select: { valorRecebido: true },
      },
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });

  const afterMapped = mapDatabaseRowToContact(updated);

  if (
    beforeMapped.origin !== afterMapped.origin ||
    beforeMapped.funnel !== afterMapped.funnel
  ) {
    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: actor.id,
        contactId: id,
        action: "Origem e direção alteradas",
        entityType: "Contato",
        entityId: id,
        correlationId,
        before: { origin: beforeMapped.origin, funnel: beforeMapped.funnel },
        after: { origin: afterMapped.origin, funnel: afterMapped.funnel },
        reason: `${beforeMapped.origin} / ${beforeMapped.funnel} → ${afterMapped.origin} / ${afterMapped.funnel}`,
      },
      tx,
    );
  }

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId: id,
      action: "Cadastro atualizado",
      entityType: "Contato",
      entityId: id,
      correlationId,
      before: buildContactAuditSnapshot(beforeMapped),
      after: buildContactAuditSnapshot(afterMapped),
    },
    tx,
  );

  return afterMapped;
}

export async function getContact360FromDatabase(
  prisma: any,
  id: string,
): Promise<(Contact & { interactions: any[]; responses: any[] }) | null> {
  if (!isValidUuid(id)) return null;

  const now = new Date();
  const row = await prisma.contato.findFirst({
    where: { id, excluidoEm: null },
    include: {
      origem: true,
      etapaCaptacao: true,
      episodiosPerda: activeLossEpisode,
      responsavel: { select: { id: true, nome: true, email: true } },
      planosAdesao: {
        orderBy: { criadoEm: "desc" },
        include: {
          comprovanteArquivo: true,
          suspensoes: {
            where: {
              inicioEm: { lte: now },
              OR: [{ fimEm: null }, { fimEm: { gt: now } }],
            },
            select: { id: true },
          },
        },
      },
      recebimentos: {
        where: { valorRecebido: { gt: 0 } },
        include: {
          planoAdesao: { select: { modalidade: true } },
          competencia: { select: { competencia: true } },
          registradoPor: { select: { id: true, nome: true } },
          recibo: { select: { codigo: true } },
        },
        orderBy: [{ dataPagamento: "desc" }, { criadoEm: "desc" }],
      },
      interacoes: {
        include: { autor: { select: { id: true, nome: true } } },
        orderBy: [{ ocorridoEm: "desc" }, { criadoEm: "desc" }],
      },
      respostasContato: {
        include: { autor: { select: { id: true, nome: true } } },
        orderBy: { criadoEm: "desc" },
      },
      preferenciasComunicacao: {
        where: {
          canal: "email",
          vigenteDesde: { lte: now },
          OR: [{ vigenteAte: null }, { vigenteAte: { gt: now } }],
        },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });

  if (!row) return null;

  const auditEvents = await prisma.eventoAuditoria.findMany({
    where: { contatoId: id },
    orderBy: { criadoEm: "desc" },
    take: 100,
  });

  const actorIds = Array.from(
    new Set(
      auditEvents
        .map((e: any) => e.atorId)
        .filter((actorId: unknown): actorId is string => isValidUuid(actorId)),
    ),
  );
  const actors = actorIds.length
    ? await prisma.usuario.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, nome: true },
      })
    : [];
  const actorNameById = new Map<string, string>(
    actors.map((a: { id: string; nome: string }) => [a.id, a.nome]),
  );

  const history: HistoryEvent[] = [];

  for (const interacao of row.interacoes || []) {
    const label = INTERACTION_LABELS[interacao.canal] || interacao.canal;
    history.push({
      id: interacao.id,
      at:
        interacao.criadoEm instanceof Date
          ? interacao.criadoEm.toISOString()
          : String(interacao.criadoEm),
      actor: interacao.autorId,
      actorName: interacao.autor?.nome || "—",
      action: `Contato por ${label}`,
      contactId: id,
      details: `${interacao.resumo}\nData do contato: ${formatDateTimeBR(interacao.ocorridoEm)}`,
    });
  }

  for (const resposta of row.respostasContato || []) {
    const isOptOut = resposta.classificacao === "descadastro";
    const label =
      RESPONSE_LABELS[resposta.classificacao] || resposta.classificacao;
    history.push({
      id: resposta.id,
      at:
        resposta.criadoEm instanceof Date
          ? resposta.criadoEm.toISOString()
          : String(resposta.criadoEm),
      actor: resposta.autorId,
      actorName: resposta.autor?.nome || "—",
      action: isOptOut
        ? "Descadastro / Opt-out registrado"
        : `Resposta de e-mail: ${label}`,
      contactId: id,
      details: resposta.conteudo,
    });
  }

  for (const ev of auditEvents) {
    if (
      ev.entidadeTipo === "interacoes" ||
      ev.entidadeTipo === "respostas_contato" ||
      ev.acao === "comunicacao.descadastro"
    ) {
      continue;
    }
    history.push({
      id: ev.id,
      at:
        ev.criadoEm instanceof Date
          ? ev.criadoEm.toISOString()
          : String(ev.criadoEm),
      actor: ev.atorId || "system",
      actorName:
        ev.atorTipo === "sistema"
          ? "Sistema"
          : (ev.atorId && actorNameById.get(ev.atorId)) || "—",
      action: ev.acao,
      contactId: id,
      details: describeAuditEvent(ev),
    });
  }

  history.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const contact = mapDatabaseRowToContact(row, history);
  const payments = (row.recebimentos || []).map(mapDatabaseRecebimentoToPayment);

  return {
    ...contact,
    payments,
    interactions: (row.interacoes || []).map((i: any) => ({
      id: i.id,
      canal: i.canal,
      ocorridoEm:
        i.ocorridoEm instanceof Date
          ? i.ocorridoEm.toISOString()
          : String(i.ocorridoEm),
      criadoEm:
        i.criadoEm instanceof Date
          ? i.criadoEm.toISOString()
          : String(i.criadoEm),
      resumo: i.resumo,
      autorId: i.autorId,
      autorNome: i.autor?.nome || "—",
    })),
    responses: (row.respostasContato || []).map((r: any) => ({
      id: r.id,
      classificacao: r.classificacao,
      conteudo: r.conteudo,
      criadoEm:
        r.criadoEm instanceof Date
          ? r.criadoEm.toISOString()
          : String(r.criadoEm),
      autorId: r.autorId,
      autorNome: r.autor?.nome || "—",
    })),
  };
}

/**
 * Verificação de vínculo/histórico financeiro no PostgreSQL.
 * Ponto de extensão preparado para as tabelas de planos/pagamentos (PB-060 / PB-061).
 */
export async function hasFinancialHistoryInDatabase(
  _tx: Prisma.TransactionClient,
  _contactId: string,
): Promise<boolean> {
  return false;
}

export async function softDeleteContactInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  id: string,
  correlationId: string,
  financialCheck: (
    transaction: Prisma.TransactionClient,
    contactId: string,
  ) => Promise<boolean> = hasFinancialHistoryInDatabase,
): Promise<Contact> {
  if (actor.profile !== "administrador") {
    throw new ContactServiceError(
      403,
      "Esta ação exige perfil de Administrador.",
    );
  }

  if (!isValidUuid(id)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const existing = await tx.contato.findFirst({
    where: { id, excluidoEm: null },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      preferenciasComunicacao: {
        where: { canal: "email", vigenteAte: null },
        include: { autor: { select: { id: true, nome: true } } },
      },
    },
  });

  if (!existing) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const hasFinancialHistory = await financialCheck(tx, id);
  if (hasFinancialHistory) {
    throw new ContactServiceError(
      409,
      "Este doador possui histórico financeiro e seu cadastro não pode ser excluído. Para encerrar a recorrência, altere o status para Cancelado.",
      "FINANCIAL_HISTORY_BLOCK",
    );
  }

  const snapshot = mapDatabaseRowToContact(existing);
  const now = new Date();

  await tx.contato.update({
    where: { id },
    data: {
      excluidoEm: now,
      versao: { increment: 1 },
    },
  });

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId: id,
      action: "Contato excluído",
      entityType: "Contato",
      entityId: id,
      correlationId,
      before: buildContactAuditSnapshot(snapshot),
    },
    tx,
  );

  return snapshot;
}

export async function createInteractionInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  contactId: string,
  input: InteractionInput,
  correlationId: string,
) {
  if (!isValidUuid(contactId)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const contact = await tx.contato.findFirst({
    where: { id: contactId, excluidoEm: null },
    select: { id: true },
  });
  if (!contact) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const canal = normalizeInteractionChannelInput(input.canal ?? input.channel);
  if (!canal) {
    throw new ContactServiceError(400, "Selecione o canal do contato.");
  }

  const rawDate = input.ocorridoEm ?? input.date;
  if (!rawDate) {
    throw new ContactServiceError(400, "Informe a data e hora da interação.");
  }
  const ocorridoEm = new Date(String(rawDate));
  if (Number.isNaN(ocorridoEm.getTime())) {
    throw new ContactServiceError(400, "Data/hora inválida.");
  }
  if (ocorridoEm.getTime() > Date.now()) {
    throw new ContactServiceError(400, "A data do contato não pode ser futura.");
  }

  const rawResumo = input.resumo ?? input.summary ?? "";
  const resumo = String(rawResumo).trim();
  if (!resumo) {
    throw new ContactServiceError(400, "Informe o resumo da conversa.");
  }
  if (resumo.length > 3000) {
    throw new ContactServiceError(
      400,
      "O resumo não pode ultrapassar 3000 caracteres.",
    );
  }

  const interacao = await tx.interacao.create({
    data: {
      contatoId: contactId,
      canal,
      ocorridoEm,
      resumo,
      autorId: actor.id,
    },
    include: {
      autor: { select: { id: true, nome: true } },
    },
  });

  const label = INTERACTION_LABELS[canal] || canal;
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId,
      action: `Contato por ${label}`,
      entityType: "interacoes",
      entityId: interacao.id,
      correlationId,
      after: {
        canal,
        ocorridoEm: ocorridoEm.toISOString(),
        resumo,
      },
    },
    tx,
  );

  return {
    id: interacao.id,
    contatoId: interacao.contatoId,
    canal: interacao.canal,
    ocorridoEm: interacao.ocorridoEm.toISOString(),
    criadoEm: interacao.criadoEm.toISOString(),
    resumo: interacao.resumo,
    autorId: interacao.autorId,
    autorNome: interacao.autor?.nome || actor.name,
  };
}

export async function createResponseInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  contactId: string,
  input: ResponseInput,
  correlationId: string,
) {
  if (!isValidUuid(contactId)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const contact = await tx.contato.findFirst({
    where: { id: contactId, excluidoEm: null },
    select: { id: true },
  });
  if (!contact) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const classificacao = normalizeResponseClassificationInput(
    input.classificacao ?? input.classification,
  );
  if (!classificacao) {
    throw new ContactServiceError(
      400,
      "Classificação inválida (use positiva, negativa ou descadastro).",
    );
  }

  const rawContent =
    input.conteudo ?? input.message ?? input.motivo ?? input.reason ?? input.observacao ?? "";
  let conteudo = String(rawContent).trim();

  if (!conteudo) {
    if (classificacao === "descadastro") {
      conteudo = DEFAULT_OPTOUT_CONTENT;
    } else {
      throw new ContactServiceError(400, "Informe o conteúdo da resposta.");
    }
  }
  if (conteudo.length > 3000) {
    throw new ContactServiceError(
      400,
      "O conteúdo da resposta não pode ultrapassar 3000 caracteres.",
    );
  }

  let envioDestinatarioId: string | null = null;
  if (input.envioDestinatarioId) {
    if (!isValidUuid(input.envioDestinatarioId)) {
      throw new ContactServiceError(
        400,
        "Identificador de envio de destinatário inválido.",
      );
    }
    envioDestinatarioId = input.envioDestinatarioId;
  }

  // When classificacao === 'descadastro', PostgreSQL trigger
  // respostas_registrar_descadastro atomically closes the active preference,
  // inserts 'descadastrado' in preferencias_comunicacao, and logs
  // 'comunicacao.descadastro' in eventos_auditoria. Do NOT duplicate those effects.
  const resposta = await tx.respostaContato.create({
    data: {
      contatoId: contactId,
      classificacao,
      conteudo,
      envioDestinatarioId,
      autorId: actor.id,
    },
    include: {
      autor: { select: { id: true, nome: true } },
    },
  });

  if (classificacao === "descadastro") {
    // PB-036: publica evento de descadastro na Outbox e cancela na mesma
    // transação quaisquer execuções de automação ainda agendadas (PB-011).
    const optOutEvent = await tx.eventoDominio.create({
      data: {
        tipo: OPT_OUT_EVENT_TYPE,
        agregadoTipo: "Contato",
        agregadoId: contactId,
        contatoId: contactId,
        atorTipo: "usuario",
        atorId: actor.id,
        payload: {
          contatoId: contactId,
          respostaId: resposta.id,
          canal: "email",
        },
        chaveDeduplicacao: `${OPT_OUT_EVENT_TYPE}:${resposta.id}`,
        correlacaoId: correlationId,
      },
    });
    await cancelPendingAutomationExecutionsForContact(tx, {
      contactId,
      reason: OPT_OUT_CANCEL_REASON,
      cancelledByEventId: optOutEvent.id,
    });
  } else {
    const label = RESPONSE_LABELS[classificacao] || classificacao;
    await recordAuditEvent(
      {
        actorType: "usuario",
        actorId: actor.id,
        contactId,
        action: `Resposta de e-mail: ${label}`,
        entityType: "respostas_contato",
        entityId: resposta.id,
        correlationId,
        after: {
          classificacao,
          conteudo,
        },
      },
      tx,
    );
  }

  const currentPreference = await tx.preferenciaComunicacao.findFirst({
    where: {
      contatoId: contactId,
      canal: "email",
      vigenteAte: null,
    },
    include: { autor: { select: { id: true, nome: true } } },
  });

  return {
    response: {
      id: resposta.id,
      contatoId: resposta.contatoId,
      classificacao: resposta.classificacao,
      conteudo: resposta.conteudo,
      criadoEm: resposta.criadoEm.toISOString(),
      autorId: resposta.autorId,
      autorNome: resposta.autor?.nome || actor.name,
    },
    optOut: currentPreference?.situacao === "descadastrado",
    preference: currentPreference
      ? {
          id: currentPreference.id,
          canal: currentPreference.canal,
          situacao: currentPreference.situacao,
          vigenteDesde: currentPreference.vigenteDesde.toISOString(),
          vigenteAte: currentPreference.vigenteAte?.toISOString() ?? null,
          motivo: currentPreference.motivo,
          respostaId: currentPreference.respostaId,
          autorId: currentPreference.autorId,
          autorNome: currentPreference.autor?.nome ?? null,
        }
      : null,
  };
}

/**
 * Checks whether a contact is eligible for deletion (legacy in-memory helper).
 */
export function canDeleteContact(
  state: CRMState,
  contactId: string,
): CanDeleteContactResult {
  const contact = state.contacts?.find((c) => c.id === contactId);
  if (!contact) {
    return { allowed: false, reason: "Contato não encontrado." };
  }

  const hasFinancialRecords = state.payments?.some(
    (payment) => payment.contactId === contactId,
  );

  if (hasFinancialRecords) {
    return {
      allowed: false,
      reason:
        "Este doador possui histórico financeiro e seu cadastro não pode ser excluído. Para encerrar a recorrência, altere o status para Cancelado.",
    };
  }

  return { allowed: true };
}

export function hasActiveOptOut(state: CRMState, contactId: string): boolean {
  try {
    if ((D as any).hasActiveOptOut) return (D as any).hasActiveOptOut(state, contactId);
    if ((D as any).getActiveOptOut) return !!(D as any).getActiveOptOut(state, contactId);
  } catch {}
  const list: any[] = (state as any).optOuts || (state as any).optouts || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i];
    if (o.contactId === contactId) {
      if (o.revokedAt || o.revogado_em) continue;
      if (o.active === false) continue;
      return true;
    }
  }
  const c = state.contacts?.find((c: any) => c.id === contactId);
  return !!(c as any)?.optOut;
}

export function registerOptOut(
  state: CRMState,
  user: User,
  contactId: string,
  data: any = {},
): any {
  try {
    if ((D as any).optOutContact) {
      const res = (D as any).optOutContact(state, user, contactId, data);
      return res?.optOut || res;
    }
    if ((D as any).registerOptOut) {
      return (D as any).registerOptOut(state, user, contactId, data);
    }
  } catch (e) {
    throw e;
  }
  const at = new Date().toISOString();
  const rec: any = {
    id: (globalThis as any).crypto?.randomUUID?.() || "opt-" + Date.now().toString(36),
    contactId,
    at,
    data_hora: at,
    origem: "manual",
    origin: "manual",
    registrado_por: user.id,
    registeredBy: user.id,
    registradoPor: user.id,
    actor: user.id,
    actorName: user.name,
    motivo: data.motivo || data.reason || "",
    observacao: data.observacao || "",
    revokedAt: null,
    revogado_em: null,
    active: true,
  };
  (state as any).optOuts = (state as any).optOuts || [];
  (state as any).optOuts.unshift(rec);
  const c = state.contacts?.find((c: any) => c.id === contactId);
  if (c) (c as any).optOut = true;
  const auditEntry: any = {
    id: (globalThis as any).crypto?.randomUUID?.() || "id-" + Date.now().toString(36) + Math.random().toString(36).slice(2),
    at,
    actor: user.id,
    actorName: user.name,
    action: "Descadastro / Opt-out registrado",
    contactId,
    details: data.motivo || data.reason || "Opt-out registrado",
  };
  state.audit = state.audit || [];
  state.audit.unshift(auditEntry);
  if ((state as any).mailings) {
    for (const m of (state as any).mailings) {
      if (Array.isArray(m.contacts)) m.contacts = m.contacts.filter((id: string) => id !== contactId);
    }
  }
  return rec;
}

/**
 * Deletes a contact and cleans up cascading references in lists and tasks (legacy in-memory helper).
 */
export function deleteContact(
  state: CRMState,
  user: User,
  contactId: string,
): Contact {
  if (!user || user.role !== "Administrador") {
    throw new Error("Esta ação exige perfil de Administrador.");
  }

  const contact = state.contacts?.find((c) => c.id === contactId);
  if (!contact) {
    throw new Error("Contato não encontrado.");
  }

  const check = canDeleteContact(state, contactId);
  if (!check.allowed) {
    throw new Error(check.reason);
  }

  const auditEntry = {
    id:
      globalThis.crypto?.randomUUID?.() ||
      "id-" + Date.now().toString(36) + Math.random().toString(36).slice(2),
    at: new Date().toISOString(),
    actor: user.id,
    actorName: user.name,
    action: "Contato excluído",
    contactId: null,
    details: contact.name,
  };
  state.audit.unshift(auditEntry);

  state.contacts = state.contacts.filter((c) => c.id !== contactId);

  for (const list of state.lists || []) {
    list.contacts = (list.contacts || []).filter((id) => id !== contactId);
  }

  state.tasks = (state.tasks || []).filter((task) => task.contactId !== contactId);

  return contact;
}

export interface CaptureStageMoveInput {
  stage?: unknown;
  version?: unknown;
  note?: unknown;
}

const MAX_STAGE_NOTE_LENGTH = 1500;

/**
 * Move o contato entre as 4 etapas oficiais do funil de captação (PB-012) com
 * controle de concorrência otimista: a gravação só ocorre se `versao` ainda for
 * a lida pelo operador. Outro operador que tenha movido ou editado o contato
 * antes provoca 409 `VERSION_CONFLICT`, sem sobrescrever a alteração alheia.
 */
export async function moveContactStageInDatabase(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  id: string,
  input: CaptureStageMoveInput,
  correlationId: string,
): Promise<Contact> {
  if (!isValidUuid(id)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }
  // Aceita apenas número ou texto numérico: booleanos e listas não podem ser
  // convertidos silenciosamente em etapa/versão (ex.: `true` viraria 1).
  const isNumericInput = (value: unknown) =>
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && /^\d+$/.test(value.trim()));
  if (!isNumericInput(input.stage)) {
    throw new ContactServiceError(400, "Selecione uma etapa de captação válida.");
  }
  const expectedVersion = Number(input.version);
  if (
    !isNumericInput(input.version) ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion <= 0
  ) {
    throw new ContactServiceError(400, "Versão do registro inválida.");
  }
  // PB-013: toda movimentação exige anotação (contatos_etapas.anotacoes).
  if (input.note !== undefined && input.note !== null && typeof input.note !== "string") {
    throw new ContactServiceError(400, "Anotação inválida.", "INVALID_NOTE");
  }
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (!note) {
    throw new ContactServiceError(
      400,
      "Descreva o que motivou a mudança de etapa.",
      "NOTE_REQUIRED",
    );
  }
  if (note.length > MAX_STAGE_NOTE_LENGTH) {
    throw new ContactServiceError(
      400,
      "A anotação deve ter no máximo 1500 caracteres.",
      "NOTE_TOO_LONG",
    );
  }
  const etapa = await resolveStageByZeroBasedIndex(tx, input.stage);

  const existing = await tx.contato.findFirst({
    where: { id, excluidoEm: null },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
      planosAdesao: { select: { id: true }, take: 1 },
      episodiosPerda: { where: { encerradoEm: null }, select: { id: true } },
    },
  });
  if (!existing) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }
  if (existing.versao !== expectedVersion) {
    throw new ContactServiceError(
      409,
      "Este contato foi movido ou alterado por outro operador. O quadro foi atualizado; confira a etapa atual antes de tentar novamente.",
      "VERSION_CONFLICT",
    );
  }
  if (existing.planosAdesao.length > 0) {
    throw new ContactServiceError(
      409,
      "Doadores não são movidos no funil de captação.",
      "CONTACT_IS_DONOR",
    );
  }
  if (existing.episodiosPerda.length > 0) {
    throw new ContactServiceError(
      409,
      "Retome a cadência antes de mover a etapa.",
      "OUTSIDE_CADENCE",
    );
  }
  if (existing.etapaCaptacaoId === etapa.id) {
    throw new ContactServiceError(
      409,
      "O contato já está nesta etapa.",
      "SAME_STAGE",
    );
  }

  const result = await tx.contato.updateMany({
    where: { id, excluidoEm: null, versao: expectedVersion },
    data: { etapaCaptacaoId: etapa.id, versao: { increment: 1 } },
  });
  if (result.count === 0) {
    throw new ContactServiceError(
      409,
      "Este contato foi movido ou alterado por outro operador. O quadro foi atualizado; confira a etapa atual antes de tentar novamente.",
      "VERSION_CONFLICT",
    );
  }

  const updated = await tx.contato.findUniqueOrThrow({
    where: { id },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, nome: true, email: true } },
    },
  });

  // Histórico, auditoria e evento de domínio na MESMA transação da mudança: o
  // trigger da PB-068 enfileira a mensagem em caixa_saida no mesmo COMMIT.
  const movimentacao = await tx.contatoEtapa.create({
    data: {
      contatoId: id,
      etapaAnteriorId: existing.etapaCaptacaoId,
      etapaId: etapa.id,
      usuarioId: actor.id,
      anotacoes: note,
    },
  });

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId: id,
      action: "contato.etapa_alterada",
      entityType: "Contato",
      entityId: id,
      reason: note,
      correlationId,
      before: { etapa: existing.etapaCaptacao.codigo, versao: existing.versao },
      after: { etapa: etapa.codigo, versao: updated.versao },
    },
    tx,
  );

  // A chave usa a versão resultante: cada versão do contato só pode gerar um
  // evento de movimentação, mesmo com cliques concorrentes.
  await tx.eventoDominio.create({
    data: {
      tipo: "captacao.etapa_alterada",
      agregadoTipo: "Contato",
      agregadoId: id,
      contatoId: id,
      atorTipo: "usuario",
      atorId: actor.id,
      payload: {
        contatoId: id,
        movimentacaoId: movimentacao.id,
        etapaAnterior: existing.etapaCaptacao.codigo,
        etapaNova: etapa.codigo,
        versao: updated.versao,
      },
      chaveDeduplicacao: `captacao.etapa_alterada:${id}:${updated.versao}`,
      correlacaoId: correlationId,
    },
  });

  return mapDatabaseRowToContact(updated);
}
