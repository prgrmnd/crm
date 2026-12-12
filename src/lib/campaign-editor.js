// Funções puras do editor de campanhas. Mantêm o controller livre das regras
// de montagem do payload e permitem testar o contrato usado pela API.

const MAX_LIST_NAME = 180;
const MAX_LIST_CATEGORY = 100;
const MAX_LIST_DESCRIPTION = 2000;
const PREVIEW_PAGE_SIZE = 100;
const MAX_PREVIEW_PAGES = 50;

function text(value, maxLength) {
  return String(value ?? "")
    .trim()
    .slice(0, maxLength);
}

export function campaignListMetadata(list) {
  if (!list || typeof list !== "object") return null;
  const name = text(list.name, MAX_LIST_NAME);
  if (!name) return null;
  return {
    id: String(list.id ?? ""),
    name,
    category: text(list.category, MAX_LIST_CATEGORY) || "Sem categoria",
    description: text(list.description, MAX_LIST_DESCRIPTION),
    compatibility: true,
  };
}

function uniqueContactIds(contactIds) {
  if (!Array.isArray(contactIds)) return [];
  return [...new Set(contactIds.filter((id) => typeof id === "string" && id))];
}

export function buildCampaignPreviewRequest(options) {
  const { list, contactIds, subject, body, page = 1, pageSize = PREVIEW_PAGE_SIZE } =
    options || {};
  return {
    subject: String(subject ?? ""),
    body: String(body ?? ""),
    page,
    pageSize,
    list: campaignListMetadata(list),
    contactIds: uniqueContactIds(contactIds),
  };
}

export function buildCampaignConfirmationRequest(options) {
  const { subject, body, previewToken } = options || {};
  return {
    subject: String(subject ?? ""),
    body: String(body ?? ""),
    previewToken: String(previewToken ?? ""),
    listId: String(options?.listId ?? ""),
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
    for (const recipient of Array.isArray(page.recipients)
      ? page.recipients
      : []) {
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

export function campaignPreviewPageSize() {
  return PREVIEW_PAGE_SIZE;
}

export function campaignPreviewMaxPages() {
  return MAX_PREVIEW_PAGES;
}
