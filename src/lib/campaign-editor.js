// Funções puras do editor de campanhas (Issue #80).
// Mantêm o controller livre de montagem de payload e facilitam testes.

export const CAMPAIGN_PREVIEW_PAGE_SIZE = 100;
export const CAMPAIGN_PREVIEW_MAX_PAGES = 50;

function text(value) {
  return String(value ?? "");
}

export function buildLifecycleSaveRequest(options) {
  const { campaignId, versionId, listId, subject, body, schedule } = options || {};
  const request = {
    action: "save",
    listId: String(listId ?? ""),
    subject: text(subject),
    body: text(body),
    schedule: schedule ?? null,
  };
  if (campaignId) request.campaignId = String(campaignId);
  if (versionId) request.versionId = String(versionId);
  return request;
}

export function buildLifecycleTransitionRequest(action, ids) {
  return {
    action,
    campaignId: String(ids?.campaignId ?? ""),
    versionId: String(ids?.versionId ?? ""),
  };
}

export function buildCampaignPreviewRequest(options) {
  const { subject, body, page = 1, pageSize = CAMPAIGN_PREVIEW_PAGE_SIZE } =
    options || {};
  return {
    subject: text(subject),
    body: text(body),
    page,
    pageSize,
  };
}

export function groupCampaignRecipients(recipients) {
  const eligible = [];
  const blocked = [];
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    if (recipient?.status === "elegivel") eligible.push(recipient);
    else blocked.push(recipient);
  }
  return { eligible, blocked };
}

export function mergeCampaignPreviewPages(pages) {
  const valid = (Array.isArray(pages) ? pages : []).filter(
    (page) => page && typeof page === "object",
  );
  if (!valid.length) return null;

  const last = valid[valid.length - 1];
  const byContact = new Map();
  for (const page of valid) {
    for (const recipient of Array.isArray(page.recipients) ? page.recipients : []) {
      if (!recipient?.contactId) continue;
      byContact.set(recipient.contactId, recipient);
    }
  }

  return {
    previewToken: last.previewToken,
    listId: last.listId,
    subject: last.subject,
    total: Number(last.total) || 0,
    eligibleCount: Number(last.eligibleCount) || 0,
    blockedCount: Number(last.blockedCount) || 0,
    totalPages: Number(last.totalPages) || 1,
    expiresAt: last.expiresAt,
    recipients: [...byContact.values()],
  };
}

export function defaultCampaignSchedule(now = new Date()) {
  // Agenda única 30 minutos à frente (janela mínima de ativação do lifecycle).
  const atMs = now.getTime() + 31 * 60 * 1000;
  return { frequency: "once", atMs };
}

export function campaignScheduleLabel(schedule) {
  if (!schedule || typeof schedule !== "object") return "Agendamento não definido";
  if (schedule.frequency === "once" && Number.isFinite(schedule.atMs)) {
    return `Envio único em ${new Date(schedule.atMs).toLocaleString("pt-BR")}`;
  }
  return "Agendamento configurado";
}

export function isCampaignRequestCurrent(requestId, currentRequestId) {
  return requestId === currentRequestId;
}
