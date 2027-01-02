import { createRuleEditor } from "./post-registration-editor.js";
import { createRulesPanel } from "./post-registration-panel.js";
import D from "./domain.cjs";
import { lossCivilDate, nextLossCivilDate } from "./loss-dates.mjs";
import {
  CAMPAIGN_PREVIEW_MAX_PAGES,
  CAMPAIGN_PREVIEW_PAGE_SIZE,
  buildCampaignPreviewRequest,
  buildLifecycleSaveRequest,
  buildLifecycleTransitionRequest,
  defaultCampaignSchedule,
  groupCampaignRecipients,
  isCampaignRequestCurrent,
  mergeCampaignPreviewPages,
} from "./campaign-editor.js";

export function createCRMController(model) {
  const { view, runtime } = model;
  const KEY = "luz-crm-v1",
    SESSION_TOUCH_INTERVAL = 60 * 1000;
  const $ = (s, r = view) => r.find(s),
    $$ = (s, r = view) => r.findAll(s);
  const THEME_KEY = "luz-crm-theme";
  function applyTheme(theme) {
    view.documentElement.dataset.theme = theme;
    $('meta[name="theme-color"]').content =
      theme === "dark" ? "#151c18" : "#5B8C3E";
    $$("[data-action=theme]").forEach((b) => {
      const dark = theme === "dark";
      b.setAttribute("aria-pressed", String(dark));
      b.setAttribute(
        "aria-label",
        dark ? "Ativar tema claro" : "Ativar tema escuro",
      );
      b.title = dark ? "Ativar tema claro" : "Ativar tema escuro";
      b.markup = icon(dark ? "sun" : "moon");
    });
  }
  function toggleTheme() {
    const theme =
      view.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      toast(
        "O tema foi alterado, mas não foi possível salvar a preferência.",
        "error",
      );
    }
  }
  function themeButton() {
    const dark = view.documentElement.dataset.theme === "dark",
      label = dark ? "Ativar tema claro" : "Ativar tema escuro";
    return `<button type="button" class="icon-button theme-toggle" data-action="theme" aria-label="${label}" title="${label}" aria-pressed="${dark}">${icon(dark ? "sun" : "moon")}</button>`;
  }
  const esc = (x) =>
    String(x ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const money = (n) =>
    Number(n || 0).toLocaleString("pt-BR", {
      style: "currency",
      currency: "BRL",
    });
  const date = (x) =>
    x
      ? new Date(x.length === 10 ? x + "T12:00:00" : x).toLocaleDateString(
          "pt-BR",
        )
      : "—";
  const time = (x) =>
    new Date(x).toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  const monthLabel = (m) =>
    new Date(m + "-01T12:00:00").toLocaleDateString("pt-BR", {
      month: "short",
      year: "numeric",
    });
  const initials = (n) =>
    n
      .split(" ")
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0])
      .join("")
      .toUpperCase();
  const paths = {
    home: "M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z",
    users:
      "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
    heart:
      "M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z",
    funnel: "M3 4h18l-7 8v7l-4 2v-9Z",
    list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
    wallet:
      "M3 5h16v4H4a2 2 0 0 1 0-4Zm0 2v12a2 2 0 0 0 2 2h16V9h-5v6h5 M17 12h.01",
    chart: "M3 3v18h18M7 16v-4M12 16V7M17 16v-7",
    shield: "M12 3 3 7v6c0 5 9 9 9 9s9-4 9-9V7Zm-5 9 3 3 7-7",
    plus: "M12 5v14M5 12h14",
    search: "M21 21l-6-6M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
    arrow: "M5 12h14m-5-5 5 5-5 5",
    close: "m6 6 12 12M6 18 18 6",
    logout: "M9 21H4V3h5M9 12h12m-4-4 4 4-4 4",
    mail: "M3 5h18v14H3Zm0 0 9 7 9-7",
    check: "m5 12 4 4L19 6",
    clock: "M12 8v4l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
    download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    upload: "M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5",
    leaf: "M20 3C9 2 2 8 5 15s14 7 15-12ZM4 21 15 10",
    menu: "M3 6h18M3 12h18M3 18h18",
    edit: "m16 3 5 5-12 12-6 1 1-6ZM14 5l5 5",
    file: "M14 2H4v20h16V8Zm0 0v6h6M8 13h8M8 17h6",
    bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4",
  };
  paths.moon = "M20.9 13a9 9 0 0 1-9.9-9.9A9 9 0 1 0 20.9 13Z";
  paths.sun =
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5";
  const icon = (n) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[n] || paths.file}"/></svg>`;
  const brand = () =>
    `<div class="brand"><img class="brand-logo" src="favicon.png" alt="Logo da Luz da Esperança" width="48" height="48"><div class="brand-name">Luz da Esperança<small>Relacionar para transformar</small></div></div>`;
  const art = () =>
    '<div class="welcome-art" aria-hidden="true"><div class="sun"></div><div class="hill two"></div><div class="hill"></div><div class="plant"></div></div>';
  const button = (label, action, id = "", style = "secondary", ic = "") =>
    `<button type="button" class="btn ${style}" data-action="${action}" data-id="${esc(id)}">${ic ? icon(ic) : ""}${label}</button>`;
  const badge = (label, tone = "") =>
    `<span class="badge ${tone}">${esc(label)}</span>`;
  const donorBadge = (c) =>
    c.plan
      ? badge(
          c.plan.status,
          c.plan.status === "Inadimplente"
            ? "red"
            : c.plan.status === "Ativo"
              ? ""
              : "gray",
        )
      : badge("Potencial doador", "gold");
  const isEnrolled = (c) => {
    if (!c?.plan) return false;
    if (typeof c.socioInscrito === "boolean") {
      if (!c.socioInscrito) return false;
      return !state.payments.some((p) => p.contactId === c.id && p.amount > 0);
    }
    if (typeof c.receivedCount === "number") {
      if (c.receivedCount > 0) return false;
      return !state.payments.some((p) => p.contactId === c.id && p.amount > 0);
    }
    return D.enrolled(state, c);
  };
  const receivedAmount = (c) => {
    if (typeof c?.totalReceived === "number") return c.totalReceived;
    return total(state.payments.filter((p) => p.contactId === c.id));
  };
  const statusBadge = (c) =>
    donorBadge(c) +
    (isEnrolled(c) ? " " + badge("Sócio Inscrito", "gold") : "") +
    (D.outsideCadence(c) ? " " + badge("Fora da cadência", "red") : "");
  const avatar = (c) => `<span class="avatar">${esc(initials(c.name))}</span>`;
  const contactCell = (c) =>
    `<div class="contact-cell">${avatar(c)}<div><button class="contact-name" data-action="profile" data-id="${c.id}">${esc(c.name)}</button><small>${esc(c.email || D.formatPhone(c.phone))}</small>${isEnrolled(c) ? '<small class="enrolled-alert">Nenhuma doação financeira registrada</small>' : ""}</div></div>`;
  const empty = (msg) => `<div class="empty">${icon("leaf")}${esc(msg)}</div>`;
  const select = (name, options, value = "", placeholder = "Todos") =>
    `<select name="${name}" aria-label="${esc(name)}">${placeholder ? `<option value="">${placeholder}</option>` : ""}${options
      .map((o) => {
        const [v, t] = Array.isArray(o) ? o : [o, o];
        return `<option value="${esc(v)}" ${String(v) === String(value) ? "selected" : ""}>${esc(t)}</option>`;
      })
      .join("")}</select>`;
  const $f = (s) => $(s, $("#modal"));
  const field = (label, name, value = "", type = "text", extra = "") =>
    `<div class="field"><label for="f-${name}">${label}</label><input id="f-${name}" name="${name}" type="${type}" value="${esc(value)}" ${extra}><small class="field-error" id="err-${name}" role="alert"></small></div>`;
  const selectField = (
    label,
    name,
    options,
    value = "",
    placeholder = "",
    required = false,
  ) =>
    `<div class="field"><label for="f-${name}">${label}${required ? " *" : ""}</label>${select(name, options, value, placeholder).replace("<select ", `<select id="f-${name}" ${required ? "required " : ""}`)}<small class="field-error" id="err-${name}" role="alert"></small></div>`;
  function setFieldError(name, message = "", root = $("#modal")) {
    const input = $(`[name="${name}"]`, root);
    const errEl = $(`#err-${name}`, root);
    if (errEl) errEl.textContent = message || "";
    if (input) {
      if (message) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", `err-${name}`);
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    }
  }
  function clearFieldErrors(root = $("#modal")) {
    if (!root) return;
    for (const el of $$(".field-error", root)) el.textContent = "";
    for (const input of $$("[aria-invalid]", root)) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  }
  function formatWithCursor(el, formatter, tokenPattern = /\d/) {
    const raw = String(el.value ?? "");
    const caret = el.selectionStart;
    const countTokens = (text) => {
      let count = 0;
      for (let i = 0; i < text.length; i++) {
        if (tokenPattern.test(text[i])) count++;
      }
      return count;
    };
    const tokensBefore =
      typeof caret === "number" ? countTokens(raw.slice(0, caret)) : null;
    const formatted = formatter(raw);
    el.value = formatted;
    if (tokensBefore !== null) {
      let seen = 0;
      let pos = formatted.length;
      if (tokensBefore === 0) {
        pos = 0;
      } else {
        for (let i = 0; i < formatted.length; i++) {
          if (tokenPattern.test(formatted[i])) {
            seen++;
            if (seen === tokensBefore) {
              pos = i + 1;
              break;
            }
          }
        }
      }
      el.setSelectionRange(pos, pos);
    }
  }
  let emailTab = "messages";
  let selectedContacts = new Set(),
    funnelView = "board",
    funnelMobileStage = 0;
  let state,
    user,
    page = "dashboard",
    filters = {
      q: "",
      origin: "",
      owner: "",
      period: "",
      funnel: "",
      status: "",
      mode: "",
      stage: "",
    },
    tab = "all",
    financeTab = "payments",
    contactPage = 1,
    contactsLoading = false,
    contactsError = null,
    serverContacts = null,
    serverFunnel = null,
    serverLists = null,
    listsDemoMode = false,
    listsLoading = false,
    listsError = null,
    listStatusFilter = "ativa",
    currentListsReqId = 0,
    currentListDetailReqId = 0,
    currentListContactsReqId = 0,
    currentImportReportReqId = 0,
    currentCampaignReqId = 0,
    campaignAbort = null,
    activeImportReportState = { importId: "", listId: "", status: "", page: 1 },
    messageHistoryItems = null,
    messageHistoryTotals = {
      total: 0,
      pendente: 0,
      aceito: 0,
      entregue: 0,
      bloqueado: 0,
      falha: 0,
    },
    messageHistoryPagination = {
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
    },
    messageHistorySender = null,
    messageHistoryFilters = {
      origin: "",
      channel: "",
      status: "",
      dateFrom: "",
      dateTo: "",
    },
    messageHistoryDemoMode = false,
    messageHistoryLoading = false,
    serverAutomationRules = null,
    automationRulesDemoMode = false,
    automationRulesLoading = false,
    automationRulesError = null,
    automationRuleFilters = { event: "", status: "" },
    automationRuleOptionsCache = null,
    currentAutomationRulesReqId = 0,
    automationRuleViewSeq = 0,
    automationRuleModalSeq = 0,
    serverSchedules = null,
    schedulesDemoMode = false,
    schedulesLoading = false,
    schedulesError = null,
    scheduleFilters = { status: "", type: "" },
    currentSchedulesReqId = 0,
    currentScheduleContextId = 0,
    pendingScheduleActions = new Set(),
    messageHistoryError = null,
    currentMessageHistoryReqId = 0,
    currentMessageDetailReqId = 0,
    currentOccurrenceAuditReqId = 0,
    occurrenceAuditState = {
      occurrenceId: "",
      occurrence: null,
      items: [],
      totals: null,
      pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      filters: { status: "", q: "" },
      loading: false,
      error: null,
    },
    funnelLoading = false,
    funnelError = null,
    currentFunnelReqId = 0,
    serverLosses = [],
    lossesLoading = false,
    lossesError = null,
    currentLossesReqId = 0,
    pendingLosses = new Set(),
    serverTotal = null,
    serverTotalPages = 1,
    serverUsers = null,
    activeProfileContact = null,
    serverContactCache = new Map(),
    currentContactsReqId = 0,
    currentProfileReqId = 0,
    currentContactEmailReqId = 0,
    currentAdherenceReqId = 0,
    currentSuspensionReqId = 0,
    lastContactsRequestKey = "",
    lastActivity = Date.now(),
    lastSessionTouch = 0;
  let redefinicao = { token: null, status: "idle" };
  let loginNotice = null;

  const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function isUuid(value) {
    return typeof value === "string" && UUID_PATTERN.test(value);
  }
  function generateIdempotencyKey() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return (
      "00000000-0000-4000-8000-" +
      Date.now().toString(16).padStart(12, "0").slice(-12)
    );
  }
  function availableUsers() {
    return Array.isArray(serverUsers) && serverUsers.length > 0
      ? serverUsers
      : state?.users || [];
  }
  function resolveOwnerName(c) {
    if (!c) return "—";
    if (c.ownerName) return c.ownerName;
    return availableUsers().find((u) => u.id === c.owner)?.name || "—";
  }
  function findContactById(id) {
    if (!id) return null;
    if (activeProfileContact && activeProfileContact.id === id) {
      return activeProfileContact;
    }
    if (serverContactCache.has(id)) {
      return serverContactCache.get(id);
    }
    const fromServer = serverContacts?.find((c) => c.id === id);
    if (fromServer) return fromServer;
    return state?.contacts?.find((c) => c.id === id) || null;
  }
  async function fetchServerUsers() {
    if (!user || typeof fetch !== "function") return;
    try {
      const res = await fetch("/api/users?ativo=true", { cache: "no-store" });
      if (res.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.users)) {
          serverUsers = data.users;
          render();
        }
      }
    } catch {
      // Mantém usuários disponíveis em memória em caso de falha transitória.
    }
  }

  function isContactsListingPage() {
    return page === "contacts" || page === "donors";
  }
  function effectiveContactsTab() {
    return page === "donors" ? "donors" : tab;
  }
  function contactFilterQueryParams() {
    return {
      tab: effectiveContactsTab(),
      q: filters.q || "",
      origin: filters.origin || "",
      owner: filters.owner || "",
      period: filters.period || "",
      funnel: filters.funnel || "",
      status: filters.status || "",
      ...(filters.mode ? { mode: filters.mode } : {}),
      stage: filters.stage !== undefined ? String(filters.stage) : "",
    };
  }
  // PB-012: o funil de captação lê do PostgreSQL os potenciais doadores dentro
  // da cadência (sem plano e sem perda aberta), com os filtros combinados e a
  // versão de cada contato para o controle de concorrência otimista.
  async function fetchServerFunnel() {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentFunnelReqId;
    funnelLoading = true;
    funnelError = null;
    try {
      const params = new URLSearchParams({
        tab: "captacao",
        page: "1",
        pageSize: "1000",
      });
      for (const key of ["q", "origin", "owner", "period", "funnel", "stage"]) {
        if (filters[key] !== undefined && filters[key] !== "")
          params.set(key, String(filters[key]));
      }
      const res = await fetch(`/api/contacts?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentFunnelReqId) return;
      if (res.status === 401) {
        funnelLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      funnelLoading = false;
      if (!res.ok) {
        funnelError = data.error || "Não foi possível carregar o funil.";
      } else {
        const list = Array.isArray(data.contacts) ? data.contacts : [];
        // Sem banco configurado a API devolve a massa de demonstração (sem
        // versão); nesse caso o funil continua no estado local.
        serverFunnel = list.every((c) => Number.isInteger(c.version))
          ? list
          : null;
        for (const sc of serverFunnel || []) serverContactCache.set(sc.id, sc);
      }
    } catch (err) {
      if (reqId !== currentFunnelReqId) return;
      funnelLoading = false;
      funnelError = err.message || "Não foi possível carregar o funil.";
    }
    if (page === "funnel") render();
  }
  async function fetchServerLosses() {
    if (!user) return;
    const reqId = ++currentLossesReqId;
    lossesLoading = true;
    lossesError = null;
    render();
    try {
      const contacts = new Map();
      let totalPages = 1;
      for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
        const params = new URLSearchParams({
          tab: "perdas",
          page: String(pageNumber),
          pageSize: "1000",
        });
        const response = await fetch(`/api/contacts?${params}`, {
          cache: "no-store",
        });
        if (reqId !== currentLossesReqId) return;
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        if (!response.ok)
          throw Error("Não foi possível carregar o funil de perdas.");
        const data = await response.json();
        if (reqId !== currentLossesReqId) return;
        totalPages = data.totalPages;
        for (const contact of data.contacts) {
          if (contact.cadenceExit?.episodeId) contacts.set(contact.id, contact);
        }
      }
      serverLosses = [...contacts.values()];
      for (const contact of serverLosses)
        serverContactCache.set(contact.id, contact);
    } catch {
      if (reqId === currentLossesReqId)
        lossesError = "Não foi possível carregar o funil de perdas.";
    } finally {
      if (reqId === currentLossesReqId) {
        lossesLoading = false;
        if (page === "losses") render();
      }
    }
  }
  function isServerLossContact(contact) {
    return isUuid(contact.id) || serverContactCache.has(contact.id);
  }
  async function saveServerLoss(contact, action, fields, message) {
    if (pendingLosses.has(contact.id))
      throw Error("Aguarde a operação em andamento.");
    pendingLosses.add(contact.id);
    try {
      const response = await fetch(`/api/contacts/${contact.id}/perdas`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...fields,
          action,
          version: contact.version,
          episodeId: contact.cadenceExit?.episodeId,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      if (!response.ok)
        throw Error(
          data.error || "Não foi possível atualizar o episódio de perda.",
        );
      serverContactCache.delete(contact.id);
      if (activeProfileContact?.id === contact.id) activeProfileContact = null;
      closeModal();
      if (page === "losses") await fetchServerLosses();
      if (page === "funnel") await fetchServerFunnel();
      if (isContactsListingPage()) await fetchServerContacts(true);
      await profile(contact.id);
      toast(message);
    } finally {
      pendingLosses.delete(contact.id);
    }
  }

  async function moveOnServer(contact, stage, note, idempotencyKey) {
    const id = contact.id;
    const res = await fetch(`/api/contacts/${id}/etapa`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        // PB-013: a mesma chave só é reutilizada para o mesmo payload (duplo clique).
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ stage, version: contact.version, note }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return false;
    }
    if (!res.ok) {
      const error = Error(data.error || "Não foi possível mover a etapa.");
      error.status = res.status;
      error.code = data.code;
      throw error;
    }
    syncMovedContact(id, data.contact || { stage });
    return true;
  }
  // Propaga o contato movido para funil, cache, listagem e ficha aberta.
  function syncMovedContact(id, updated) {
    const targets = new Set(
      [
        serverFunnel?.find((c) => c.id === id),
        serverContacts?.find((c) => c.id === id),
        serverContactCache.get(id),
        activeProfileContact?.id === id ? activeProfileContact : null,
      ].filter(Boolean),
    );
    for (const target of targets) Object.assign(target, updated);
    if (!serverContactCache.has(id)) serverContactCache.set(id, { ...updated });
  }
  // Recarrega o que estiver aberto após um conflito de versão.
  async function refreshAfterStageConflict(id) {
    serverContactCache.delete(id);
    if (page === "funnel") await fetchServerFunnel();
    if (isContactsListingPage()) await fetchServerContacts(true);
    if (activeProfileContact?.id === id) {
      activeProfileContact = null;
      await profile(id);
    }
  }
  // PB-022: catálogo de listas persistido, com contadores calculados no banco.
  async function fetchServerLists() {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentListsReqId;
    listsLoading = true;
    listsError = null;
    try {
      const params = new URLSearchParams({ status: listStatusFilter });
      if (filters.q) params.set("q", filters.q);
      const res = await fetch(`/api/lists?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentListsReqId) return;
      if (res.status === 401) {
        listsLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      listsLoading = false;
      if (res.ok && Array.isArray(data.lists)) {
        serverLists = data.lists;
        listsDemoMode = false;
      } else if (
        res.status === 503 &&
        data.code === "DATABASE_NOT_CONFIGURED"
      ) {
        // Único caso de modo demonstração: servidor sem banco configurado.
        listsDemoMode = true;
        serverLists = null;
      } else {
        listsError = data.error || "Não foi possível carregar as listas.";
      }
    } catch (err) {
      if (reqId !== currentListsReqId) return;
      listsLoading = false;
      listsError = err.message || "Não foi possível carregar as listas.";
    }
    if (page === "lists") render();
  }
  async function saveServerList(id, payload) {
    const res = await fetch(id ? `/api/lists/${id}` : "/api/lists", {
      method: id ? "PATCH" : "POST",
      headers: {
        "content-type": "application/json",
        ...(id ? {} : { "Idempotency-Key": generateIdempotencyKey() }),
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return null;
    }
    if (!res.ok) throw Error(data.error || "Não foi possível salvar a lista.");
    await fetchServerLists();
    return data.list;
  }
  function serverListById(id) {
    return serverLists?.find((l) => l.id === id) || null;
  }
  // PB-034: catálogo de regras de automação por evento persistido no PostgreSQL.
  async function fetchServerAutomationRules() {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentAutomationRulesReqId;
    automationRulesLoading = true;
    automationRulesError = null;
    try {
      const params = new URLSearchParams();
      if (filters.q) params.set("q", filters.q);
      if (automationRuleFilters.event)
        params.set("event", automationRuleFilters.event);
      if (automationRuleFilters.status)
        params.set("status", automationRuleFilters.status);
      const res = await fetch(`/api/automation-rules?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentAutomationRulesReqId) return;
      if (res.status === 401) {
        automationRulesLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (reqId !== currentAutomationRulesReqId) return;
      automationRulesLoading = false;
      if (res.ok && Array.isArray(data.rules)) {
        serverAutomationRules = data.rules;
        automationRulesDemoMode = false;
      } else if (
        res.status === 503 &&
        data.code === "DATABASE_NOT_CONFIGURED"
      ) {
        // Sem banco configurado a aba mantém as automações locais de demonstração.
        automationRulesDemoMode = true;
        serverAutomationRules = null;
      } else {
        automationRulesError =
          data.error || "Não foi possível carregar as regras de automação.";
      }
    } catch (err) {
      if (reqId !== currentAutomationRulesReqId) return;
      automationRulesLoading = false;
      automationRulesError =
        err.message || "Não foi possível carregar as regras de automação.";
    }
    if (page === "emails" && emailTab === "automations") render();
  }
  // Resultado obsoleto (logout, navegação ou troca de aba) é descartado: null.
  async function loadAutomationRuleOptions() {
    if (automationRuleOptionsCache) return automationRuleOptionsCache;
    const seq = automationRuleViewSeq;
    const res = await fetch("/api/automation-rules/options", {
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!user || seq !== automationRuleViewSeq) return null;
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return null;
    }
    if (!res.ok)
      throw Error(data.error || "Não foi possível carregar as opções.");
    automationRuleOptionsCache = data;
    return data;
  }
  function automationRuleStale(view, modalSeq) {
    return (
      !user ||
      view !== automationRuleViewSeq ||
      (modalSeq !== undefined && modalSeq !== automationRuleModalSeq)
    );
  }
  function serverAutomationRuleById(id) {
    return serverAutomationRules?.find((r) => r.id === id) || null;
  }
  function automationRulesOnServer() {
    return (
      !automationRulesDemoMode &&
      (serverAutomationRules !== null ||
        automationRulesLoading ||
        Boolean(automationRulesError))
    );
  }
  // PB-027: painel de envios únicos e recorrentes persistidos, com pausa,
  // retomada e cancelamento auditados no servidor.
  async function fetchServerSchedules() {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentSchedulesReqId;
    schedulesLoading = true;
    schedulesError = null;
    try {
      const params = new URLSearchParams();
      if (filters.q) params.set("q", filters.q);
      if (scheduleFilters.status) params.set("status", scheduleFilters.status);
      if (scheduleFilters.type) params.set("type", scheduleFilters.type);
      const res = await fetch(`/api/campaigns/schedules?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentSchedulesReqId) return;
      if (res.status === 401) {
        schedulesLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (reqId !== currentSchedulesReqId) return;
      schedulesLoading = false;
      if (res.ok && Array.isArray(data.items)) {
        serverSchedules = data.items;
        schedulesDemoMode = false;
      } else if (
        res.status === 503 &&
        data.code === "DATABASE_NOT_CONFIGURED"
      ) {
        // Sem banco configurado o painel mantém os envios locais de demonstração.
        schedulesDemoMode = true;
        serverSchedules = null;
      } else {
        schedulesError = data.error || "Não foi possível carregar os envios.";
      }
    } catch (err) {
      if (reqId !== currentSchedulesReqId) return;
      schedulesLoading = false;
      schedulesError = err.message || "Não foi possível carregar os envios.";
    }
    if (page === "emails" && emailTab === "messages") render();
  }
  function serverScheduleById(id) {
    return serverSchedules?.find((item) => item.id === id) || null;
  }
  async function runScheduleAction(id, action, reason) {
    const item = serverScheduleById(id);
    if (!item?.schedule || pendingScheduleActions.has(id)) return false;
    const contextId = currentScheduleContextId;
    pendingScheduleActions.add(id);
    try {
      const res = await fetch(`/api/campaigns/schedules/${id}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": generateIdempotencyKey(),
        },
        body: JSON.stringify({
          action,
          agendaId: item.schedule.agendaId,
          ...(reason ? { reason } : {}),
        }),
      });
      if (contextId !== currentScheduleContextId) return false;
      const data = await res.json().catch(() => ({}));
      if (contextId !== currentScheduleContextId) return false;
      if (res.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return false;
      }
      if (!res.ok) {
        toast(data.error || "Não foi possível atualizar o envio.", "error");
        await fetchServerSchedules();
        return false;
      }
      const s = data.schedule;
      toast(
        action === "pause"
          ? "Envios futuros pausados."
          : action === "resume"
            ? `Envio retomado. Próxima execução: ${s?.nextRunAt ? time(s.nextRunAt) : "—"}.`
            : "Envio cancelado. O histórico foi preservado.",
      );
      await fetchServerSchedules();
      return true;
    } catch (err) {
      if (contextId !== currentScheduleContextId) return false;
      toast(err.message || "Não foi possível atualizar o envio.", "error");
      return false;
    } finally {
      pendingScheduleActions.delete(id);
    }
  }
  function scheduleCancel(id) {
    const item = serverScheduleById(id);
    if (!item) throw Error("Envio não encontrado. Atualize o painel.");
    modal(
      "Cancelar os próximos envios?",
      `<p><strong>${esc(item.subject)}</strong></p><p>As execuções futuras deixam de ser programadas e o histórico é preservado. Para programar novamente, será necessário criar e revisar uma nova versão.</p><div class="field"><label for="f-schedule-cancel-reason">Motivo (opcional)</label><textarea id="f-schedule-cancel-reason" name="scheduleCancelReason" maxlength="500" rows="3"></textarea></div>`,
      button("Voltar", "close") +
        button("Confirmar cancelamento", "schedule-cancel-confirm", id),
    );
  }
  // PB-032: histórico consolidado de mensagens persistido no PostgreSQL
  // (campanhas, réguas, recibos e envios manuais; sem recuperação de senha PB-002).
  async function fetchServerMessageHistory() {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentMessageHistoryReqId;
    messageHistoryLoading = true;
    messageHistoryError = null;
    if (page === "emails" && emailTab === "history") render();
    try {
      const params = new URLSearchParams({
        page: String(messageHistoryPagination.page || 1),
        pageSize: String(messageHistoryPagination.pageSize || 20),
      });
      if (filters.q) params.set("q", filters.q);
      if (messageHistoryFilters.origin)
        params.set("origin", messageHistoryFilters.origin);
      if (messageHistoryFilters.channel)
        params.set("channel", messageHistoryFilters.channel);
      if (messageHistoryFilters.status)
        params.set("status", messageHistoryFilters.status);
      if (messageHistoryFilters.dateFrom)
        params.set("dateFrom", messageHistoryFilters.dateFrom);
      if (messageHistoryFilters.dateTo)
        params.set("dateTo", messageHistoryFilters.dateTo);

      const res = await fetch(`/api/messages/history?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentMessageHistoryReqId) return;
      if (res.status === 401) {
        messageHistoryLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (reqId !== currentMessageHistoryReqId) return;
      messageHistoryLoading = false;
      if (res.ok && Array.isArray(data.items)) {
        messageHistoryItems = data.items;
        messageHistoryTotals = data.totals || {
          total: 0,
          pendente: 0,
          aceito: 0,
          entregue: 0,
          bloqueado: 0,
          falha: 0,
        };
        messageHistoryPagination = data.pagination || {
          page: 1,
          pageSize: 20,
          total: data.items.length,
          totalPages: 1,
        };
        messageHistorySender = data.sender || null;
        messageHistoryDemoMode = false;
        messageHistoryError = null;
      } else if (
        res.status === 503 &&
        data.code === "DATABASE_NOT_CONFIGURED"
      ) {
        messageHistoryDemoMode = true;
        messageHistoryItems = null;
        messageHistoryError = null;
      } else {
        messageHistoryError =
          data.error ||
          "Não foi possível carregar o histórico consolidado de mensagens.";
      }
    } catch (err) {
      if (reqId !== currentMessageHistoryReqId) return;
      messageHistoryLoading = false;
      messageHistoryError =
        err.message ||
        "Não foi possível carregar o histórico consolidado de mensagens.";
    }
    if (page === "emails" && emailTab === "history") render();
  }
  async function openServerMessageDetail(id) {
    if (!user || typeof fetch !== "function") return;
    const reqId = ++currentMessageDetailReqId;
    currentOccurrenceAuditReqId++;
    try {
      const res = await fetch(
        `/api/messages/history/${encodeURIComponent(id)}`,
        { cache: "no-store" },
      );
      if (reqId !== currentMessageDetailReqId) return;
      if (res.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (reqId !== currentMessageDetailReqId) return;
      if (!res.ok || !data.item) {
        throw Error(
          data.error || "Não foi possível carregar os detalhes do envio.",
        );
      }
      const item = data.item;
      const attemptLabel = {
        aceito: "Aceito pelo provedor",
        bloqueado: "Bloqueado",
        falha_transitoria: "Falha transitória",
        falha: "Falha definitiva",
      };
      const webhookLabel = {
        recebido: "Recebido",
        aplicado: "Aplicado",
        ignorado: "Ignorado",
        erro: "Erro",
      };
      const statusTone =
        item.status === "falha" || item.status === "bloqueado"
          ? "red"
          : item.status === "pendente" || item.status === "aceito"
            ? "gold"
            : "";
      const recipientText = item.recipientName
        ? `${item.recipientName} (${item.recipientEmail})`
        : item.recipientEmail;
      const senderText = item.senderEmail
        ? `${item.senderName} <${item.senderEmail}>`
        : item.senderName;
      modal(
        "Detalhes do envio",
        `<h3>${esc(item.subject)}</h3>
        <p class="automation-subject">${badge(item.statusLabel, statusTone)} ${badge(item.channelLabel, "gray")} ${badge(item.originLabel, "gold")}</p>
        <dl class="details">
          <div><dt>Data e hora</dt><dd>${time(item.sentAt)}</dd></div>
          <div><dt>Canal</dt><dd>${esc(item.channelLabel)}</dd></div>
          <div><dt>Origem</dt><dd>${esc(item.originLabel)}${item.originDetail ? " · " + esc(item.originDetail) : ""}</dd></div>
          ${item.occurrenceCompetence ? `<div><dt>Competência da ocorrência</dt><dd>${esc(item.occurrenceCompetence)}</dd></div>` : ""}
          <div><dt>Remetente</dt><dd>${esc(senderText)}</dd></div>
          <div><dt>Solicitante</dt><dd>${esc(item.requestedByName)}</dd></div>
          <div><dt>Destinatário</dt><dd>${esc(recipientText)}</dd></div>
          <div><dt>Provedor</dt><dd>${esc(item.provider || "—")}</dd></div>
          <div><dt>Tentativas</dt><dd>${item.totalAttempts}</dd></div>
          ${item.acceptedAt ? `<div><dt>Aceito em</dt><dd>${time(item.acceptedAt)}</dd></div>` : ""}
          ${item.deliveredAt ? `<div><dt>Entregue em</dt><dd>${time(item.deliveredAt)}</dd></div>` : ""}
          ${item.blockedAt ? `<div><dt>Bloqueado em</dt><dd>${time(item.blockedAt)}</dd></div>` : ""}
          ${item.failedAt ? `<div><dt>Falhou em</dt><dd>${time(item.failedAt)}</dd></div>` : ""}
        </dl>
        ${item.blockReason ? `<p class="notice red">Motivo do bloqueio: ${esc(item.blockReason)}</p>` : ""}
        ${item.failureReason ? `<p class="notice red">Motivo da falha: ${esc(item.failureReason)}${item.providerErrorCode ? " (" + esc(item.providerErrorCode) + ")" : ""}</p>` : ""}
        <h3 class="automation-subject">Tentativas de envio</h3>
        ${item.attempts?.length ? `<div class="timeline">${item.attempts.map((a) => `<article class="event"><h3>Tentativa ${a.attemptNumber} · ${esc(attemptLabel[a.result] || a.result)}</h3><p>${esc(a.detail || (a.provider ? "Provedor: " + a.provider : "Sem detalhes adicionais"))}</p><small>${time(a.createdAt)}${a.errorCode ? " · Código " + esc(a.errorCode) : ""}${a.durationMs != null ? " · " + a.durationMs + " ms" : ""}</small></article>`).join("")}</div>` : empty("Nenhuma tentativa registrada para este envio.")}
        <h3 class="automation-subject">Eventos de webhook</h3>
        ${item.webhooks?.length ? `<div class="timeline">${item.webhooks.map((w) => `<article class="event"><h3>${esc(w.eventType)} · ${esc(webhookLabel[w.processingStatus] || w.processingStatus)}</h3><p>${esc(w.provider)}${w.mappedStatus ? " · " + esc(w.mappedStatus) : ""}${w.processingError ? " · " + esc(w.processingError) : ""}</p><small>${time(w.occurredAt || w.createdAt)}</small></article>`).join("")}</div>` : empty("Nenhum webhook recebido para este envio.")}`,
        `${item.occurrenceId ? button("Auditar ocorrência", "occurrence-audit", item.occurrenceId, "secondary") : ""}${button("Fechar", "close")}`,
        true,
      );
    } catch (err) {
      if (user && reqId === currentMessageDetailReqId) {
        toast(err.message, "error");
      }
    }
  }
  function renderOccurrenceAuditModal() {
    const occ = occurrenceAuditState.occurrence;
    const totals = occurrenceAuditState.totals || {
      total: 0,
      pendente: 0,
      aceito: 0,
      entregue: 0,
      bloqueado: 0,
      falha: 0,
    };
    const pagination = occurrenceAuditState.pagination || {
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
    };
    const activeStatus = occurrenceAuditState.filters.status || "";
    const activeQuery = occurrenceAuditState.filters.q || "";
    const statusTone = (status) =>
      status === "falha" || status === "bloqueado"
        ? "red"
        : status === "pendente" || status === "aceito"
          ? "gold"
          : "";

    const statusFilters = [
      ["", `Todos (${totals.total})`],
      ["entregue", `Entregues (${totals.entregue})`],
      ["aceito", `Aceitos (${totals.aceito})`],
      ["bloqueado", `Bloqueados (${totals.bloqueado})`],
      ["falha", `Falhas (${totals.falha})`],
      ["pendente", `Pendentes (${totals.pendente})`],
    ];

    const headerHTML = occ
      ? `<h3>${esc(occ.campaignSubject)}</h3>
         <p class="automation-subject">
           ${badge(occ.statusLabel, occ.status === "falhou" || occ.status === "cancelada" ? "red" : occ.status === "executada" ? "" : "gold")}
           ${badge(`v${occ.versionNumber}`, "gray")}
           ${badge(occ.competence, "gold")}
         </p>
         <dl class="details">
           <div><dt>Agendada para</dt><dd>${time(occ.scheduledFor)}</dd></div>
           <div><dt>Executada em</dt><dd>${occ.executedAt ? time(occ.executedAt) : "—"}</dd></div>
           <div><dt>Fuso horário</dt><dd>${esc(occ.timeZone)}</dd></div>
           <div><dt>Tentativas da ocorrência</dt><dd>${Number(occ.attempts || 0)}</dd></div>
         </dl>
         ${occ.ignoredReason ? `<p class="notice red">Motivo da ocorrência ignorada: ${esc(occ.ignoredReason)}</p>` : ""}`
      : "";

    const metricsHTML = occ
      ? `<div class="metrics" aria-label="Resumo por estado dos destinatários">
          ${metric("Destinatários", totals.total, "Total na ocorrência", "mail")}
          ${metric("Entregues", totals.entregue, "Confirmados", "check")}
          ${metric("Aceitos", totals.aceito, "Aceitos pelo provedor", "clock", true)}
          ${metric("Bloqueados", totals.bloqueado, "Opt-out ou inelegível", "shield", true)}
          ${metric("Falhas", totals.falha, "Falha de entrega", "close", true)}
        </div>`
      : "";

    const filtersHTMLBlock = `<div class="filters" style="margin-top:14px">
      <div class="flex" role="group" aria-label="Filtrar destinatários por estado" style="flex-wrap:wrap;gap:6px">
        ${statusFilters
          .map(
            ([value, label]) =>
              `<button type="button" class="btn ${activeStatus === value ? "" : "secondary"} small" data-action="occurrence-audit-status" data-id="${esc(value)}" aria-pressed="${activeStatus === value ? "true" : "false"}">${esc(label)}</button>`,
          )
          .join("")}
      </div>
      <form id="occurrence-audit-filter-form" class="flex" style="margin-top:10px;gap:8px;flex-wrap:wrap">
        <input type="search" name="occurrenceAuditQuery" value="${esc(activeQuery)}" aria-label="Buscar destinatário ou justificativa na ocorrência" placeholder="Buscar destinatário, e-mail ou justificativa…">
        <button type="submit" class="btn secondary small">Filtrar</button>
        ${activeStatus || activeQuery ? button("Limpar filtros", "occurrence-audit-clear", "", "quiet small") : ""}
      </form>
    </div>`;

    let listHTML = "";
    if (occurrenceAuditState.error) {
      listHTML = `<div class="notice red" role="alert" style="margin-top:14px;display:flex;align-items:center;justify-content:space-between"><span><strong>Erro ao carregar auditoria:</strong> ${esc(occurrenceAuditState.error)}</span>${button("Tentar novamente", "occurrence-audit-retry", "", "secondary small")}</div>`;
    } else if (
      occurrenceAuditState.loading &&
      !occurrenceAuditState.items.length
    ) {
      listHTML = `<div class="contacts-loading" aria-live="polite" style="padding:32px;text-align:center"><div class="empty">${icon("clock")}Carregando auditoria da ocorrência por destinatário…</div></div>`;
    } else if (!occurrenceAuditState.items.length) {
      listHTML = empty(
        activeStatus || activeQuery
          ? "Nenhum destinatário encontrado para os filtros aplicados nesta ocorrência."
          : "Nenhum destinatário registrado nesta ocorrência.",
      );
    } else {
      const rows = occurrenceAuditState.items
        .map((item) => {
          const recipientTitle = item.recipientName
            ? `<strong>${esc(item.recipientName)}</strong><small class="automation-meta">${esc(item.recipientEmail)}</small>`
            : `<strong>${esc(item.recipientEmail)}</strong>`;
          const justificationCell = item.formalJustification
            ? `<span class="notice red" style="display:inline-block;margin:0;padding:4px 8px">${esc(item.formalJustification)}</span>${item.justificationCode && !item.formalJustification.includes(item.justificationCode) ? `<small class="automation-meta">Código: ${esc(item.justificationCode)}</small>` : ""}`
            : `<span class="muted">${item.status === "entregue" ? "Entrega confirmada" : item.status === "aceito" ? "Aceito pelo provedor" : "Sem bloqueio ou falha"}</span>`;
          const timestamp =
            item.deliveredAt ||
            item.blockedAt ||
            item.failedAt ||
            item.acceptedAt ||
            item.sentAt;
          const totalAttempts = Number(item.totalAttempts || 0);
          return `<tr>
            <td>${recipientTitle}</td>
            <td>${badge(item.statusLabel, statusTone(item.status))}<small class="automation-meta">${totalAttempts} ${totalAttempts === 1 ? "tentativa" : "tentativas"}</small></td>
            <td>${justificationCell}</td>
            <td>${time(timestamp)}${item.provider ? `<small class="automation-meta">${esc(item.provider)}</small>` : ""}</td>
            <td>${button("Envio", "message-history-detail", item.id, "quiet small")}</td>
          </tr>`;
        })
        .join("");

      listHTML = `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Destinatário</th><th>Estado</th><th>Justificativa formal</th><th>Atualização</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="flex between" style="padding:12px 0 0;border-top:1px solid var(--line);margin-top:12px">
        <small>${pagination.total} ${pagination.total === 1 ? "destinatário" : "destinatários"} · Página ${pagination.page} de ${pagination.totalPages}</small>
        <div class="flex">
          <button type="button" class="btn secondary small" data-action="occurrence-audit-prev" ${pagination.page <= 1 ? "disabled" : ""}>Anterior</button>
          <button type="button" class="btn secondary small" data-action="occurrence-audit-next" ${pagination.page >= pagination.totalPages ? "disabled" : ""}>Próxima</button>
        </div>
      </div>`;
    }

    modal(
      "Auditoria da ocorrência por destinatário",
      `${headerHTML}${metricsHTML}${filtersHTMLBlock}${listHTML}`,
      button("Fechar", "close"),
      true,
    );

    const filterForm = $("#occurrence-audit-filter-form", $("#modal"));
    if (filterForm) {
      filterForm.onsubmit = (e) => {
        e.preventDefault();
        const input = $("[name=occurrenceAuditQuery]", filterForm);
        occurrenceAuditState.filters.q = input
          ? String(input.value || "").trim()
          : "";
        occurrenceAuditState.pagination.page = 1;
        openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
      };
    }
  }

  async function openServerOccurrenceAudit(
    occurrenceId,
    { reset = false } = {},
  ) {
    if (!user || typeof fetch !== "function" || !occurrenceId) return;
    if (reset || occurrenceAuditState.occurrenceId !== occurrenceId) {
      occurrenceAuditState = {
        occurrenceId,
        occurrence: null,
        items: [],
        totals: null,
        pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
        filters: { status: "", q: "" },
        loading: true,
        error: null,
      };
    } else {
      occurrenceAuditState.loading = true;
      occurrenceAuditState.error = null;
    }

    currentMessageDetailReqId++;
    const reqId = ++currentOccurrenceAuditReqId;
    renderOccurrenceAuditModal();

    try {
      const params = new URLSearchParams({
        page: String(occurrenceAuditState.pagination.page),
        pageSize: String(occurrenceAuditState.pagination.pageSize || 20),
      });
      if (occurrenceAuditState.filters.status) {
        params.set("status", occurrenceAuditState.filters.status);
      }
      if (occurrenceAuditState.filters.q) {
        params.set("q", occurrenceAuditState.filters.q);
      }

      const res = await fetch(
        `/api/messages/occurrences/${encodeURIComponent(occurrenceId)}/recipients?${params.toString()}`,
        { cache: "no-store" },
      );
      if (!user || reqId !== currentOccurrenceAuditReqId) return;
      if (res.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!user || reqId !== currentOccurrenceAuditReqId) return;

      occurrenceAuditState.loading = false;
      if (!res.ok || !data.occurrence) {
        occurrenceAuditState.error =
          data.error ||
          "Não foi possível carregar a auditoria da ocorrência por destinatário.";
      } else {
        occurrenceAuditState.occurrence = data.occurrence;
        occurrenceAuditState.items = Array.isArray(data.items)
          ? data.items
          : [];
        occurrenceAuditState.totals = data.totals || null;
        occurrenceAuditState.pagination = data.pagination || {
          page: 1,
          pageSize: 20,
          total: 0,
          totalPages: 1,
        };
        occurrenceAuditState.error = null;
      }
      renderOccurrenceAuditModal();
    } catch (err) {
      if (!user || reqId !== currentOccurrenceAuditReqId) return;
      occurrenceAuditState.loading = false;
      occurrenceAuditState.error =
        err.message ||
        "Não foi possível carregar a auditoria da ocorrência por destinatário.";
      renderOccurrenceAuditModal();
    }
  }
  function funnelContact(id) {
    return serverFunnel?.find((c) => c.id === id) || findContactById(id);
  }
  async function fetchServerContacts(force = false) {
    if (!user || typeof fetch !== "function") return;
    const effectiveTab = effectiveContactsTab();
    const reqKey = `${contactPage}|${effectiveTab}|${page}|${filters.q}|${filters.origin}|${filters.owner}|${filters.period}|${filters.funnel}|${filters.status}|${filters.mode}|${filters.stage}`;
    if (
      !force &&
      reqKey === lastContactsRequestKey &&
      serverContacts !== null &&
      !contactsError
    ) {
      return;
    }
    const reqId = ++currentContactsReqId;
    lastContactsRequestKey = reqKey;
    contactsLoading = true;
    contactsError = null;
    render();

    try {
      const params = new URLSearchParams({
        page: String(contactPage),
        pageSize: "10",
        ...contactFilterQueryParams(),
      });

      const res = await fetch(`/api/contacts?${params.toString()}`, {
        cache: "no-store",
      });
      if (reqId !== currentContactsReqId) return;

      if (res.status === 401) {
        contactsLoading = false;
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (!user || reqId !== currentContactsReqId) return;
        serverContacts = data.contacts || [];
        serverTotal =
          typeof data.total === "number" ? data.total : serverContacts.length;
        serverTotalPages = Math.max(
          1,
          data.totalPages || Math.ceil(serverTotal / 10),
        );
        contactsLoading = false;
        contactsError = null;

        for (const sc of serverContacts) {
          serverContactCache.set(sc.id, sc);
        }
        render();
      } else {
        const errData = await res.json().catch(() => ({}));
        if (!user || reqId !== currentContactsReqId) return;
        contactsLoading = false;
        contactsError =
          errData.error || "Erro ao carregar contatos do servidor.";
        render();
      }
    } catch (err) {
      if (!user || reqId !== currentContactsReqId) return;
      contactsLoading = false;
      contactsError =
        err.message || "Não foi possível carregar os contatos do servidor.";
      render();
    }
  }
  function save() {
    D.processAutomations(state);
    D.processMailings(state);
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      toast(
        "Não foi possível salvar neste navegador. As alterações atuais ficam em memória.",
        "error",
      );
    }
  }
  function toast(msg, tone = "") {
    const node = view.createElement("div");
    node.className = "toast " + (tone ? "error-toast" : "");
    node.textContent = msg;
    $("#toasts").replaceChildren(node);
    runtime.timeout(() => node.remove(), 4800);
  }
  async function hashPassword(password, salt) {
    if (!crypto.subtle)
      throw Error("Abra em http://localhost:3000 para usar a autenticação.");
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(password),
        "PBKDF2",
        false,
        ["deriveBits"],
      ),
      bits = await crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          salt: new TextEncoder().encode(salt),
          iterations: 100000,
          hash: "SHA-256",
        },
        key,
        256,
      );
    return [...new Uint8Array(bits)]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
  }
  async function credentials(password) {
    const salt = D.uid();
    return { salt, passwordHash: await hashPassword(password, salt) };
  }
  function admin() {
    if (user?.role !== "Administrador")
      throw Error("Esta ação exige perfil de Administrador.");
  }
  function activeUser() {
    if (!user) throw Error("Sua sessão foi encerrada. Entre novamente.");
    if (Date.now() - lastActivity > 30 * 60 * 1000) {
      logout();
      throw Error("Sessão encerrada por inatividade.");
    }
    lastActivity = Date.now();
  }
  function logout(message) {
    ruleEditor?.dispose();
    ruleEditor = null;
    rulesPanel?.dispose();
    rulesPanel = null;
    const hadSession = Boolean(user);
    const isServerUser = Boolean(user && isUuid(user.id));
    selectedContacts.clear();
    serverContacts = null;
    serverTotal = null;
    serverTotalPages = 1;
    serverUsers = null;
    activeProfileContact = null;
    serverContactCache.clear();
    contactsLoading = false;
    contactsError = null;
    currentContactsReqId++;
    currentProfileReqId++;
    currentContactEmailReqId++;
    currentAdherenceReqId++;
    currentSuspensionReqId++;
    lastContactsRequestKey = "";
    serverFunnel = null;
    serverLists = null;
    listsError = null;
    currentListsReqId++;
    currentListDetailReqId++;
    currentListContactsReqId++;
    currentImportReportReqId++;
    invalidateCampaignRequests();
    messageHistoryItems = null;
    messageHistoryTotals = {
      total: 0,
      pendente: 0,
      aceito: 0,
      entregue: 0,
      bloqueado: 0,
      falha: 0,
    };
    messageHistoryPagination = {
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
    };
    messageHistorySender = null;
    messageHistoryFilters = {
      origin: "",
      channel: "",
      status: "",
      dateFrom: "",
      dateTo: "",
    };
    messageHistoryDemoMode = false;
    messageHistoryLoading = false;
    messageHistoryError = null;
    currentMessageHistoryReqId++;
    serverSchedules = null;
    schedulesDemoMode = false;
    schedulesLoading = false;
    schedulesError = null;
    scheduleFilters = { status: "", type: "" };
    currentSchedulesReqId++;
    serverAutomationRules = null;
    automationRulesDemoMode = false;
    automationRulesLoading = false;
    automationRulesError = null;
    automationRuleFilters = { event: "", status: "" };
    automationRuleOptionsCache = null;
    currentAutomationRulesReqId++;
    automationRuleViewSeq++;
    automationRuleModalSeq++;
    currentScheduleContextId++;
    pendingScheduleActions.clear();
    currentMessageDetailReqId++;
    currentOccurrenceAuditReqId++;
    occurrenceAuditState = {
      occurrenceId: "",
      occurrence: null,
      items: [],
      totals: null,
      pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      filters: { status: "", q: "" },
      loading: false,
      error: null,
    };
    funnelLoading = false;
    funnelError = null;
    currentFunnelReqId++;
    currentLossesReqId++;
    serverLosses = [];
    lossesLoading = false;
    lossesError = null;
    user = null;
    if (isServerUser) {
      state = D.createEmptyState();
      try {
        localStorage.removeItem(KEY);
      } catch {}
    }
    closeModal();
    render();
    if (message) toast(message);
    if (hadSession) {
      fetch("/api/auth/logout", { method: "POST" })
        .then((response) => {
          if (!response.ok)
            toast("Não foi possível revogar a sessão no servidor.", "error");
        })
        .catch(() =>
          toast(
            "Não foi possível contatar o servidor para revogar a sessão.",
            "error",
          ),
        );
    }
  }
  function navigate(next) {
    ruleEditor?.cancel();
    if (next === "automations") next = "emails";
    if (["dashboard", "reports", "users", "audit"].includes(next)) admin();
    currentImportReportReqId++;
    currentListContactsReqId++;
    if (page !== next) selectedContacts.clear();
    page = next;
    filters = {
      q: "",
      origin: "",
      owner: "",
      period: "",
      funnel: "",
      status: "",
      mode: "",
      stage: "",
    };
    tab = next === "donors" ? "donors" : "all";
    financeTab = "payments";
    contactPage = 1;
    serverContacts = null;
    serverTotal = null;
    serverTotalPages = 1;
    contactsLoading = false;
    contactsError = null;
    currentContactsReqId++;
    currentProfileReqId++;
    currentContactEmailReqId++;
    currentAdherenceReqId++;
    currentSuspensionReqId++;
    currentMessageHistoryReqId++;
    currentMessageDetailReqId++;
    currentSchedulesReqId++;
    currentScheduleContextId++;
    currentOccurrenceAuditReqId++;
    currentAutomationRulesReqId++;
    automationRuleViewSeq++;
    invalidateCampaignRequests();
    lastContactsRequestKey = "";
    serverFunnel = null;
    funnelError = null;
    if (isContactsListingPage()) {
      fetchServerContacts();
    } else if (page === "funnel") {
      fetchServerFunnel();
    } else if (page === "lists") {
      fetchServerLists();
    } else if (page === "losses") {
      fetchServerLosses();
    } else if (page === "emails" && emailTab === "history") {
      messageHistoryPagination.page = 1;
      fetchServerMessageHistory();
    } else if (page === "emails" && emailTab === "messages") {
      scheduleFilters = { status: "", type: "" };
      fetchServerSchedules();
    } else if (page === "emails" && emailTab === "automations") {
      automationRuleFilters = { event: "", status: "" };
      fetchServerAutomationRules();
    }
    render();
    if (typeof window !== "undefined") window.scrollTo(0, 0);
  }
  function heading(title, description, actions = "") {
    return `<div class="page-heading"><div><div class="eyebrow">Luz da Esperança · Captação e relacionamento</div><h1>${title}</h1><p>${description}</p></div><div class="flex">${actions}</div></div>`;
  }
  const pageNames = {
    dashboard: "Visão geral",
    funnel: "Funil de captação",
    losses: "Funil de perdas",
    contacts: "Contatos",
    donors: "Doadores",
    lists: "Listas e campanhas",
    emails: "E-mails",
    finance: "Doações e pendências",
    reports: "Relatórios",
    users: "Usuários e acessos",
    audit: "Histórico de auditoria",
  };
  function render() {
    if (!user) {
      renderLogin();
      return;
    }
    if (
      user.role !== "Administrador" &&
      ["dashboard", "reports", "users", "audit"].includes(page)
    )
      page = "funnel";
    const nav = (p, ic, count) =>
      `<button class="nav-item ${page === p ? "active" : ""}" data-action="nav" data-id="${p}" ${page === p ? 'aria-current="page"' : ""}>${icon(ic)}${pageNames[p]}${count ? `<span class="nav-count">${count}</span>` : ""}</button>`;
    $("#app").markup =
      `<aside class="sidebar">${brand()}<div class="nav-label">Nosso dia a dia</div>${user.role === "Administrador" ? nav("dashboard", "home") : ""}${nav("funnel", "funnel")}${nav("losses", "funnel")}${nav("contacts", "users")}${nav("donors", "heart")}${nav("lists", "mail")}${nav("emails", "mail")}<div class="nav-label">Contribuições</div>${nav("finance", "wallet", D.pending(state).filter((p) => p.overdue).length)}${user.role === "Administrador" ? nav("reports", "chart") + '<div class="nav-label">Administração</div>' + nav("users", "shield") + nav("audit", "clock") : ""}<div class="sidebar-note">${icon("leaf")}<p>Cada relacionamento cultivado faz a esperança florescer.</p></div><div class="sidebar-foot">Parnaíba, PI · Centro Espírita e Obras Sociais</div></aside><div class="workspace"><header class="topbar"><button class="icon-button mobile-menu" data-action="menu" aria-label="Abrir ou fechar menu">${icon("menu")}</button><span class="breadcrumb">Nosso espaço &nbsp; / &nbsp; <b>${pageNames[page]}</b></span><div class="topbar-right">${themeButton()}<button class="icon-button" data-action="tasks" aria-label="Ver ações de relacionamento">${icon("bell")}</button><div class="flex">${avatar(user)}<div class="user-text">${esc(user.name)}<small>${esc(user.role)}</small></div></div><button class="icon-button" data-action="logout" aria-label="Sair do sistema" title="Sair do sistema">${icon("logout")}</button></div></header><main id="main">${content()}${pageFooter()}</main></div>`;
    bindPage();
    rulesPanel?.show(page === "emails" && emailTab === "automations");
  }
  function pageFooter() {
    return `<footer class="page-footer"><span>Feito para cuidar de quem caminha com a nossa causa.</span><span>Luz da Esperança · ${new Date().getFullYear()}</span></footer>`;
  }
  function content() {
    switch (page) {
      case "dashboard":
        return dashboard();
      case "funnel":
        return funnel();
      case "losses":
        return lossesFunnel();
      case "contacts":
      case "donors":
        return contacts();
      case "lists":
        return lists();
      case "emails":
        return emailsPage();
      case "finance":
        return finance();
      case "reports":
        return reports();
      case "users":
        return users();
      case "audit":
        return auditPage();
    }
  }
  function metric(title, value, sub, ic = "heart", gold = false) {
    return `<div class="metric"><div class="metric-head">${title}<span class="metric-icon ${gold ? "gold" : ""}">${icon(ic)}</span></div><strong>${value}</strong><small>${sub}</small></div>`;
  }
  function paymentsFor(period = D.month()) {
    return state.payments.filter((p) => p.date.startsWith(period));
  }
  function total(ps) {
    return ps.reduce((s, p) => s + p.amount, 0);
  }
  function chart(end = D.month()) {
    const d = new Date(end + "-01T12:00:00"),
      data = [];
    for (let offset = -5; offset <= 0; offset++) {
      const m = D.month(
          new Date(d.getFullYear(), d.getMonth() + offset, 1, 12),
        ),
        ps = paymentsFor(m);
      data.push({
        m,
        rec: total(ps.filter((p) => p.mode === "Recorrente")),
        one: total(ps.filter((p) => p.mode === "Pontual")),
      });
    }
    const max = Math.max(500, ...data.flatMap((v) => [v.rec, v.one]));
    return `<div class="chart"><div class="axis"><span>${money(max)}</span><span>${money(max / 2)}</span><span>R$ 0</span></div><div class="bars">${data.map((v) => `<div class="bar-group"><div class="bar" style="height:${(v.rec / max) * 82}%" title="${monthLabel(v.m)} · Recorrentes: ${money(v.rec)}" role="img" aria-label="${monthLabel(v.m)}: recorrentes ${money(v.rec)}"></div><div class="bar gold" style="height:${(v.one / max) * 82}%" title="Pontuais: ${money(v.one)}" role="img" aria-label="Pontuais ${money(v.one)}"></div><span class="bar-label">${new Date(v.m + "-01T12:00:00").toLocaleDateString("pt-BR", { month: "short" }).replace(".", "")}</span></div>`).join("")}</div></div>`;
  }
  function funnelSummary() {
    return D.STAGES.map((name, i) => {
      const count = state.contacts.filter(
        (c) => c.stage === i && !c.plan && !D.outsideCadence(c),
      ).length;
      return `<div class="funnel-row"><span class="step">${i + 1}</span><div class="info">${name}<div class="progress ${i === 1 ? "gold" : ""}"><i style="width:${Math.max(8, (count / Math.max(1, state.contacts.filter((c) => !c.plan && !D.outsideCadence(c)).length)) * 100)}%"></i></div></div><strong>${count}</strong></div>`;
    }).join("");
  }
  function dashboard() {
    const ps = paymentsFor(),
      donors = state.contacts.filter((c) => c.plan),
      pending = D.pending(state).filter((p) => p.overdue),
      active = donors.filter((c) => c.plan.status === "Ativo"),
      rec = active
        .filter((c) => c.plan.mode === "Recorrente")
        .reduce((s, c) => s + c.plan.amount, 0);
    return (
      heading(
        "Bom dia, " + esc(user.name.split(" ")[0]) + ".",
        "Um olhar sobre os relacionamentos que tornam nossa missão possível.",
        button("Registrar doação", "payment", "", "", "plus"),
      ) +
      `<section class="welcome"><div><div class="eyebrow">Pequenos gestos. Novas possibilidades.</div><h2>Juntos, a esperança ganha força.</h2><p>Acompanhe cada contribuição e cultive os laços de quem ajuda a transformar a vida da nossa comunidade.</p></div>${art()}</section><div class="flex between" style="margin-bottom:15px"><h3>Nosso impacto em números</h3><small>${new Date().toLocaleDateString("pt-BR", { month: "long", year: "numeric" })}</small></div><section class="metrics">${metric("Arrecadado neste mês", money(total(ps)), ps.length + " contribuições recebidas", "wallet")}${metric("Doadores ativos", active.length, donors.length + " doadores cadastrados", "heart")}${metric("Receita mensal prevista", money(rec), "Compromissos recorrentes ativos", "leaf")}${metric("Pendências em atraso", money(total(pending)), pending.length + " competências aguardando baixa", "clock", true)}</section><div class="dashboard-grid"><section class="panel"><div class="panel-header"><div><h2>Uma história de generosidade</h2><p>Contribuições recebidas nos últimos seis meses</p></div><div class="legend"><span><i></i>Recorrentes</span><span><i class="gold"></i>Pontuais</span></div></div><div class="panel-body">${chart()}<div class="chart-footer"><span>Cada contribuição tem um destino.</span><strong>${money(total(ps))} neste mês</strong></div></div></section><section class="panel"><div class="panel-header"><div><h2>Caminhos até a doação</h2><p>Potenciais doadores em cada etapa</p></div></div><div class="panel-body">${funnelSummary()}${button("Ver funil completo", "nav", "funnel", "quiet", "arrow")}</div></section><section class="panel"><div class="panel-header"><div><h2>Contribuições mais recentes</h2><p>Gestos que fazem a diferença</p></div>${button("Ver todas", "nav", "finance", "quiet", "arrow")}</div>${paymentTable([...state.payments].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4), true)}</section><section class="panel"><div class="panel-header"><div><h2>Hora de cultivar os laços</h2><p>Relacionamentos que precisam de atenção</p></div>${icon("leaf")}</div><div class="panel-body">${
        state.tasks
          .filter((t) => !t.done)
          .slice(0, 3)
          .map(
            (t) =>
              `<div class="list-row"><span class="avatar">${icon("heart")}</span><div><p>${esc(t.text)}</p><small>Reengajamento · doador recorrente</small></div><button class="icon-button right" data-action="profile" data-id="${t.contactId}" aria-label="Abrir contato">${icon("arrow")}</button></div>`,
          )
          .join("") || empty("Todos os relacionamentos estão em dia.")
      }<div class="list-row"><span class="avatar">${icon("users")}</span><div><p>${state.contacts.filter((c) => !c.plan && !D.outsideCadence(c) && c.stage === 3).length} contatos prontos para doar</p><small>Na etapa de decisão de doação</small></div><button class="icon-button right" data-action="nav" data-id="funnel" aria-label="Ver funil">${icon("arrow")}</button></div></div></section></div>`
    );
  }
  function filterContacts(contacts = state.contacts) {
    const q = filters.q.toLocaleLowerCase("pt-BR");
    return contacts.filter(
      (c) =>
        (!q ||
          [c.name, c.email, c.phone, c.document].some((v) =>
            v.toLocaleLowerCase("pt-BR").includes(q),
          )) &&
        (!filters.origin || c.origin === filters.origin) &&
        (!filters.owner || c.owner === filters.owner) &&
        (!filters.period ||
          D.month(page === "losses" ? c.cadenceExit?.date || "" : c.created) ===
            filters.period) &&
        (!filters.funnel || c.funnel === filters.funnel) &&
        (!filters.status ||
          (filters.status === "Sócio Inscrito"
            ? isEnrolled(c)
            : (c.plan?.status || "Potencial doador") === filters.status)) &&
        (!filters.stage || String(c.stage) === filters.stage),
    );
  }
  function filtersHTML(extra = "", period = false) {
    return `<div class="filters"><div class="search">${icon("search")}<input type="search" id="search" aria-label="Buscar por nome, e-mail, telefone ou documento" placeholder="Buscar um relacionamento…" value="${esc(filters.q)}"></div>${select("origin", D.ORIGINS, filters.origin, "Todas as origens")}${select(
      "owner",
      availableUsers().map((u) => [u.id, u.name]),
      filters.owner,
      "Todos os operadores",
    )}${period ? `<input type="month" name="period" value="${esc(filters.period)}" aria-label="Mês de cadastro">` : ""}${extra}${Object.values(filters).some(Boolean) ? button("Limpar filtros", "clear", "", "quiet") : ""}</div>`;
  }
  function funnel() {
    const cs =
      serverFunnel !== null
        ? serverFunnel
        : filterContacts().filter(
            (c) =>
              (!c.plan || c.cadenceEpisodes?.length) && !D.outsideCadence(c),
          );
    const stageNames = [
      "Descoberta",
      "Reconhecimento",
      "Consideração",
      "Decisão de doação",
    ];
    const controls = `<div class="funnel-toolbar"><small>${cs.length} relacionamentos na cadência</small><div class="tabs view-tabs" aria-label="Visualização do funil">${[
      ["board", "Quadro compacto", "funnel"],
      ["list", "Lista", "list"],
    ]
      .map(
        ([v, label, ic]) =>
          `<button class="tab ${funnelView === v ? "active" : ""}" data-action="funnel-view" data-id="${v}" aria-pressed="${funnelView === v}">${icon(ic)} ${label}</button>`,
      )
      .join("")}</div></div>`;
    const board = `<div class="mobile-stages" aria-label="Etapa do funil">${stageNames.map((name, i) => `<button class="stage-tab ${funnelMobileStage === i ? "active" : ""}" data-action="funnel-stage" data-id="${i}" aria-pressed="${funnelMobileStage === i}">${esc(name)} <span>${cs.filter((c) => c.stage === i).length}</span></button>`).join("")}</div><div class="kanban compact-kanban">${D.STAGES.map(
      (name, i) =>
        `<section class="column ${funnelMobileStage === i ? "is-selected" : ""}" data-stage="${i}" aria-label="${esc(name)}"><div class="column-heading"><span class="stage-number">${i + 1}</span><h3 title="${esc(name)}">${stageNames[i]}</h3><span class="stage-count">${cs.filter((c) => c.stage === i).length}</span></div><div class="column-cards" tabindex="0" role="region" aria-label="Contatos em ${esc(name)}">${
          cs
            .filter((c) => c.stage === i)
            .map(
              (c) =>
                `<article class="card compact-card" draggable="true" data-contact="${c.id}" data-action="profile" data-id="${c.id}"><div class="compact-contact">${avatar(c)}<div class="compact-card-info"><button class="contact-name" data-action="profile" data-id="${c.id}" title="${esc(c.name)}">${esc(c.name)}</button><small>${esc(c.origin)} · ${c.funnel}</small></div><button class="icon-button card-move" data-action="move" data-id="${c.id}" aria-label="Mover etapa de ${esc(c.name)}" title="Mover etapa">${icon("arrow")}</button></div></article>`,
            )
            .join("") ||
          '<div class="empty compact-empty">Nenhum contato nesta etapa.</div>'
        }</div></section>`,
    ).join(
      "",
    )}</div><p class="board-help">${icon("funnel")} Arraste para mover entre etapas ou use a seta de cada contato.</p>`;
    const list = `<section class="panel funnel-list">${cs.length ? `<div class="table-wrap"><table><thead><tr><th>Relacionamento</th><th>Etapa atual</th><th>Origem</th><th>Responsável</th><th></th></tr></thead><tbody>${cs.map((c) => `<tr><td>${contactCell(c)}</td><td><span class="stage-inline">${c.stage + 1}</span>${esc(stageNames[c.stage])}</td><td>${esc(c.origin)} · ${c.funnel}</td><td>${esc(c.ownerName || state.users.find((u) => u.id === c.owner)?.name || "—")}</td><td>${button("Mover etapa", "move", c.id, "secondary small", "arrow")}</td></tr>`).join("")}</tbody></table></div>` : empty("Nenhum contato encontrado para estes filtros.")}</section>`;
    return (
      heading(
        "Funil de captação",
        "Cultive os relacionamentos, um passo de cada vez.",
        button("Novo contato", "contact", "", "", "plus"),
      ) +
      filtersHTML(
        select(
          "funnel",
          ["Inbound", "Outbound"],
          filters.funnel,
          "Todos os funis",
        ) +
          select(
            "stage",
            D.STAGES.map((name, i) => [String(i), name]),
            filters.stage,
            "Todas as etapas",
          ),
        true,
      ) +
      controls +
      (funnelError
        ? `<div class="notice red" role="alert">${esc(funnelError)} ${button("Tentar novamente", "retry-funnel", "", "secondary small")}</div>`
        : funnelLoading && serverFunnel === null
          ? '<p class="muted" role="status">Carregando o funil…</p>'
          : "") +
      (funnelView === "board" ? board : list)
    );
  }
  function lossesFunnel() {
    const cs = filterContacts([
      ...serverLosses,
      ...(isUuid(user.id)
        ? []
        : state.contacts.filter((contact) => !isServerLossContact(contact))),
    ]).filter(
      (c) =>
        D.outsideCadence(c) &&
        (!filters.lossReason || c.cadenceExit.reason === filters.lossReason),
    );
    const filtersBar = filtersHTML(
      select(
        "funnel",
        ["Inbound", "Outbound"],
        filters.funnel,
        "Inbound e Outbound",
      ) +
        select(
          "lossReason",
          D.LOSS_REASONS,
          filters.lossReason,
          "Todos os motivos",
        ) +
        `<label class="filter-label">Mês da saída <input type="month" name="period" value="${esc(filters.period)}" aria-label="Mês da saída"></label>`,
    );
    return (
      heading(
        "Funil de perdas",
        "Relacionamentos fora da cadência, em acompanhamento de recuperação. O status financeiro dos doadores é preservado.",
      ) +
      filtersBar +
      (lossesLoading
        ? '<p role="status">Carregando o funil de perdas…</p>'
        : "") +
      (lossesError
        ? `<div class="notice red" role="alert">${esc(lossesError)} ${button("Tentar novamente", "retry-losses")}</div>`
        : "") +
      `<div class="funnel-toolbar"><small>${cs.length} relacionamentos fora da cadência · incluindo doadores</small></div><div class="kanban compact-kanban losses-kanban">${D.LOSS_STAGES.map(
        (name, i) =>
          `<section class="column is-selected" aria-label="Perdas em ${esc(name)}"><div class="column-heading"><span class="stage-number">${i + 1}</span><h3>${esc(name)}</h3><span class="stage-count">${cs.filter((c) => D.lossStage(c) === i).length}</span></div><div class="column-cards" tabindex="0" role="region" aria-label="Perdas em ${esc(name)}">${
            cs
              .filter((c) => D.lossStage(c) === i)
              .map((c) => {
                const lastCaptureStage = lossCaptureStageName(c.cadenceExit);
                return `<button type="button" class="card compact-card loss-card" data-action="profile" data-id="${c.id}" aria-label="Ver detalhes de ${esc(c.name)}. Última etapa de captação: ${esc(lastCaptureStage)}"><span class="compact-contact">${avatar(c)}<span class="compact-card-info"><span class="contact-name">${esc(c.name)}</span><small>${esc(c.origin)} · ${esc(c.funnel)}</small></span><span class="card-move" aria-hidden="true">${icon("arrow")}</span></span><span class="loss-capture-stage"><span>Última etapa de captação</span><strong>${esc(lastCaptureStage)}</strong></span></button>`;
              })
              .join("") ||
            '<div class="empty compact-empty">Nenhuma perda nesta etapa.</div>'
          }</div></section>`,
      ).join("")}</div>`
    );
  }
  function lossCaptureStageName(exit) {
    if (exit.episodeId) return exit.captureStageName || "Não informada";
    return Number.isInteger(exit.stage) &&
      exit.stage >= 0 &&
      exit.stage < D.STAGES.length
      ? D.STAGES[exit.stage]
      : "Não informada";
  }
  const lossReasonCodes = [
    "sem_interesse",
    "sem_disponibilidade_financeira",
    "sem_retorno",
    "momento_inadequado",
    "outros",
  ];
  function exitCadenceForm(id) {
    const c = findContactById(id);
    if (!c || D.outsideCadence(c))
      throw Error("Contato inválido ou já fora da cadência.");
    const persisted = isServerLossContact(c);
    const today = persisted ? lossCivilDate() : D.today();
    const registered = persisted
      ? lossCivilDate(new Date(c.created))
      : c.created.slice(0, 10);
    formModal(
      "Registrar perda",
      `<p class="notice">${esc(c.name)} sairá da cadência principal. Seu cadastro e histórico serão preservados${c.plan ? ", sem alteração do status financeiro" : ""}.</p>${selectField("Motivo da perda *", "reason", D.LOSS_REASONS)}${field("Data da saída *", "date", today, "date", `required min="${esc(registered)}" max="${today}"`)}<div class="field"><label for="f-note">Observação (obrigatória em Outros)</label><textarea id="f-note" name="note" maxlength="2000"></textarea></div>`,
      (d) => {
        if (persisted)
          return saveServerLoss(
            c,
            "exit",
            {
              reasonCode: lossReasonCodes[D.LOSS_REASONS.indexOf(d.reason)],
              exitDate: d.date,
              note: d.note,
            },
            "Perda registrada. Relacionamento fora da cadência.",
          );
        D.exitCadence(state, user, id, d);
        save();
        closeModal();
        render();
        profile(id);
        toast("Perda registrada. Relacionamento fora da cadência.");
      },
      "Confirmar saída",
    );
    $f("[name=reason]").onchange = () => {
      $f("[name=note]").required = $f("[name=reason]").value === "Outros";
    };
  }
  const automationStatus = {
    scheduled: "Agendada",
    processing: "Processada",
    simulated: "Envio simulado",
    blocked: "Bloqueada",
    failed: "Falha",
    cancelled: "Cancelada",
  };
  function automationTiming(r) {
    return r.delayMinutes ? `Após ${r.delayMinutes} minuto(s)` : "Imediato";
  }
  function automationConditions(r) {
    return [
      r.origin || "Todas as origens",
      r.direction || "Inbound e Outbound",
      r.event === "stage"
        ? r.stage === ""
          ? "Todas as etapas"
          : D.STAGES[r.stage]
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const mailingStatus = {
    draft: "Aguardando revisão",
    active: "Ativo",
    paused: "Pausado",
    completed: "Concluído",
    cancelled: "Cancelado",
  };
  const mailingFrequency = {
    daily: "Diária",
    weekly: "Semanal",
    monthly: "Mensal",
  };
  const emailWeekdays = [
    "Domingo",
    "Segunda-feira",
    "Terça-feira",
    "Quarta-feira",
    "Quinta-feira",
    "Sexta-feira",
    "Sábado",
  ];
  const emailMonthWeeks = {
    1: "Primeira",
    2: "Segunda",
    3: "Terceira",
    4: "Quarta",
    "-1": "Última",
  };
  function emailTiming(m) {
    return m.kind === "once"
      ? "Envio único"
      : `Recorrente · ${mailingFrequency[m.frequency]}${m.weekday != null && ["weekly", "monthly"].includes(m.frequency) ? " · " + (m.frequency === "monthly" ? emailMonthWeeks[m.monthWeek ?? 1] + " " : "") + emailWeekdays[m.weekday] : ""}`;
  }
  function emailsPage() {
    D.ensureMailings(state);
    D.ensureAutomations(state);
    D.ensureExtensions(state);
    const tabs = [
      ["messages", "Envios e recorrências"],
      ["automations", "Automações"],
      ["history", "Histórico"],
    ];
    return (
      heading(
        "E-mails",
        "Escreva para a sua rede, programe recorrências e acompanhe as automações.",
        button("Novo e-mail", "email-new", "", "", "plus"),
      ) +
      `<div class="tabs email-tabs" aria-label="Áreas de e-mail">${tabs.map(([id, label]) => `<button class="tab ${emailTab === id ? "active" : ""}" data-action="email-tab" data-id="${id}" aria-pressed="${emailTab === id}">${label}</button>`).join("")}</div>${(emailTab === "messages" && !schedulesOnServer()) || (emailTab === "automations" && !automationRulesOnServer()) || (emailTab === "history" && messageHistoryDemoMode) ? '<p class="notice email-simulation">Os envios são simulados. Agendamentos executam enquanto o sistema está aberto ou ao reabrir. Períodos perdidos de recorrência não geram disparos acumulados.</p>' : ""}${emailTab === "automations" ? emailAutomationsSection() : emailTab === "history" ? emailHistoryHTML() : emailMessagesHTML()}`
    );
  }
  const scheduleStatusLabels = {
    ativa: "Ativo",
    pausada: "Pausado",
    inativa: "Aguardando revisão",
    concluida: "Concluído",
    cancelada: "Cancelado",
  };
  const scheduleOrdinals = {
    1: "Primeira",
    2: "Segunda",
    3: "Terceira",
    4: "Quarta",
    5: "Quinta",
    ultima: "Última",
  };
  function serverScheduleTiming(item) {
    const s = item.schedule;
    if (!s) return item.type === "recorrente" ? "Recorrente" : "Envio único";
    if (s.kind === "unico")
      return `Envio único${s.scheduledAt ? " · " + time(s.scheduledAt) : ""}`;
    const day = emailWeekdays[s.weekday] ?? "";
    const when =
      s.frequency === "mensal"
        ? `Mensal · ${scheduleOrdinals[s.ordinal] ?? ""} ${day.toLocaleLowerCase("pt-BR")}`
        : `Semanal · ${day}`;
    return `Recorrente · ${when} às ${s.localTime}${s.endAt ? " · Até " + date(s.endAt) : ""}`;
  }
  function serverScheduleNext(item) {
    const s = item.schedule;
    if (!s) return "—";
    if (s.nextRunAt) return esc(time(s.nextRunAt));
    if (s.status === "pausada" && s.pausedAt)
      return `<span class="muted">Pausado em ${esc(time(s.pausedAt))}</span>`;
    if (s.status === "cancelada" && s.cancelledAt)
      return `<span class="muted">Cancelado em ${esc(time(s.cancelledAt))}</span>`;
    return "—";
  }
  function serverSchedulesHTML() {
    const items = serverSchedules || [];
    const label = { pause: "Pausar", resume: "Retomar", cancel: "Cancelar" };
    const style = {
      pause: "secondary small",
      resume: "small",
      cancel: "quiet small",
    };
    const rows = items
      .map((item) => {
        const st = item.schedule?.status;
        const statusText = st
          ? scheduleStatusLabels[st] || st
          : item.campaignStatus;
        const tone = st === "ativa" ? "" : st === "inativa" ? "gold" : "gray";
        const recipients = Number(item.recipients) || 0;
        const actions = (Array.isArray(item.actions) ? item.actions : [])
          .filter((a) => Object.prototype.hasOwnProperty.call(label, a))
          .map((a) => button(label[a], "schedule-" + a, item.id, style[a]))
          .join("");
        return `<tr><td><strong>${esc(item.subject)}</strong><small class="automation-meta">${esc(serverScheduleTiming(item))}${item.listName ? " · Lista " + esc(item.listName) : ""}</small></td><td>${recipients} ${recipients === 1 ? "destinatário" : "destinatários"}</td><td>${serverScheduleNext(item)}</td><td>${badge(statusText, tone)}</td><td><div class="email-row-actions">${actions || '<span class="muted">—</span>'}</div></td></tr>`;
      })
      .join("");
    return `<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar envios" placeholder="Buscar pelo assunto…" value="${esc(filters.q)}"></div>${select("scheduleStatus", Object.entries(scheduleStatusLabels), scheduleFilters.status, "Todas as situações")}${select(
      "scheduleType",
      [
        ["unica", "Envio único"],
        ["recorrente", "Recorrente"],
      ],
      scheduleFilters.type,
      "Únicos e recorrentes",
    )}</div>${schedulesError ? `<div class="notice red" role="alert">${esc(schedulesError)} ${button("Tentar novamente", "retry-schedules", "", "secondary small")}</div>` : ""}<section class="panel">${schedulesLoading && serverSchedules === null ? '<p class="muted" role="status">Carregando envios…</p>' : items.length ? `<div class="table-wrap"><table><thead><tr><th>Mensagem</th><th>Destinatários</th><th>Próxima execução</th><th>Situação</th><th>Ações</th></tr></thead><tbody>${rows}</tbody></table></div>` : schedulesError ? "" : empty("Nenhum envio encontrado para estes filtros.")}</section>`;
  }
  function schedulesOnServer() {
    return (
      !schedulesDemoMode &&
      (serverSchedules !== null || schedulesLoading || Boolean(schedulesError))
    );
  }
  function emailMessagesHTML() {
    if (schedulesOnServer()) return serverSchedulesHTML();
    const items = state.mailings.filter(
      (m) =>
        (!filters.q ||
          (m.subject + " " + m.body)
            .toLocaleLowerCase("pt-BR")
            .includes(filters.q.toLocaleLowerCase("pt-BR"))) &&
        (!filters.status || m.status === filters.status),
    );
    return `<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar e-mails" placeholder="Buscar assunto ou mensagem…" value="${esc(filters.q)}"></div>${select("status", Object.entries(mailingStatus), filters.status, "Todas as situações")}</div><section class="panel">${items.length ? `<div class="table-wrap"><table><thead><tr><th>Mensagem</th><th>Destinatários</th><th>Próximo envio</th><th>Situação</th><th>Ações</th></tr></thead><tbody>${items.map((m) => `<tr><td><strong>${esc(m.subject)}</strong><small class="automation-meta">${esc(emailTiming(m))}${m.endDate ? " · Até " + date(m.endDate) : ""}</small></td><td>${m.contacts.length} selecionados</td><td>${m.nextAt ? time(m.nextAt) : "—"}</td><td>${badge(mailingStatus[m.status], m.status === "active" ? "" : m.status === "draft" ? "gold" : "gray")}</td><td><div class="email-row-actions">${button("Detalhes", "email-detail", m.id, "quiet small")}${button("Editar", "email-edit", m.id, "quiet small")}${m.status === "draft" || m.status === "paused" ? button(m.status === "paused" ? "Revisar e retomar" : "Revisar e ativar", "email-review", m.id, "secondary small") : ""}${m.status === "active" ? button("Pausar", "email-pause", m.id, "secondary small") : ""}${!["completed", "cancelled"].includes(m.status) ? button("Cancelar", "email-cancel", m.id, "quiet small") : ""}</div></td></tr>`).join("")}</tbody></table></div>` : empty("Crie um e-mail, escolha os destinatários e defina envio único ou recorrente.")}</section>`;
  }
  function emailComposeForm(draft = {}, id = "") {
    cleanContactSelection();
    const d = {
      subject: "",
      body: "",
      kind: "once",
      frequency: "weekly",
      delivery: "immediate",
      ...draft,
    };
    formModal(
      id ? "Editar e-mail" : "Novo e-mail",
      `<div class="step-label">1 de 2 · Mensagem e destinatários</div><div class="email-compose-grid"><div class="email-message">${field("Assunto *", "subject", d.subject, "text", 'required maxlength="180"')}${selectField(
        "Tipo de envio",
        "kind",
        [
          ["once", "Único"],
          ["recurring", "Recorrente"],
        ],
        d.kind,
      )}<div id="email-recurrence-fields">${selectField("Frequência de envio", "frequency", Object.entries(mailingFrequency), d.frequency || "weekly")}<div id="email-month-week-field">${selectField("Ocorrência no mês", "monthWeek", Object.entries(emailMonthWeeks), d.monthWeek ?? 1)}</div><div id="email-weekday-field">${selectField(
        "Dia da semana",
        "weekday",
        emailWeekdays.map((name, i) => [i, name]),
        d.weekday ?? new Date(d.startAt || d.anchorAt || Date.now()).getDay(),
      )}</div>${field("Encerrar em (opcional)", "endDate", d.endDate || "", "date", `min="${D.today()}"`)}<small>Diária: todos os dias. Semanal: a cada semana. Mensal: na ocorrência e dia da semana escolhidos, uma vez por mês.</small></div><div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" rows="10" required maxlength="10000">${esc(d.body)}</textarea></div><p class="recipient-help">Envios únicos podem ser imediatos ou agendados. Recorrências permitem frequência diária, semanal ou mensal.</p></div><section class="email-recipients" aria-label="Selecionar destinatários"><h3>Quem vai receber?</h3><div class="search recipient-search">${icon("search")}<input id="email-recipient-search" type="search" placeholder="Buscar nome ou e-mail…" aria-label="Buscar destinatários"></div><div class="email-recipient-filters">${selectField(
        "Vínculo",
        "recipientLink",
        [
          ["leads", "Potenciais doadores"],
          ["donors", "Doadores"],
        ],
        "",
        "Todos os contatos",
      )}${selectField(
        "Lista de contatos",
        "recipientList",
        state.lists.map((l) => [l.id, l.name]),
        "",
        "Todas as listas",
      )}${selectField("Origem", "recipientOrigin", D.ORIGINS, "", "Todas as origens")}</div><div class="recipient-select-all"><label><input id="email-select-all" type="checkbox" data-action="email-select-all"> Selecionar todos do filtro</label><small id="email-filter-count"></small></div><div id="email-recipient-list" class="check-list recipient-list"></div><div class="recipient-summary"><span id="email-selected-count" aria-live="polite"></span>${button("Limpar", "email-clear", "", "quiet small")}</div><p class="recipient-help">Descadastrados e contatos sem e-mail válido ficam indisponíveis. Alterar filtros preserva a seleção.</p></section></div>`,
      (data) => {
        cleanContactSelection();
        if (!selectedContacts.size)
          throw Error("Selecione pelo menos um destinatário.");
        emailScheduleForm(
          { ...d, ...data, contacts: [...selectedContacts] },
          id,
        );
      },
      "Continuar",
      true,
    );
    const toggleRecurrence = () => {
      const recurring = $f("[name=kind]").value === "recurring";
      $f("#email-recurrence-fields").hidden = !recurring;
      $f("[name=frequency]").disabled = !recurring;
      $f("[name=endDate]").disabled = !recurring;
      const frequency = $f("[name=frequency]").value,
        withDay = recurring && ["weekly", "monthly"].includes(frequency),
        monthly = recurring && frequency === "monthly";
      $f("#email-weekday-field").hidden = !withDay;
      $f("[name=weekday]").disabled = !withDay;
      $f("#email-month-week-field").hidden = !monthly;
      $f("[name=monthWeek]").disabled = !monthly;
    };
    $f("[name=kind]").onchange = toggleRecurrence;
    $f("[name=frequency]").onchange = toggleRecurrence;
    toggleRecurrence();
    $f("#email-recipient-search").on("input", updateEmailRecipients);
    $$(".email-recipient-filters select", $("#modal")).forEach(
      (el) => (el.onchange = updateEmailRecipients),
    );
    updateEmailRecipients();
  }
  function localDateTime(iso) {
    const d = new Date(iso);
    return (
      D.month(d) +
      "-" +
      String(d.getDate()).padStart(2, "0") +
      "T" +
      String(d.getHours()).padStart(2, "0") +
      ":" +
      String(d.getMinutes()).padStart(2, "0")
    );
  }
  function emailScheduleForm(d, id) {
    const future = d.startAt && Date.parse(d.startAt) > Date.now();
    formModal(
      "Quando enviar?",
      `<div class="step-label">2 de 2 · Agendamento</div><p class="notice green">${esc(d.subject)} · ${d.contacts.length} destinatários · ${d.kind === "recurring" ? "Recorrente" : "Único"}</p>${selectField(
        d.kind === "recurring" ? "Primeiro envio" : "Enviar",
        "delivery",
        [
          ["immediate", "Após revisar e confirmar"],
          ["scheduled", "Na data e hora escolhidas"],
        ],
        future ? "scheduled" : d.delivery || "immediate",
      )}${field("Data e hora do envio", "startAt", future ? localDateTime(d.startAt) : localDateTime(new Date(Date.now() + 3600000).toISOString()), "datetime-local", `min="${localDateTime(new Date().toISOString())}"`)}${d.kind === "recurring" ? `<p class="notice">Frequência: <b>${esc(mailingFrequency[d.frequency || "weekly"])}${d.weekday != null && ["weekly", "monthly"].includes(d.frequency) ? " · " + (d.frequency === "monthly" ? esc(emailMonthWeeks[d.monthWeek ?? 1]) + " " : "") + esc(emailWeekdays[d.weekday]) : ""}</b></p><p class="recipient-help">A recorrência usa o horário local deste navegador. Na frequência semanal, o primeiro envio será no dia escolhido, a partir da confirmação ou da data agendada, mantendo o horário. Na frequência mensal, escolha a ocorrência do dia da semana, como primeira segunda-feira ou última sexta-feira. Sem data de término, os envios continuam até pausar ou cancelar.</p>` : ""}${button("Voltar à mensagem", "email-compose-back-local", "", "quiet")}`,
      (data) => {
        const scheduled = data.delivery === "scheduled";
        if (
          scheduled &&
          (!data.startAt ||
            !Number.isFinite(Date.parse(data.startAt)) ||
            Date.parse(data.startAt) <= Date.now())
        )
          throw Error("Escolha uma data e hora futuras.");
        const m = D.saveMailing(
          state,
          user,
          {
            ...d,
            ...data,
            startAt: scheduled ? new Date(data.startAt).toISOString() : "",
          },
          id,
        );
        save();
        emailReview(m.id);
      },
      "Salvar e revisar",
    );
    const toggle = () => {
      const input = $f("[name=startAt]"),
        scheduled = $f("[name=delivery]").value === "scheduled";
      input.closest(".field").hidden = !scheduled;
      input.disabled = !scheduled;
      input.required = scheduled;
    };
    $f("[name=delivery]").onchange = toggle;
    toggle();
    $f("[data-action=email-compose-back-local]").onclick = (e) => {
      e.stopPropagation();
      const values = Object.fromEntries(runtime.formEntries($("#modal-form")));
      emailComposeForm(
        {
          ...d,
          ...values,
          startAt:
            values.delivery === "scheduled" && values.startAt
              ? new Date(values.startAt).toISOString()
              : "",
        },
        id,
      );
    };
  }
  function emailReview(id) {
    const m = state.mailings.find((m) => m.id === id);
    if (!m) throw Error("E-mail não encontrado.");
    const first = D.firstMailingAt(m);
    const targets = m.contacts.map((id) => {
        const c = state.contacts.find((c) => c.id === id);
        return { c, block: D.mailingBlock(c, m) };
      }),
      blocked = targets.filter((t) => t.block).length;
    modal(
      "Revisar e-mail",
      `<p class="notice green">${esc(emailTiming(m))} · ${m.contacts.length - blocked} elegíveis · ${blocked} bloqueados</p><h3>${esc(m.subject)}</h3><div class="campaign-preview">${esc(m.body)}</div><p class="email-review-timing">${m.status === "paused" && m.activated && m.kind === "recurring" ? "Ao retomar, o próximo horário futuro da programação original será usado." : first.getTime() > Date.now() ? "Primeiro envio: " + date(first.toISOString()) + " às " + first.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "Primeiro envio após confirmar."}${m.endDate ? " Término: " + date(m.endDate) + "." : ""}</p><div class="review-recipient-list">${targets.map(({ c, block }) => `<div class="review-recipient"><b>${esc(c?.name || "Contato removido")}</b><small>${esc(c?.email || "Sem e-mail")} ${block ? " · " + esc(block) : ""}</small></div>`).join("")}</div><p class="notice">Envio simulado. A elegibilidade de cada destinatário é conferida em cada execução. ${m.kind === "recurring" ? "Contatos fora da cadência ou doadores suspensos não recebem recorrências." : ""}</p>`,
      button("Fechar", "close") +
        button("Editar", "email-edit", id, "secondary") +
        button(
          m.status === "paused" ? "Confirmar retomada" : "Confirmar e ativar",
          "email-activate-local",
          "",
          "",
          "check",
        ),
      true,
    );
    $f("[data-action=email-activate-local]").onclick = (e) => {
      e.stopPropagation();
      const b = e.currentTarget;
      b.disabled = true;
      try {
        activeUser();
        D.setMailingStatus(state, user, id, "active");
        save();
        selectedContacts.clear();
        closeModal();
        emailTab = "messages";
        currentMessageHistoryReqId++;
        currentMessageDetailReqId++;
        currentOccurrenceAuditReqId++;
        if (page !== "emails") navigate("emails");
        else render();
        toast("E-mail ativado. Os envios do sistema são simulados.");
      } catch (err) {
        b.disabled = false;
        toast(err.message, "error");
      }
    };
  }
  function emailCancel(id) {
    const m = state.mailings.find((m) => m.id === id);
    modal(
      "Cancelar os próximos envios?",
      `<p>${esc(m.subject)}</p><p>O histórico será preservado. Para programar novamente, será necessário editar e revisar uma nova versão.</p>`,
      button("Voltar", "close") +
        button("Confirmar cancelamento", "email-cancel-local"),
    );
    $f("[data-action=email-cancel-local]").onclick = (e) => {
      e.stopPropagation();
      try {
        activeUser();
        D.setMailingStatus(state, user, id, "cancelled");
        save();
        closeModal();
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }
  function emailMailingDetail(id) {
    const m = state.mailings.find((m) => m.id === id),
      runs = state.mailingRuns.filter((r) => r.mailingId === id);
    modal(
      "Detalhes do e-mail",
      `<h3>${esc(m.subject)}</h3><p>${badge(mailingStatus[m.status])} ${esc(emailTiming(m))}</p><div class="campaign-preview">${esc(m.body)}</div><p>Versão ${m.version} · Configurado por ${esc(m.updatedByName)} · ${m.contacts.length} destinatários selecionados.</p><p>Próximo envio: ${m.nextAt ? date(m.nextAt) + " · " + time(m.nextAt) : "—"}${m.endDate ? " · Término " + date(m.endDate) : ""}</p><h3>Execuções</h3>${runs.map((r) => `<div class="list-row"><div><p>${time(r.at)} · ${badge(automationStatus[r.status])}</p><small>Versão ${r.version} · ${r.results.filter((x) => x.status === "simulated").length} simulados · ${r.results.filter((x) => x.status === "blocked").length} bloqueados</small></div>${button("Ver execução", "email-run", r.id, "quiet small")}</div>`).join("") || empty("Ainda não houve execução.")}`,
      button("Fechar", "close") +
        (m.status === "active"
          ? button(
              "Simular próximo envio agora",
              "email-simulate",
              id,
              "secondary",
              "mail",
            )
          : ""),
      true,
    );
  }
  function emailRunDetail(id) {
    const r = state.mailingRuns.find((r) => r.id === id);
    if (!r) throw Error("Execução não encontrada.");
    modal(
      "Execução de e-mail",
      `<h3>${esc(r.subject)}</h3><p>${badge(automationStatus[r.status])} · ${time(r.at)} · Sistema</p><small>Versão ${r.version} · Configurado por ${esc(r.configuredBy)} · Previsto para ${date(r.dueAt)} ${time(r.dueAt)}</small><div class="campaign-preview">${esc(r.body)}</div>${r.skipped ? `<p class="notice">${r.skipped} períodos anteriores foram ignorados para evitar envios acumulados.</p>` : ""}<div class="review-recipient-list">${r.results.map((x) => `<div class="review-recipient"><b>${esc(x.name)}</b><small>${esc(x.recipient)} · ${esc(automationStatus[x.status])}</small><small>${esc(x.detail)}</small></div>`).join("")}</div>`,
      button("Fechar", "close"),
      true,
    );
  }
  function localEmailHistoryHTML() {
    const entries = [
      ...state.mailingRuns.map((r) => ({
        subject: r.subject,
        at: r.at,
        type: r.kind === "once" ? "Único" : "Recorrente",
        status: r.status,
        detail:
          r.results.filter((x) => x.status === "simulated").length +
          " simulados · " +
          r.results.filter((x) => x.status === "blocked").length +
          " bloqueados",
        action: "email-run",
        id: r.id,
      })),
      ...state.automationRuns.map((r) => ({
        subject: r.rule.name,
        at: r.updatedAt || r.scheduledAt,
        type: "Automação",
        status: r.status,
        detail: r.contactName + " · " + (r.recipient || "Sem e-mail"),
        action: "automation-run",
        id: r.id,
      })),
      ...state.receiptSends.map((r) => ({
        subject: r.subject,
        at: r.at,
        type: "Recibo",
        status: r.status,
        detail: r.recipient,
        action: "receipt",
        id: r.paymentId,
      })),
      ...state.campaigns
        .filter((c) => !c.mailingRunId && !c.automationRunId)
        .map((c) => ({
          subject: c.subject,
          at: c.at,
          type: "Envio manual anterior",
          status: "simulated",
          detail: c.contacts.length + " destinatários",
          action: "campaign-detail",
          id: c.id,
        })),
    ]
      .filter(
        (r) =>
          (!filters.q ||
            (r.subject + " " + r.detail)
              .toLocaleLowerCase("pt-BR")
              .includes(filters.q.toLocaleLowerCase("pt-BR"))) &&
          (!filters.status || r.status === filters.status),
      )
      .sort((a, b) => b.at.localeCompare(a.at));
    return `<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar histórico de e-mails" placeholder="Buscar mensagem ou destinatário…" value="${esc(filters.q)}"></div>${select("status", Object.entries(automationStatus), filters.status, "Todos os resultados")}</div><section class="panel">${entries.length ? `<div class="table-wrap"><table><thead><tr><th>Mensagem / regra</th><th>Tipo</th><th>Data</th><th>Resultado</th><th></th></tr></thead><tbody>${entries.map((r) => `<tr><td>${esc(r.subject)}<small class="automation-meta">${esc(r.detail)}</small></td><td>${r.type}</td><td>${time(r.at)}</td><td>${badge(automationStatus[r.status], r.status === "blocked" || r.status === "failed" ? "red" : "")}</td><td>${button("Detalhes", r.action, r.id, "quiet small")}</td></tr>`).join("")}</tbody></table></div>` : empty("Nenhum registro de e-mail encontrado.")}</section>`;
  }
  function emailHistoryHTML() {
    if (messageHistoryDemoMode || typeof fetch !== "function") {
      return localEmailHistoryHTML();
    }

    const totals = messageHistoryTotals || {
      total: 0,
      pendente: 0,
      aceito: 0,
      entregue: 0,
      bloqueado: 0,
      falha: 0,
    };
    const pagination = messageHistoryPagination || {
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
    };
    const items = messageHistoryItems || [];
    const hasActiveFilter = Boolean(
      filters.q ||
      messageHistoryFilters.origin ||
      messageHistoryFilters.channel ||
      messageHistoryFilters.status ||
      messageHistoryFilters.dateFrom ||
      messageHistoryFilters.dateTo,
    );
    const originOptions = [
      ["campanha", "Campanhas"],
      ["automacao", "Réguas automáticas"],
      ["recibo", "Recibos"],
      ["manual", "Envios manuais"],
    ];
    const channelOptions = [["email", "E-mail"]];
    const statusOptions = [
      ["pendente", "Pendente"],
      ["aceito", "Aceito"],
      ["entregue", "Entregue"],
      ["bloqueado", "Bloqueado"],
      ["falha", "Falha"],
    ];
    const statusTone = (status) =>
      status === "falha" || status === "bloqueado"
        ? "red"
        : status === "pendente" || status === "aceito"
          ? "gold"
          : "";
    const senderCaption = messageHistorySender
      ? ` · Remetente padrão: ${esc(messageHistorySender.name)}${messageHistorySender.email ? " (" + esc(messageHistorySender.email) + ")" : ""}`
      : "";

    const metricsHTML = `<div class="metrics message-history-metrics" aria-label="Totalizadores de entrega">
      ${metric("Total consolidado", totals.total, "Envios no recorte filtrado", "mail")}
      ${metric("Entregues", totals.entregue, "Confirmados pelo provedor", "check")}
      ${metric("Aceitos", totals.aceito, "Em processamento no provedor", "clock", true)}
      ${metric("Pendentes", totals.pendente, "Aguardando disparo", "clock", true)}
      ${metric("Bloqueados", totals.bloqueado, "Opt-out ou inelegível", "shield", true)}
      ${metric("Falhas", totals.falha, "Erros ou bounces", "close", true)}
    </div>`;

    const filtersBarHTML = `<div class="filters">
      <div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar histórico consolidado de mensagens" placeholder="Buscar assunto, destinatário ou código…" value="${esc(filters.q)}"></div>
      ${select("historyOrigin", originOptions, messageHistoryFilters.origin, "Todas as origens")}
      ${select("historyChannel", channelOptions, messageHistoryFilters.channel, "Todos os canais")}
      ${select("historyStatus", statusOptions, messageHistoryFilters.status, "Todas as situações")}
      <input type="date" name="historyDateFrom" value="${esc(messageHistoryFilters.dateFrom)}" aria-label="Data inicial">
      <input type="date" name="historyDateTo" value="${esc(messageHistoryFilters.dateTo)}" aria-label="Data final">
      ${hasActiveFilter ? button("Limpar filtros", "clear-message-history", "", "quiet") : ""}
    </div>
    <p class="muted message-history-note">Histórico operacional consolidado de campanhas, réguas automáticas, recibos e envios manuais. Mensagens de recuperação de senha são excluídas por segurança${senderCaption}.</p>`;

    let bodyHTML = "";
    if (messageHistoryError) {
      bodyHTML = `<div class="notice red" role="alert" style="margin:20px;display:flex;align-items:center;justify-content:space-between"><span><strong>Erro ao carregar histórico:</strong> ${esc(messageHistoryError)}</span>${button("Tentar novamente", "retry-message-history", "", "secondary small")}</div>`;
    } else if (messageHistoryLoading && messageHistoryItems === null) {
      bodyHTML = `<div class="contacts-loading" aria-live="polite" style="padding:48px;text-align:center"><div class="empty">${icon("clock")}Carregando histórico consolidado de envios…</div></div>`;
    } else if (!items.length) {
      bodyHTML = empty(
        hasActiveFilter
          ? "Nenhum envio encontrado para os filtros informados."
          : "Nenhum envio operacional registrado até o momento.",
      );
    } else {
      const rowsHTML = items
        .map((item) => {
          const recipient = item.recipientName
            ? `${item.recipientName} · ${item.recipientEmail}`
            : item.recipientEmail;
          const sender = `${item.senderName}${item.senderEmail ? " (" + item.senderEmail + ")" : ""}`;
          return `<tr>
            <td>${time(item.sentAt)}${item.deliveredAt ? `<small class="automation-meta">Entregue: ${time(item.deliveredAt)}</small>` : ""}</td>
            <td>${badge(item.channelLabel, "gray")}</td>
            <td><strong>${esc(item.subject)}</strong><small class="automation-meta">${esc(recipient)}</small></td>
            <td><strong>${esc(item.originLabel)}</strong>${item.originDetail ? ` · <span class="muted">${esc(item.originDetail)}</span>` : ""}<small class="automation-meta">Remetente: ${esc(sender)} · Solicitado por ${esc(item.requestedByName)}</small></td>
            <td>${badge(item.statusLabel, statusTone(item.status))}<small class="automation-meta">${item.totalAttempts} ${item.totalAttempts === 1 ? "tentativa" : "tentativas"}</small></td>
            <td><div class="flex">${item.occurrenceId ? button("Auditar ocorrência", "occurrence-audit", item.occurrenceId, "secondary small") : ""}${button("Detalhes", "message-history-detail", item.id, "quiet small")}</div></td>
          </tr>`;
        })
        .join("");

      bodyHTML = `<div class="table-wrap"><table><thead><tr><th>Data/hora</th><th>Canal</th><th>Assunto / Destinatário</th><th>Remetente / Origem</th><th>Entrega</th><th></th></tr></thead><tbody>${rowsHTML}</tbody></table></div>
      <div class="flex between" style="padding:16px 22px;border-top:1px solid var(--line)">
        <small>${pagination.total} ${pagination.total === 1 ? "envio" : "envios"} · Página ${pagination.page} de ${pagination.totalPages}</small>
        <div class="flex">
          <button class="btn secondary small" data-action="message-history-prev" ${pagination.page <= 1 ? "disabled" : ""}>Anterior</button>
          <button class="btn secondary small" data-action="message-history-next" ${pagination.page >= pagination.totalPages ? "disabled" : ""}>Próxima</button>
        </div>
      </div>`;
    }

    return `${metricsHTML}${filtersBarHTML}<section class="panel">${bodyHTML}</section>`;
  }
  const automationRuleStatusLabels = {
    rascunho: "Rascunho",
    ativa: "Ativa",
    pausada: "Pausada",
  };
  const automationEventLabels = {
    cadastro: "Cadastro",
    entrada_etapa: "Entrada em Etapa",
    contribuicao: "Contribuição",
  };
  const automationExecutionLabels = {
    agendada: "Agendada",
    processando: "Processando",
    enviada: "Enviada",
    bloqueada: "Bloqueada",
    cancelada: "Cancelada",
    falha: "Falha",
  };
  function serverAutomationDelay(minutes) {
    if (!minutes) return "Envio imediato";
    if (minutes % 1440 === 0)
      return `Após ${minutes / 1440} ${minutes === 1440 ? "dia" : "dias"}`;
    if (minutes % 60 === 0)
      return `Após ${minutes / 60} ${minutes === 60 ? "hora" : "horas"}`;
    return `Após ${minutes} ${minutes === 1 ? "minuto" : "minutos"}`;
  }
  function serverAutomationConditions(r) {
    return [
      r.originName || "Todas as origens",
      r.classification
        ? r.classification === "inbound"
          ? "Inbound"
          : "Outbound"
        : "Inbound e Outbound",
      r.event === "entrada_etapa" ? r.stageName || "Todas as etapas" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  function serverAutomationSummary(r) {
    const e = r.executions || { total: 0, byStatus: {} };
    if (!e.total) return "Nenhuma execução registrada.";
    const parts = Object.entries(automationExecutionLabels)
      .filter(([status]) => e.byStatus?.[status])
      .map(
        ([status, label]) =>
          `${e.byStatus[status]} ${label.toLocaleLowerCase("pt-BR")}${e.byStatus[status] > 1 && status !== "processando" ? "s" : ""}`,
      );
    return `${e.total} ${e.total === 1 ? "execução" : "execuções"}: ${parts.join(" · ")}${e.lastExecutionAt ? ` · Última em ${time(e.lastExecutionAt)}` : ""}`;
  }
  function serverAutomationRulesHTML() {
    const rules = serverAutomationRules || [];
    const tone = { rascunho: "gold", ativa: "", pausada: "gray" };
    const cards = rules
      .map(
        (r) =>
          `<article class="panel automation-rule"><div class="flex between"><h2>${esc(r.name)}</h2>${badge(automationRuleStatusLabels[r.status] || r.status, tone[r.status] ?? "gray")}</div><p>${esc(r.eventLabel || automationEventLabels[r.event] || r.event)}</p><small>${esc(serverAutomationConditions(r))}<br>${esc(serverAutomationDelay(r.delayMinutes))}</small><p class="automation-subject">${esc(r.subject)}</p><small>Versão ${r.version} · Atualizada por ${esc(r.updatedByName || "—")} · ${time(r.updatedAt)}${r.status === "ativa" && r.activatedAt ? ` · Ativada em ${time(r.activatedAt)}` : ""}</small><small class="automation-meta">${esc(serverAutomationSummary(r))}</small><footer class="flex">${button("Editar", "automation-rule-edit", r.id, "secondary small", "edit")}${r.status === "ativa" ? button("Pausar", "automation-rule-pause", r.id, "quiet small") : button("Revisar e ativar", "automation-rule-review", r.id, "small")}${button("Histórico", "automation-rule-detail", r.id, "quiet small")}${r.status === "rascunho" && !r.executions?.total ? button("Excluir", "automation-rule-delete", r.id, "quiet small") : ""}</footer></article>`,
      )
      .join("");
    return `<div class="email-section-heading"><div><h2>Mensagens por evento</h2><p>Cadastro, entrada em etapa e contribuição registrada.</p></div>${button("Nova automação", "automation-rule-new", "", "secondary", "plus")}</div><p class="notice">Regras novas ou editadas ficam em rascunho até a ativação explícita. A ativação vale somente para novos eventos (sem efeito retroativo); editar ou pausar cancela envios ainda agendados.</p>${intakeRulesHTML()}<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar regras de automação" placeholder="Buscar pelo nome ou assunto…" value="${esc(filters.q)}"></div>${select("automationEvent", Object.entries(automationEventLabels), automationRuleFilters.event, "Todos os eventos")}${select("automationStatus", Object.entries(automationRuleStatusLabels), automationRuleFilters.status, "Todas as situações")}</div>${automationRulesError ? `<div class="notice red" role="alert">${esc(automationRulesError)} ${button("Tentar novamente", "retry-automation-rules", "", "secondary small")}</div>` : ""}${automationRulesLoading && serverAutomationRules === null ? '<p class="muted" role="status">Carregando regras…</p>' : rules.length ? `<div class="lists-grid automation-rules">${cards}</div>` : automationRulesError ? "" : empty("Nenhuma regra encontrada. Crie uma automação para o evento desejado.")}`;
  }
  async function serverAutomationRuleForm(id = "") {
    const rule = id ? serverAutomationRuleById(id) : null;
    if (id && !rule) throw Error("Regra não encontrada. Atualize a lista.");
    const view = automationRuleViewSeq,
      modalSeq = automationRuleModalSeq;
    const options = await loadAutomationRuleOptions();
    if (!options || automationRuleStale(view, modalSeq)) return;
    const r = rule || {
      name: "",
      event: "cadastro",
      originId: null,
      classification: "inbound",
      stageId: null,
      delayMinutes: 0,
      subject: "",
      body: "",
    };
    const unit =
      r.delayMinutes && r.delayMinutes % 1440 === 0
        ? 1440
        : r.delayMinutes && r.delayMinutes % 60 === 0
          ? 60
          : 1;
    formModal(
      id ? "Editar automação" : "Nova automação",
      `${field("Nome *", "name", r.name, "text", 'required maxlength="180"')}${selectField(
        "Disparar quando *",
        "event",
        options.events.map((e) => [e.id, e.label]),
        r.event,
      )}${selectField(
        "Origem",
        "originId",
        options.origins.map((o) => [o.id, o.name]),
        r.originId || "",
        "Todas as origens",
      )}${selectField(
        "Classificação",
        "classification",
        [
          ["inbound", "Inbound"],
          ["outbound", "Outbound"],
        ],
        r.classification || "",
        "Inbound e Outbound",
      )}${selectField(
        "Etapa",
        "stageId",
        options.stages.map((st) => [st.id, st.name]),
        r.stageId || "",
        "Todas as etapas",
      )}<div class="form-grid">${field("Enviar após (0 = imediato)", "delay", r.delayMinutes / unit, "number", 'required min="0" max="525600" step="1"')}${selectField(
        "Unidade",
        "unit",
        [
          [1, "Minutos"],
          [60, "Horas"],
          [1440, "Dias"],
        ],
        unit,
      )}</div>${field("Assunto *", "subject", r.subject, "text", 'required maxlength="180"')}<div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" required maxlength="20000" rows="6">${esc(r.body)}</textarea><small class="field-error" id="err-body" role="alert"></small></div>`,
      async (d) => {
        const delayMinutes = Number(d.delay) * Number(d.unit);
        const payload = {
          name: d.name,
          event: d.event,
          originId: d.originId || null,
          // Select desabilitado não entra no FormData: usa a classificação fixa.
          classification:
            options.origins.find((o) => o.id === d.originId)
              ?.fixedClassification ||
            d.classification ||
            null,
          stageId: d.event === "entrada_etapa" ? d.stageId || null : null,
          delayMinutes,
          subject: d.subject,
          body: d.body,
          ...(rule ? { expectedVersion: rule.version } : {}),
        };
        const res = await fetch(
          rule ? `/api/automation-rules/${rule.id}` : "/api/automation-rules",
          {
            method: rule ? "PATCH" : "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": generateIdempotencyKey(),
            },
            body: JSON.stringify(payload),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!user) return;
        if (res.status === 401) {
          closeModal();
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        // Formulário fechado ou tela trocada durante o envio: só recarrega.
        if (automationRuleStale(view, openedSeq)) {
          if (res.ok && !automationRuleStale(view))
            fetchServerAutomationRules();
          return;
        }
        if (!res.ok) {
          const fieldByCode = {
            INVALID_EVENT: "event",
            INVALID_ORIGIN: "originId",
            INVALID_CLASSIFICATION: "classification",
            INVALID_STAGE: "stageId",
            INVALID_DELAY: "delay",
          };
          const err = Error(
            data.error || "Não foi possível salvar a regra de automação.",
          );
          if (fieldByCode[data.code]) err.field = fieldByCode[data.code];
          if (data.code === "VERSION_CONFLICT") fetchServerAutomationRules();
          throw err;
        }
        closeModal();
        toast(
          rule
            ? data.returnedToDraft
              ? "Regra atualizada e devolvida a rascunho para nova ativação."
              : "Regra atualizada."
            : "Regra criada em rascunho.",
        );
        await fetchServerAutomationRules();
      },
      "Salvar regra",
    );
    // Sequência do modal deste formulário; muda se ele for fechado.
    const openedSeq = automationRuleModalSeq;
    const update = () => {
      const event = $f("[name=event]").value,
        stage = $f("[name=stageId]"),
        classification = $f("[name=classification]"),
        origin = options.origins.find(
          (o) => o.id === $f("[name=originId]").value,
        );
      stage.disabled = event !== "entrada_etapa";
      stage.closest(".field").hidden = event !== "entrada_etapa";
      classification.disabled = Boolean(origin?.fixedClassification);
      if (origin?.fixedClassification)
        classification.value = origin.fixedClassification;
    };
    $f("[name=event]").onchange = update;
    $f("[name=originId]").onchange = update;
    update();
  }
  async function serverAutomationRuleDetail(id) {
    const view = automationRuleViewSeq,
      modalSeq = automationRuleModalSeq;
    const res = await fetch(`/api/automation-rules/${id}`, {
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (automationRuleStale(view, modalSeq)) return;
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return;
    }
    if (!res.ok) {
      toast(data.error || "Não foi possível carregar a regra.", "error");
      if (res.status === 404) fetchServerAutomationRules();
      return;
    }
    const r = data.rule;
    const rows = data.recentExecutions
      .map(
        (e) =>
          `<tr><td>${esc(e.contactName)}</td><td>v${e.ruleVersion}</td><td>${badge(automationExecutionLabels[e.status] || e.status, ["bloqueada", "falha"].includes(e.status) ? "red" : e.status === "enviada" ? "" : "gray")}${e.reason ? `<small class="automation-meta">${esc(e.reason)}</small>` : ""}</td><td>${time(e.executedAt || e.scheduledFor)}</td></tr>`,
      )
      .join("");
    modal(
      esc(r.name),
      `<p>${badge(automationRuleStatusLabels[r.status] || r.status, r.status === "ativa" ? "" : r.status === "rascunho" ? "gold" : "gray")} ${esc(r.eventLabel)}</p><p class="notice">${esc(serverAutomationConditions(r))}<br>${esc(serverAutomationDelay(r.delayMinutes))}</p><h3 class="automation-subject">${esc(r.subject)}</h3><div class="campaign-preview">${esc(r.body)}</div><p class="automation-meta">Versão ${r.version} · Atualizada por ${esc(r.updatedByName || "—")} · ${time(r.updatedAt)}${r.activatedAt ? ` · Ativada em ${time(r.activatedAt)}` : ""}${r.pausedAt ? ` · Pausada em ${time(r.pausedAt)}` : ""}</p><h3>Histórico de execuções</h3><p class="automation-meta">${esc(serverAutomationSummary(r))}</p>${rows ? `<div class="table-wrap"><table><thead><tr><th>Contato</th><th>Versão</th><th>Situação</th><th>Data</th></tr></thead><tbody>${rows}</tbody></table></div>` : empty("Nenhuma execução registrada para esta regra.")}`,
      button("Fechar", "close"),
    );
  }
  function serverAutomationRuleReview(id) {
    const r = serverAutomationRuleById(id);
    if (!r) throw Error("Regra não encontrada. Atualize a lista.");
    modal(
      "Revisar e ativar automação",
      `<p>${badge(automationRuleStatusLabels[r.status] || r.status, r.status === "rascunho" ? "gold" : "gray")} <strong>${esc(r.name)}</strong></p><p>${esc(r.eventLabel || automationEventLabels[r.event] || r.event)} · ${esc(serverAutomationConditions(r))}<br>${esc(serverAutomationDelay(r.delayMinutes))}</p><h3 class="automation-subject">${esc(r.subject)}</h3><div class="campaign-preview">${esc(r.body)}</div><p class="notice">A ativação vale somente para novos eventos ocorridos após a confirmação. Contatos legados e eventos anteriores nunca recebem disparo retroativo. Saída da cadência e descadastro cancelam disparos pendentes automaticamente.</p>`,
      button("Voltar", "close") +
        button("Confirmar ativação", "automation-rule-activate-confirm", id),
    );
  }
  function serverAutomationRulePause(id) {
    const r = serverAutomationRuleById(id);
    if (!r) throw Error("Regra não encontrada. Atualize a lista.");
    modal(
      "Pausar automação?",
      `<p><strong>${esc(r.name)}</strong></p><p class="notice">Pausar interrompe novos disparos e cancela automaticamente todos os envios ainda agendados desta regra.</p>`,
      button("Voltar", "close") +
        button("Confirmar pausa", "automation-rule-pause-confirm", id),
    );
  }
  async function changeServerAutomationRuleStatus(id, targetStatus) {
    const r = serverAutomationRuleById(id);
    if (!r) throw Error("Regra não encontrada. Atualize a lista.");
    closeModal();
    const view = automationRuleViewSeq;
    const res = await fetch(`/api/automation-rules/${r.id}/status`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": generateIdempotencyKey(),
      },
      body: JSON.stringify({
        status: targetStatus,
        expectedVersion: r.version,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (automationRuleStale(view)) return;
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return;
    }
    if (!res.ok) {
      toast(
        data.error || "Não foi possível alterar o status da regra.",
        "error",
      );
      if (data.code === "VERSION_CONFLICT" || res.status === 404)
        await fetchServerAutomationRules();
      return;
    }
    toast(
      targetStatus === "ativa"
        ? "Regra ativada somente para novos eventos a partir de agora."
        : data.cancelledExecutions
          ? `Regra pausada. ${data.cancelledExecutions} ${data.cancelledExecutions === 1 ? "envio agendado cancelado" : "envios agendados cancelados"}.`
          : "Regra pausada.",
    );
    await fetchServerAutomationRules();
  }
  function serverAutomationRuleDelete(id) {
    const r = serverAutomationRuleById(id);
    if (!r) throw Error("Regra não encontrada. Atualize a lista.");
    modal(
      "Excluir regra em rascunho?",
      `<p><strong>${esc(r.name)}</strong></p><p>A regra nunca gerou execuções e será removida do catálogo.</p>`,
      button("Voltar", "close") +
        button("Excluir regra", "automation-rule-delete-confirm", id),
    );
  }
  async function confirmServerAutomationRuleDelete(id) {
    closeModal();
    const view = automationRuleViewSeq;
    const res = await fetch(`/api/automation-rules/${id}`, {
      method: "DELETE",
    });
    const data = await res.json().catch(() => ({}));
    if (automationRuleStale(view)) return;
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      return;
    }
    toast(
      res.ok ? "Regra excluída." : data.error || "Não foi possível excluir.",
      res.ok ? undefined : "error",
    );
    await fetchServerAutomationRules();
  }
  function emailAutomationsSection() {
    if (automationRulesOnServer()) return serverAutomationRulesHTML();
    D.ensureAutomations(state);
    const rules = state.automations,
      runs = state.automationRuns.filter(
        (r) =>
          (!filters.status || r.status === filters.status) &&
          (!filters.q ||
            [r.contactName, r.recipient, r.rule.name].some((v) =>
              String(v || "")
                .toLocaleLowerCase("pt-BR")
                .includes(filters.q.toLocaleLowerCase("pt-BR")),
            )),
      );
    return `<div class="email-section-heading"><div><h2>Mensagens por evento</h2><p>Cadastro, entrada em etapa e contribuição registrada.</p></div>${button("Nova automação", "automation-new", "", "secondary", "plus")}</div><p class="notice">Envios simulados. Regras novas ficam pausadas até a revisão. Agendamentos são processados enquanto o sistema está aberto ou ao reabrir.</p>${intakeRulesHTML()}<div class="lists-grid automation-rules">${rules.map((r) => `<article class="panel automation-rule"><div class="flex between"><h2>${esc(r.name)}</h2>${badge(r.active ? "Ativa" : "Pausada", r.active ? "" : "gray")}</div><p>${esc(D.AUTO_EVENTS[r.event])}</p><small>${esc(automationConditions(r))}<br>${automationTiming(r)}</small><p class="automation-subject">${esc(r.subject)}</p><small>Configurada por ${esc(r.updatedByName)} · ${time(r.updatedAt)}</small><footer class="flex">${button("Editar", "automation-edit", r.id, "secondary small", "edit")}${r.active ? button("Pausar", "automation-pause", r.id, "quiet small") : button("Revisar e ativar", "automation-review", r.id, "small")}</footer></article>`).join("")}</div><section class="panel automation-history"><div class="panel-header"><div><h2>Histórico de execuções</h2><p>Disparos, destinatários e resultados</p></div></div><div class="automation-filters">${filtersHTML(select("status", Object.entries(automationStatus), filters.status, "Todos os resultados"))}</div>${runs.length ? `<div class="table-wrap"><table><thead><tr><th>Regra / evento</th><th>Contato</th><th>Previsão</th><th>Resultado</th><th></th></tr></thead><tbody>${runs.map((r) => `<tr><td>${esc(r.rule.name)}<small class="automation-meta">${esc(D.AUTO_EVENTS[r.event.type])}</small></td><td>${esc(r.contactName)}<small class="automation-meta">${esc(r.recipient || "Sem e-mail")}</small></td><td>${time(r.dueAt)}</td><td>${badge(automationStatus[r.status], r.status === "failed" || r.status === "blocked" ? "red" : r.status === "simulated" ? "" : "gray")}</td><td>${button("Ver detalhes", "automation-run", r.id, "quiet small")}</td></tr>`).join("")}</tbody></table></div>` : empty("Nenhuma execução encontrada. Ative uma regra e registre um novo evento.")}</section>`;
  }
  function automationForm(id = "", draft = null) {
    D.ensureAutomations(state);
    const rule = draft ||
      state.automations.find((r) => r.id === id) || {
        name: "",
        event: "registered",
        origin: "",
        direction: "Inbound",
        stage: "",
        delayMinutes: 0,
        subject: "",
        body: "",
      };
    formModal(
      id ? "Editar automação" : "Nova automação",
      `<div class="step-label">1 de 2 · Disparo e condições</div>${field("Nome *", "name", rule.name, "text", 'required maxlength="120"')}${selectField("Disparar quando", "event", Object.entries(D.AUTO_EVENTS), rule.event)}${selectField("Origem", "origin", D.ORIGINS, rule.origin, "Todas as origens")}${selectField("Classificação", "direction", ["Inbound", "Outbound"], rule.direction, "Inbound e Outbound")}${selectField(
        "Etapa",
        "stage",
        D.STAGES.map((name, i) => [i, name]),
        rule.stage,
        "Todas as etapas",
      )}`,
      (d) => {
        automationMessageForm(id, {
          ...rule,
          ...d,
          direction:
            d.event === "registered" || ["Site", "Instagram"].includes(d.origin)
              ? "Inbound"
              : d.direction || "",
          stage:
            d.event === "stage" ? (d.stage === "" ? "" : Number(d.stage)) : "",
        });
      },
      "Continuar",
    );
    const update = () => {
      const event = $f("[name=event]").value,
        stage = $f("[name=stage]"),
        direction = $f("[name=direction]");
      stage.disabled = event !== "stage";
      stage.closest(".field").hidden = event !== "stage";
      direction.disabled =
        event === "registered" ||
        ["Site", "Instagram"].includes($f("[name=origin]").value);
      if (direction.disabled) direction.value = "Inbound";
    };
    $f("[name=event]").onchange = update;
    $f("[name=origin]").onchange = update;
    update();
  }
  function automationMessageForm(id, rule) {
    const unit =
      rule.delayMinutes && rule.delayMinutes % 1440 === 0
        ? 1440
        : rule.delayMinutes && rule.delayMinutes % 60 === 0
          ? 60
          : 1;
    formModal(
      "Mensagem da automação",
      `<div class="step-label">2 de 2 · Mensagem e prazo</div>${field("Assunto *", "subject", rule.subject, "text", 'required maxlength="180"')}<div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" required maxlength="10000" rows="6">${esc(rule.body)}</textarea><small>Variáveis: {{nome}}, {{origem}}, {{etapa}}${rule.event === "payment" ? ", {{valor}}, {{recibo}}" : ""}</small></div><div class="form-grid">${field("Enviar após (0 = imediato)", "delay", rule.delayMinutes / unit, "number", 'required min="0" max="525600" step="1"')}${selectField(
        "Unidade",
        "unit",
        [
          [1, "Minutos"],
          [60, "Horas"],
          [1440, "Dias"],
        ],
        unit,
      )}</div>${button("Voltar", "automation-back", "", "quiet")}`,
      (d) => {
        const saved = D.saveAutomation(
          state,
          user,
          {
            ...rule,
            subject: d.subject,
            body: d.body,
            delayMinutes: Number(d.delay) * Number(d.unit),
          },
          id,
        );
        save();
        closeModal();
        render();
        automationReview(saved.id);
      },
      "Salvar e revisar",
    );
    $f("[data-action=automation-back]").onclick = (e) => {
      e.stopPropagation();
      automationForm(id, {
        ...rule,
        subject: $f("[name=subject]").value,
        body: $f("[name=body]").value,
        delayMinutes:
          Number($f("[name=delay]").value) * Number($f("[name=unit]").value),
      });
    };
  }
  function automationReview(id) {
    const r = state.automations.find((r) => r.id === id);
    if (!r) throw Error("Automação não encontrada.");
    const previewContact = state.contacts.find(
      (c) =>
        (!r.origin || c.origin === r.origin) &&
        (r.stage === "" || c.stage === r.stage),
    );
    const payment =
      previewContact &&
      state.payments.find((p) => p.contactId === previewContact.id);
    const preview = previewContact
      ? D.renderAutomationMessage(
          state,
          r,
          { stage: previewContact.stage, paymentId: payment?.id },
          previewContact,
        )
      : { subject: r.subject, body: r.body };
    modal(
      "Revisar automação",
      `<h3>${esc(r.name)}</h3><p class="notice green">${esc(D.AUTO_EVENTS[r.event])}<br>${esc(automationConditions(r))}<br>${automationTiming(r)}</p><small>Prévia da mensagem</small><h3 class="automation-subject">${esc(preview.subject)}</h3><div class="campaign-preview">${esc(preview.body)}</div><p class="automation-meta">A ativação vale para novos eventos. Cadastros e contribuições anteriores não disparam mensagens retroativas.</p>`,
      button("Voltar", "close") +
        button("Ativar automação", "automation-activate", id, "", "check"),
    );
    $f("[data-action=automation-activate]").onclick = (e) => {
      e.stopPropagation();
      try {
        activeUser();
        D.setAutomationActive(state, user, id, true);
        save();
        closeModal();
        render();
        toast("Automação ativada para novos eventos.");
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }
  function automationRunDetail(id) {
    const r = state.automationRuns.find((r) => r.id === id);
    if (!r) throw Error("Execução não encontrada.");
    modal(
      "Execução de automação",
      `<h3>${esc(r.rule.name)}</h3><p class="automation-subject">${badge(automationStatus[r.status], r.status === "failed" || r.status === "blocked" ? "red" : "")}</p><dl class="details"><div><dt>Contato</dt><dd>${esc(r.contactName)}</dd></div><div><dt>Destinatário</dt><dd>${esc(r.recipient || "Sem e-mail")}</dd></div><div><dt>Evento</dt><dd>${esc(D.AUTO_EVENTS[r.event.type])} · ${time(r.event.at)}</dd></div><div><dt>Previsão</dt><dd>${time(r.dueAt)}</dd></div><div><dt>Configuração</dt><dd>${esc(r.rule.updatedByName)} · versão ${r.rule.version}</dd></div><div><dt>Execução</dt><dd>Sistema · ${r.attempts.length} tentativa(s)</dd></div></dl><p class="notice">${esc(r.detail)}</p><h3>${esc(r.subject || r.rule.subject)}</h3><div class="campaign-preview">${esc(r.body || r.rule.body)}</div><h3 class="automation-subject">Histórico</h3><div class="timeline">${r.transitions.map((t) => `<article class="event"><h3>${esc(automationStatus[t.status])}</h3><p>${esc(t.detail)}</p><small>${time(t.at)} · Sistema</small></article>`).join("")}</div>`,
      button("Fechar", "close") +
        (state.contacts.some((c) => c.id === r.contactId)
          ? button("Abrir ficha", "profile", r.contactId, "secondary")
          : "") +
        (r.status === "scheduled"
          ? button("Cancelar envio", "automation-cancel", id, "secondary") +
            button("Simular agora", "automation-now", id, "", "mail")
          : r.status === "failed"
            ? button("Tentar novamente", "automation-retry", id, "", "mail")
            : ""),
      true,
    );
  }
  function bindOriginDirection() {
    const origin = $f("[name=origin]"),
      direction = $f("[name=funnel]");
    const valid = (value) => ["Inbound", "Outbound"].includes(value);
    let lastManualFunnel = valid(direction.value) ? direction.value : "Inbound";
    let wasInboundOnly = false;
    const update = () => {
      const inboundOnly = D.inboundOnly(origin.value);
      if (!inboundOnly && !wasInboundOnly && valid(direction.value))
        lastManualFunnel = direction.value;
      direction.markup = ["Inbound", "Outbound"]
        .map((v) => `<option value="${v}">${v}</option>`)
        .join("");
      direction.value = inboundOnly ? "Inbound" : lastManualFunnel;
      direction.disabled = inboundOnly;
      wasInboundOnly = inboundOnly;
    };
    origin.onchange = update;
    direction.onchange = () => {
      if (!D.inboundOnly(origin.value) && valid(direction.value))
        lastManualFunnel = direction.value;
    };
    update();
  }
  function moveLossForm(id) {
    const c = findContactById(id);
    if (!D.outsideCadence(c))
      throw Error("Contato não está no funil de perdas.");
    const persisted = isServerLossContact(c);
    const minimum = persisted ? nextLossCivilDate() : D.today();
    formModal(
      "Mover etapa de perdas",
      `<p class="notice green">${esc(c.name)} · ${esc(c.cadenceExit.reason)}</p>${selectField(
        "Etapa de perdas",
        "lossStage",
        D.LOSS_STAGES.map((name, i) => [i, name]),
        D.lossStage(c),
      )}${field("Data da retomada *", "followUpDate", c.cadenceExit.followUpDate || minimum, "date", `min="${minimum}"`)}<div class="field"><label for="f-note">Observação da movimentação</label><textarea id="f-note" name="note" maxlength="2000"></textarea></div>`,
      (d) => {
        if (persisted) {
          const stage = Number(d.lossStage);
          if (
            stage === 2 &&
            (!D.validDate(d.followUpDate) ||
              d.followUpDate < nextLossCivilDate())
          ) {
            throw Error("Informe uma data de retomada posterior a hoje.");
          }
          return saveServerLoss(
            c,
            "move",
            { stage, note: d.note, followUpDate: d.followUpDate },
            "Etapa de perdas atualizada.",
          );
        }
        D.moveLoss(
          state,
          user,
          id,
          Number(d.lossStage),
          d.note,
          d.followUpDate,
        );
        save();
        closeModal();
        render();
        profile(id);
        toast("Etapa de perdas atualizada.");
      },
      "Salvar etapa",
    );
    const update = () => {
      const input = $f("[name=followUpDate]"),
        scheduled = $f("[name=lossStage]").value === "2";
      input.closest(".field").hidden = !scheduled;
      input.required = scheduled;
      input.disabled = !scheduled;
    };
    $f("[name=lossStage]").onchange = update;
    update();
  }
  function resumeCadenceForm(id) {
    const c = findContactById(id);
    if (!D.outsideCadence(c)) throw Error("Contato não está fora da cadência.");
    const persisted = isServerLossContact(c);
    formModal(
      "Retomar cadência",
      `<p class="notice green">${esc(c.name)} · ${esc(c.cadenceExit.reason)}. A retomada preserva o histórico e o status financeiro.</p>${selectField(
        "Etapa de retorno",
        "stage",
        D.STAGES.map((name, i) => [i, name]),
        c.cadenceExit.stage,
      )}<div class="field"><label for="f-reason">Motivo da retomada *</label><textarea id="f-reason" name="reason" required maxlength="2000"></textarea></div>`,
      (d) => {
        if (persisted)
          return saveServerLoss(
            c,
            "resume",
            {
              stage: d.stage === "" ? undefined : Number(d.stage),
              reason: d.reason,
            },
            "Relacionamento retornou à cadência.",
          );
        D.resumeCadence(state, user, id, Number(d.stage), d.reason);
        save();
        closeModal();
        render();
        profile(id);
        toast("Relacionamento retornou à cadência.");
      },
      "Retomar cadência",
    );
  }
  function visibleContacts() {
    return filterContacts().filter((c) =>
      page === "donors"
        ? c.plan
        : tab === "leads"
          ? !c.plan
          : tab === "donors"
            ? c.plan
            : true,
    );
  }
  function emailEligible(c) {
    if (!c) return false;
    let hasOptOut = !!c.optOut;
    try {
      if (typeof D.getActiveOptOut === "function") {
        hasOptOut = hasOptOut || !!D.getActiveOptOut(state, c.id);
      } else if (D.hasActiveOptOut) {
        hasOptOut = hasOptOut || D.hasActiveOptOut(state, c.id);
      }
    } catch {}
    return Boolean(c?.email && D.emailValid(c.email) && !hasOptOut);
  }
  function cleanContactSelection() {
    selectedContacts = new Set(
      [...selectedContacts].filter((id) => emailEligible(findContactById(id))),
    );
  }
  function applyCheckboxAction(a, id, b) {
    switch (a) {
      case "select-contact":
        if (emailEligible(findContactById(id))) {
          if (b.checked) selectedContacts.add(id);
          else selectedContacts.delete(id);
        }
        render();
        $('[data-action=select-contact][data-id="' + id + '"]')?.focus({
          preventScroll: true,
        });
        return true;
      case "select-filtered": {
        if (serverContacts !== null && typeof fetch === "function") {
          const checked = b.checked;
          const reqId = currentContactsReqId;
          const params = new URLSearchParams({
            page: "1",
            pageSize: "1000",
            ...contactFilterQueryParams(),
          });
          fetch(`/api/contacts?${params.toString()}`, { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (
                !user ||
                reqId !== currentContactsReqId ||
                !data ||
                !Array.isArray(data.contacts)
              )
                return;
              for (const sc of data.contacts) {
                serverContactCache.set(sc.id, sc);
                if (emailEligible(sc)) {
                  if (checked) selectedContacts.add(sc.id);
                  else selectedContacts.delete(sc.id);
                }
              }
              render();
              $("[data-action=select-filtered]")?.focus({
                preventScroll: true,
              });
            })
            .catch(() => {});
          return true;
        }
        const eligible = visibleContacts().filter(emailEligible);
        eligible.forEach((c) =>
          b.checked
            ? selectedContacts.add(c.id)
            : selectedContacts.delete(c.id),
        );
        render();
        $("[data-action=select-filtered]")?.focus({ preventScroll: true });
        return true;
      }
      case "select-page": {
        const currentItems =
          serverContacts !== null
            ? serverContacts
            : visibleContacts().slice((contactPage - 1) * 10, contactPage * 10);
        const eligible = currentItems.filter(emailEligible);
        eligible.forEach((c) =>
          b.checked
            ? selectedContacts.add(c.id)
            : selectedContacts.delete(c.id),
        );
        render();
        return true;
      }
      case "email-pick":
        if (emailEligible(findContactById(id))) {
          if (b.checked) selectedContacts.add(id);
          else selectedContacts.delete(id);
        }
        updateEmailRecipients();
        return true;
      case "email-select-all":
        recipientMatches()
          .filter(emailEligible)
          .forEach((c) =>
            b.checked
              ? selectedContacts.add(c.id)
              : selectedContacts.delete(c.id),
          );
        updateEmailRecipients();
        return true;
    }
    return false;
  }
  function selectionToolbar(pageContacts = []) {
    cleanContactSelection();
    const isUsingServer = serverContacts !== null;
    const pageEligible = pageContacts.filter(emailEligible),
      allPageSelected =
        pageEligible.length > 0 &&
        pageEligible.every((c) => selectedContacts.has(c.id));
    const allFiltered = isUsingServer
      ? pageEligible
      : visibleContacts().filter(emailEligible);
    const filteredCount = isUsingServer
      ? typeof serverTotal === "number"
        ? serverTotal
        : pageEligible.length
      : allFiltered.length;
    const allFilteredSelected = isUsingServer
      ? filteredCount > 0 &&
        selectedContacts.size >= filteredCount &&
        allPageSelected
      : allFiltered.length > 0 &&
        allFiltered.every((c) => selectedContacts.has(c.id));
    return `<div class="contact-selection-bar"><label class="select-filtered"><input type="checkbox" data-action="select-filtered" ${allFilteredSelected ? "checked" : ""} ${filteredCount ? "" : "disabled"} aria-label="Selecionar todos os contatos elegíveis deste filtro"> Selecionar todos do filtro <small>(${filteredCount})</small></label><label class="select-page-wrap" style="display:inline-flex;gap:6px;align-items:center;font-size:11px;cursor:pointer"><input type="checkbox" data-action="select-page" ${allPageSelected ? "checked" : ""} ${pageEligible.length ? "" : "disabled"} aria-label="Selecionar todos os contatos da página atual"> Selecionar página atual <small>(${pageEligible.length})</small></label><span class="selection-count" aria-live="polite">${selectedContacts.size} ${selectedContacts.size === 1 ? "selecionado" : "selecionados"}</span><div class="selection-actions">${selectedContacts.size ? button("Limpar seleção", "clear-selection", "", "quiet small") : ""}${button("Redigir e-mail", "bulk-email", "", "small", "mail")}</div></div>`;
  }
  function contacts() {
    const isDonors = page === "donors";

    if (contactsLoading) {
      return (
        heading(
          isDonors
            ? "Quem caminha com a nossa causa"
            : "Cada contato, uma nova possibilidade",
          isDonors
            ? "Acompanhe contribuições e cuide de quem sustenta nossas obras sociais."
            : "Pessoas e organizações que fazem parte da nossa rede de esperança.",
          button("Exportar", "export-contacts", "", "secondary", "download") +
            button("Novo contato", "contact", "", "", "plus"),
        ) +
        (!isDonors
          ? `<div class="tabs">${[
              ["all", "Todos"],
              ["leads", "Potenciais"],
              ["donors", "Doadores"],
            ]
              .map(
                ([v, l]) =>
                  `<button class="tab ${tab === v ? "active" : ""}" data-action="contact-tab" data-id="${v}">${l}</button>`,
              )
              .join("")}</div>`
          : "") +
        filtersHTML(
          select(
            "status",
            isDonors
              ? [...D.DONOR_STATUSES, "Sócio Inscrito"]
              : ["Potencial doador", ...D.DONOR_STATUSES, "Sócio Inscrito"],
            filters.status,
            "Todos os status",
          ),
        ) +
        `<section class="panel contacts-panel"><div class="contacts-loading" aria-live="polite" style="padding:48px;text-align:center"><div class="empty">${icon("clock")}Carregando contatos…</div></div></section>`
      );
    }

    if (contactsError) {
      return (
        heading(
          isDonors
            ? "Quem caminha com a nossa causa"
            : "Cada contato, uma nova possibilidade",
          isDonors
            ? "Acompanhe contribuições e cuide de quem sustenta nossas obras sociais."
            : "Pessoas e organizações que fazem parte da nossa rede de esperança.",
          button("Exportar", "export-contacts", "", "secondary", "download") +
            button("Novo contato", "contact", "", "", "plus"),
        ) +
        (!isDonors
          ? `<div class="tabs">${[
              ["all", "Todos"],
              ["leads", "Potenciais"],
              ["donors", "Doadores"],
            ]
              .map(
                ([v, l]) =>
                  `<button class="tab ${tab === v ? "active" : ""}" data-action="contact-tab" data-id="${v}">${l}</button>`,
              )
              .join("")}</div>`
          : "") +
        filtersHTML(
          select(
            "status",
            isDonors
              ? [...D.DONOR_STATUSES, "Sócio Inscrito"]
              : ["Potencial doador", ...D.DONOR_STATUSES, "Sócio Inscrito"],
            filters.status,
            "Todos os status",
          ),
        ) +
        `<section class="panel contacts-panel"><div class="notice red" role="alert" style="margin:20px;display:flex;align-items:center;justify-content:space-between"><span><strong>Erro ao carregar contatos:</strong> ${esc(contactsError)}</span><button type="button" class="btn secondary small" data-action="retry-contacts">Tentar novamente</button></div></section>`
      );
    }

    const localVisible = visibleContacts();
    const isUsingServer = serverContacts !== null;
    const pageItems = isUsingServer
      ? serverContacts
      : localVisible.slice((contactPage - 1) * 10, contactPage * 10);
    const totalCount =
      isUsingServer && typeof serverTotal === "number"
        ? serverTotal
        : localVisible.length;
    const pages =
      isUsingServer && typeof serverTotalPages === "number"
        ? serverTotalPages
        : Math.max(1, Math.ceil(totalCount / 10));
    contactPage = Math.max(1, Math.min(contactPage, pages));

    const pageEligible = pageItems.filter(emailEligible);
    const allPageSelected =
      pageEligible.length > 0 &&
      pageEligible.every((c) => selectedContacts.has(c.id));

    return (
      heading(
        isDonors
          ? "Quem caminha com a nossa causa"
          : "Cada contato, uma nova possibilidade",
        isDonors
          ? "Acompanhe contribuições e cuide de quem sustenta nossas obras sociais."
          : "Pessoas e organizações que fazem parte da nossa rede de esperança.",
        button("Exportar", "export-contacts", "", "secondary", "download") +
          button("Novo contato", "contact", "", "", "plus"),
      ) +
      (!isDonors
        ? `<div class="tabs">${[
            ["all", "Todos"],
            ["leads", "Potenciais"],
            ["donors", "Doadores"],
          ]
            .map(
              ([v, l]) =>
                `<button class="tab ${tab === v ? "active" : ""}" data-action="contact-tab" data-id="${v}">${l}</button>`,
            )
            .join("")}</div>`
        : "") +
      filtersHTML(
        select(
          "status",
          isDonors
            ? [...D.DONOR_STATUSES, "Sócio Inscrito"]
            : ["Potencial doador", ...D.DONOR_STATUSES, "Sócio Inscrito"],
          filters.status,
          "Todos os status",
        ),
      ) +
      `<section class="panel contacts-panel">${selectionToolbar(pageItems)}${
        pageItems.length
          ? `<div class="table-wrap"><table><thead><tr><th class="checkbox-cell"><input type="checkbox" data-action="select-page" aria-label="Selecionar todos os contatos da página atual" ${allPageSelected ? "checked" : ""} ${pageEligible.length ? "" : "disabled"}><span class="sr-only">Selecionar destinatário</span></th><th>Relacionamento</th><th>Origem</th><th>${isDonors ? "Compromisso / recebido" : "Etapa / compromisso"}</th><th>Status</th><th>Responsável</th><th></th></tr></thead><tbody>${pageItems
              .map(
                (c) =>
                  `<tr class="${selectedContacts.has(c.id) ? "selected-row" : ""}"><td class="checkbox-cell"><input type="checkbox" data-action="select-contact" data-id="${c.id}" aria-label="Selecionar ${esc(c.name)} para enviar e-mail" ${selectedContacts.has(c.id) ? "checked" : ""} ${emailEligible(c) ? "" : `disabled title="${c.optOut ? "Contato descadastrado de e-mails" : "Sem e-mail válido"}"`}></td><td>${contactCell(c)}</td><td>${esc(c.origin)}<small style="display:block">${c.funnel}</small></td><td>${c.plan ? "Compromisso: " + money(c.plan.amount) + '<small style="display:block">' + c.plan.mode + " · Recebido: " + money(receivedAmount(c)) + "</small>" : esc(D.STAGES[c.stage])}</td><td>${statusBadge(c)} ${c.optOut ? badge("Descadastrado", "gray") : ""}</td><td>${esc(resolveOwnerName(c))}</td><td><button class="icon-button" data-action="profile" data-id="${c.id}" aria-label="Abrir ficha de ${esc(c.name)}">${icon("arrow")}</button></td></tr>`,
              )
              .join(
                "",
              )}</tbody></table></div><div class="flex between" style="padding:16px 22px;border-top:1px solid var(--line)"><small>${totalCount} relacionamentos · Página ${contactPage} de ${pages}</small><div class="flex"><button class="btn secondary small" data-action="prev" ${contactPage <= 1 ? "disabled" : ""}>Anterior</button><button class="btn secondary small" data-action="next" ${contactPage >= pages ? "disabled" : ""}>Próxima</button></div></div>`
          : empty("Nenhum relacionamento encontrado para estes filtros.")
      }</section>`
    );
  }
  function lists() {
    const onServer = !listsDemoMode;
    // Servidor já filtra por busca/situação; o modo demonstração filtra aqui.
    const ls = onServer
      ? serverLists || []
      : state.lists.filter(
          (l) =>
            !filters.q ||
            (l.name + " " + l.category)
              .toLowerCase()
              .includes(filters.q.toLowerCase()),
        );
    const countText = (l) =>
      onServer
        ? `${l.contactCount} ${l.contactCount === 1 ? "contato" : "contatos"}`
        : `${l.contacts.length} contatos · ${l.contacts.filter((id) => !state.contacts.find((c) => c.id === id)?.optOut).length} elegíveis`;
    const statusFilter = onServer
      ? `<label class="sr-only" for="list-status">Situação das listas</label><select id="list-status" name="listStatus" aria-label="Situação das listas">${[
          ["ativa", "Listas ativas"],
          ["arquivada", "Arquivadas"],
          ["todas", "Todas"],
        ]
          .map(
            ([v, t]) =>
              `<option value="${v}"${v === listStatusFilter ? " selected" : ""}>${t}</option>`,
          )
          .join("")}</select>`
      : "";
    const cardActions = (l) =>
      onServer
        ? `${button("Editar", "list", l.id, "quiet small", "edit")}${l.status === "arquivada" ? button("Reativar", "list-restore", l.id, "quiet small") : button("Arquivar", "list-archive", l.id, "quiet small")}`
        : "";
    return (
      heading(
        "Cultive novas conexões",
        "Organize a prospecção ativa e acompanhe as respostas da comunidade.",
        button("Nova campanha", "campaign", "", "secondary", "mail") +
          button("Nova lista", "list", "", "", "plus"),
      ) +
      `<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar listas" placeholder="Buscar uma lista…" value="${esc(filters.q)}"></div>${statusFilter}<span class="toolbar-end muted" style="font-size:11px">${ls.length} listas · ${state.campaigns.length} campanhas realizadas</span></div>${listsError ? `<div class="notice red" role="alert">${esc(listsError)} ${button("Tentar novamente", "retry-lists", "", "secondary small")}</div>` : listsLoading && onServer && serverLists === null ? '<p class="muted" role="status">Carregando listas…</p>' : ""}<div class="lists-grid">${listsError ? "" : ls.map((l) => `<article class="panel list-card${l.status === "arquivada" ? " archived" : ""}"><div class="flex between"><span class="list-icon">${icon("users")}</span><span class="flex">${l.status === "arquivada" ? badge("Arquivada", "gray") : ""}${badge(l.category, "gold")}</span></div><h2>${esc(l.name)}</h2><p>${esc(l.description)}</p><footer><small>${countText(l)}</small><span class="flex">${cardActions(l)}${button("Abrir lista", "list-detail", l.id, "quiet", "arrow")}</span></footer></article>`).join("") || (listsLoading && serverLists === null && onServer ? "" : empty("Nenhuma lista encontrada."))}</div><section class="panel" style="margin-top:26px"><div class="panel-header"><div><h2>Campanhas de relacionamento</h2><p>Mensagens e destinatários registrados na linha do tempo</p></div>${icon("mail")}</div>${state.campaigns.length ? `<div class="table-wrap"><table><thead><tr><th>Assunto</th><th>Destinatários</th><th>Data</th><th></th></tr></thead><tbody>${state.campaigns.map((c) => `<tr><td>${esc(c.subject)}</td><td>${c.contacts.length} contatos</td><td>${time(c.at)}</td><td>${button("Ver mensagem", "campaign-detail", c.id, "quiet")}</td></tr>`).join("")}</tbody></table></div>` : empty("Sua próxima mensagem pode iniciar uma bonita história. Crie uma campanha para começar.")}</section>`
    );
  }
  function paymentTable(ps, compact = false) {
    return ps.length
      ? `<div class="table-wrap"><table><thead><tr><th>Doador</th><th>Valor</th><th>${compact ? "Modalidade" : "Data / competência"}</th>${compact ? "" : "<th>Destinação</th>"}<th></th></tr></thead><tbody>${ps
          .map((p) => {
            const c = state.contacts.find((c) => c.id === p.contactId);
            return `<tr><td>${contactCell(c)}</td><td style="color:var(--dark);font-weight:600">${money(p.amount)}</td><td>${compact ? badge(p.mode, p.mode === "Pontual" ? "gold" : "") : date(p.date) + `<small style="display:block">${monthLabel(p.period)} · ${p.mode}</small>`}</td>${compact ? "" : `<td>${esc(p.destination)}</td>`}<td><button class="icon-button" data-action="receipt" data-id="${p.id}" title="Ver recibo" aria-label="Ver recibo ${p.receipt}">${icon("file")}</button></td></tr>`;
          })
          .join("")}</tbody></table></div>`
      : empty("Nenhuma contribuição encontrada neste período.");
  }
  function finance() {
    const ps = state.payments
        .filter(
          (p) =>
            (!filters.period || p.date.startsWith(filters.period)) &&
            (!filters.mode || p.mode === filters.mode) &&
            (!filters.q ||
              state.contacts
                .find((c) => c.id === p.contactId)
                ?.name.toLowerCase()
                .includes(filters.q.toLowerCase())),
        )
        .sort((a, b) => b.date.localeCompare(a.date)),
      pending = D.pending(state).filter(
        (p) =>
          (!filters.period || p.period === filters.period) &&
          (!filters.q ||
            p.name.toLowerCase().includes(filters.q.toLowerCase())) &&
          (!filters.status || p.overdue),
      );
    return (
      heading(
        "Contribuições que transformam",
        "Recebimentos via Pix, baixas mensais e cuidado com cada contribuição.",
        button("Exportar", "export-finance", "", "secondary", "download") +
          button("Registrar doação", "payment", "", "", "plus"),
      ) +
      `<section class="metrics">${metric("Recebido neste mês", money(total(paymentsFor())), "Doações financeiras confirmadas", "wallet")}${metric("Recorrentes neste mês", money(total(paymentsFor().filter((p) => p.mode === "Recorrente"))), "Compromissos que viram cuidado", "heart")}${metric("Pontuais neste mês", money(total(paymentsFor().filter((p) => p.mode === "Pontual"))), "Gestos de generosidade", "leaf")}${metric("Saldo pendente", money(total(D.pending(state))), D.pending(state).length + " competências abertas", "clock", true)}</section><div class="tabs"><button class="tab ${financeTab === "payments" ? "active" : ""}" data-action="finance-tab" data-id="payments">Recebimentos</button><button class="tab ${financeTab === "pending" ? "active" : ""}" data-action="finance-tab" data-id="pending">Pendências mensais ${badge(D.pending(state).length, "gold")}</button></div><div class="filters"><div class="search">${icon("search")}<input id="search" type="search" placeholder="Buscar um doador…" aria-label="Buscar doador" value="${esc(filters.q)}"></div><input type="month" name="period" value="${esc(filters.period)}" aria-label="Mês de recebimento ou competência">${financeTab === "payments" ? select("mode", ["Recorrente", "Pontual"], filters.mode, "Todas as modalidades") : select("status", [["overdue", "Somente em atraso"]], filters.status, "Todas as pendências")}${Object.values(filters).some(Boolean) ? button("Limpar filtros", "clear", "", "quiet") : ""}</div><section class="panel">${financeTab === "payments" ? paymentTable(ps) : pending.length ? `<div class="table-wrap"><table><thead><tr><th>Doador</th><th>Competência</th><th>Vencimento</th><th>Saldo a receber</th><th>Situação</th><th></th></tr></thead><tbody>${pending.map((p) => `<tr><td>${contactCell(state.contacts.find((c) => c.id === p.contactId))}</td><td>${monthLabel(p.period)}</td><td>${date(p.due)}</td><td>${money(p.amount)}</td><td>${badge(p.overdue ? "Em atraso" : "A vencer", p.overdue ? "red" : "gold")}</td><td>${button("Dar baixa", "payment-pending", p.contactId + "|" + p.period, "secondary small", "check")}</td></tr>`).join("")}</tbody></table></div>` : empty("Nenhuma pendência encontrada. Obrigado por cultivar esses laços.")}</section>`
    );
  }
  function reports() {
    const { period, payments: ps, contacts: cs } = D.reportData(state, filters);
    return (
      heading(
        "O cuidado também se mede",
        "Indicadores calculados a partir das contribuições e dos relacionamentos.",
        button("Exportar CSV", "export-report", "", "secondary", "download") +
          button("Exportar PDF", "report-pdf", "", "secondary", "file"),
      ) +
      `<div class="filters"><span class="filter-label">Período de análise</span><input type="month" name="period" value="${period}" aria-label="Período de análise">${select("mode", ["Recorrente", "Pontual"], filters.mode, "Todas as modalidades")}${select(
        "stage",
        D.STAGES.map((s, i) => [i, s]),
        filters.stage,
        "Todas as etapas",
      )}</div><section class="metrics">${metric("Total arrecadado", money(total(ps)), ps.length + " lançamentos no período", "wallet")}${metric("Doações recorrentes", money(total(ps.filter((p) => p.mode === "Recorrente"))), ps.filter((p) => p.mode === "Recorrente").length + " contribuições", "heart")}${metric("Doações pontuais", money(total(ps.filter((p) => p.mode === "Pontual"))), ps.filter((p) => p.mode === "Pontual").length + " contribuições", "leaf")}${metric("Conversão em doadores", ((cs.filter((c) => c.plan && c.plan.since <= period).length / Math.max(1, cs.length)) * 100).toFixed(1) + "%", cs.filter((c) => c.plan && c.plan.since <= period).length + " doadores / " + cs.length + " contatos", "chart", true)}</section><div class="report-grid"><section class="panel"><div class="panel-header"><div><h2>Recursos que chegam à comunidade</h2><p>Distribuição das doações por destinação</p></div></div><div class="panel-body">${D.DESTINATIONS.map(
        (dest) => {
          const sum = total(ps.filter((p) => p.destination === dest));
          return `<div class="funnel-row"><div class="info">${dest}<div class="progress"><i style="width:${(sum / Math.max(1, total(ps))) * 100}%"></i></div></div><strong style="font-size:13px">${money(sum)}</strong></div>`;
        },
      ).join(
        "",
      )}</div></section><section class="panel"><div class="panel-header"><div><h2>Avanço dos contatos cadastrados no período</h2><p>Etapas atuais e histórico disponível; não representa conversão histórica fechada. Modalidade filtra somente recebimentos.</p></div></div><div class="panel-body">${D.STAGES.map(
        (stage, i) => {
          const reached = cs.filter(
              (c) =>
                c.stage >= i ||
                c.history.some(
                  (h) =>
                    h.action === "Etapa alterada" &&
                    h.details.startsWith(stage) &&
                    D.month(h.at) <= period,
                ),
            ),
            converted = reached.filter((c) =>
              i === 3
                ? c.plan && c.plan.since <= period
                : c.stage > i ||
                  (c.plan && c.plan.since <= period) ||
                  c.history.some(
                    (h) =>
                      h.action === "Etapa alterada" &&
                      D.month(h.at) <= period &&
                      D.STAGES.slice(i + 1).some((t) =>
                        h.details.startsWith(t),
                      ),
                  ),
            );
          return `<div class="funnel-row"><div class="info">${esc(stage)}<small style="display:block;margin-top:5px">${converted.length} de ${reached.length} contatos${i === 3 ? " tornaram-se doadores" : " avançaram"}</small></div><strong>${((converted.length / Math.max(1, reached.length)) * 100).toFixed(0)}%</strong></div>`;
        },
      ).join(
        "",
      )}</div></section></div><section class="panel" style="margin-top:22px"><div class="panel-header"><div><h2>Contribuições do período</h2><p>Valores vinculados aos lançamentos financeiros</p></div><span class="badge">${monthLabel(period)}</span></div>${paymentTable(ps)}</section>`
    );
  }
  function users() {
    return (
      heading(
        "Pessoas que cuidam da nossa missão",
        "Administre o acesso da equipe e os papéis de cada operador.",
        button("Novo usuário", "user", "", "", "plus"),
      ) +
      `<section class="panel"><div class="table-wrap"><table><thead><tr><th>Nome e e-mail</th><th>Perfil de acesso</th><th>Status</th><th></th></tr></thead><tbody>${state.users.map((u) => `<tr><td><div class="contact-cell">${avatar(u)}<div>${esc(u.name)}<small>${esc(u.email)}</small></div></div></td><td>${badge(u.role, u.role === "Administrador" ? "gold" : "")}</td><td>${badge(u.active ? "Ativo" : "Inativo", u.active ? "" : "gray")}</td><td>${button("Editar", "user", u.id, "quiet", "edit")}</td></tr>`).join("")}</tbody></table></div></section><div class="notice green" style="margin-top:22px">Administradores têm acesso completo. Operadores de captação cuidam dos contatos, das listas, dos relacionamentos e dos lançamentos de doações.</div>`
    );
  }
  function auditPage() {
    const entries = state.audit.filter(
      (e) =>
        !filters.q ||
        (e.actorName + " " + e.action + " " + e.details)
          .toLowerCase()
          .includes(filters.q.toLowerCase()),
    );
    return (
      heading(
        "Uma história que fica registrada",
        "Rastreabilidade dos cadastros, relacionamentos e contribuições.",
      ) +
      `<div class="filters"><div class="search">${icon("search")}<input id="search" type="search" aria-label="Buscar na auditoria" placeholder="Buscar ação ou responsável…" value="${esc(filters.q)}"></div></div><section class="panel">${
        entries.length
          ? `<div class="table-wrap"><table><thead><tr><th>Quando</th><th>Responsável</th><th>Ação</th><th>Detalhes</th></tr></thead><tbody>${entries
              .slice(0, 100)
              .map(
                (e) =>
                  `<tr><td>${time(e.at)}</td><td>${esc(e.actorName)}</td><td>${esc(e.action)}</td><td style="max-width:380px;white-space:normal">${esc(e.details)}</td></tr>`,
              )
              .join("")}</tbody></table></div>`
          : empty("As ações da equipe aparecerão aqui.")
      }</section>`
    );
  }
  function tokenRedefinicao() {
    if (typeof window === "undefined") return null;
    const token = new URLSearchParams(window.location.hash.slice(1)).get(
      "redefinir",
    );
    return token?.trim() || null;
  }
  function limparTokenRedefinicao() {
    if (typeof window !== "undefined") window.location.hash = "";
    redefinicao = { token: null, status: "idle" };
  }
  function mensagemLinkInvalido(result) {
    const detalhe =
      result?.error || "Este link de redefinição não é mais válido.";
    return /novo link/i.test(detalhe)
      ? detalhe
      : `${detalhe} Solicite um novo link na tela de acesso.`;
  }
  async function validarTokenRedefinicao(token) {
    if (redefinicao.token === token && redefinicao.status === "pendente")
      return;
    loginNotice = null;
    redefinicao = { token, status: "pendente" };
    render();
    try {
      const response = await fetch(
        `/api/auth/redefinir-senha?token=${encodeURIComponent(token)}`,
        { cache: "no-store" },
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.valid !== true) {
        if (tokenRedefinicao() !== token) return;
        const aviso = mensagemLinkInvalido(result);
        loginNotice = {
          tone: "red",
          title: "Link de redefinição indisponível",
          text: aviso,
        };
        limparTokenRedefinicao();
        render();
        toast(aviso, "error");
        return;
      }
      if (tokenRedefinicao() !== token) return;
      redefinicao = { token, status: "valida" };
      render();
    } catch {
      if (tokenRedefinicao() !== token) return;
      const aviso =
        "Não foi possível validar o link de redefinição. Solicite um novo link na tela de acesso.";
      loginNotice = {
        tone: "red",
        title: "Link de redefinição indisponível",
        text: aviso,
      };
      limparTokenRedefinicao();
      render();
      toast(aviso, "error");
    }
  }
  function renderLogin() {
    const token = tokenRedefinicao();
    const validado =
      Boolean(token) &&
      redefinicao.token === token &&
      redefinicao.status === "valida";
    const pendente = Boolean(token) && !validado;
    const noticeMarkup =
      !token && loginNotice
        ? `<div class="notice ${loginNotice.tone === "red" ? "red" : "green"}" role="${loginNotice.tone === "red" ? "alert" : "status"}" aria-live="polite">${loginNotice.title ? `<strong>${esc(loginNotice.title)}</strong><br>` : ""}${esc(loginNotice.text)}</div>`
        : "";
    $("#app").markup =
      `<div class="login"><section class="login-story">${brand()}<div><div class="eyebrow" style="margin-top:50px">Relacionamentos que transformam</div><h1>A esperança floresce quando cuidamos dos nossos laços.</h1><p>Um espaço para acolher, cultivar relacionamentos e acompanhar cada gesto de generosidade.</p><div class="art">${art()}</div></div><footer>Centro Espírita e Obras Sociais · Parnaíba, PI</footer></section><section class="login-content"><div class="login-theme">${themeButton()}</div><div class="login-form"><div class="eyebrow">Bem-vindo ao nosso espaço</div><h2>${pendente ? "Validando seu link" : token ? "Uma nova senha" : "Que bom ter você aqui."}</h2><p>${pendente ? "Aguarde enquanto confirmamos o link de redefinição." : token ? "Escolha uma senha para voltar a cuidar dos nossos laços." : "Entre para acompanhar os relacionamentos e contribuições da nossa comunidade."}</p>${noticeMarkup}<form id="auth-form"><div class="error" role="alert"></div>${
        !token
          ? field(
              "Seu e-mail",
              "email",
              "",
              "email",
              'required autocomplete="username"',
            ) +
            field(
              "Sua senha",
              "password",
              "",
              "password",
              'required autocomplete="current-password"',
            )
          : validado
            ? field(
                "Nova senha",
                "password",
                "",
                "password",
                'required minlength="8" maxlength="1024" autocomplete="new-password"',
              ) +
              field(
                "Confirme a nova senha",
                "confirm",
                "",
                "password",
                'required minlength="8" maxlength="1024" autocomplete="new-password"',
              )
            : `<div class="notice" role="status" aria-live="polite">Validando o link de redefinição…</div>`
      }<button class="btn" type="submit" ${pendente ? "disabled" : ""}>${token ? "Salvar nova senha" : "Entrar no nosso espaço"} ${icon("arrow")}</button></form>${
        token
          ? `<div style="text-align:right;margin-top:14px"><button type="button" class="text-link" data-action="cancel-reset">Voltar ao acesso</button></div>`
          : `<div style="text-align:right;margin-top:14px"><button type="button" class="text-link" data-action="recover">Esqueci minha senha</button></div>`
      }</div></section></div>`;
    $("#auth-form").onsubmit = async (e) => {
      e.preventDefault();
      if (pendente) return;
      const f = e.currentTarget,
        btn = $("button[type=submit]", f);
      btn.disabled = true;
      try {
        const d = Object.fromEntries(runtime.formEntries(f));
        if (token) {
          if (d.password !== d.confirm) {
            throw Error("As senhas precisam ser iguais.");
          }
          if (
            d.password.length < 8 ||
            d.password.length > 1024 ||
            !/[a-z]/.test(d.password) ||
            !/[A-Z]/.test(d.password) ||
            !/[0-9]/.test(d.password) ||
            !/[^A-Za-z0-9]/.test(d.password)
          ) {
            throw Error(
              "A senha deve ter entre 8 e 1024 caracteres, incluindo letras maiúsculas, minúsculas, números e caracteres especiais.",
            );
          }
          const response = await fetch("/api/auth/redefinir-senha", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token, password: d.password }),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) {
            const mensagem =
              result.error || "Não foi possível redefinir a senha.";
            const erroDeToken =
              [400, 404, 410].includes(response.status) &&
              !/^A senha\b/i.test(mensagem);
            if (erroDeToken) {
              const aviso = mensagemLinkInvalido(result);
              loginNotice = {
                tone: "red",
                title: "Link de redefinição indisponível",
                text: aviso,
              };
              limparTokenRedefinicao();
              render();
              toast(aviso, "error");
              return;
            }
            throw Error(mensagem);
          }
          await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
          loginNotice = {
            tone: "green",
            title: "Senha redefinida com sucesso!",
            text: "Você já pode entrar usando seu e-mail e a nova senha.",
          };
          limparTokenRedefinicao();
          user = null;
          render();
          toast("Senha redefinida. Você já pode entrar.");
          return;
        }
        loginNotice = null;
        const response = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: d.email, password: d.password }),
        });
        const result = await response.json();
        if (!response.ok)
          throw Error(result.error || "Não foi possível entrar.");
        const account = result.user;
        if (
          !account ||
          typeof account.id !== "string" ||
          typeof account.name !== "string" ||
          typeof account.email !== "string" ||
          !["administrador", "operador_captacao"].includes(account.profile)
        )
          throw Error("O servidor retornou um perfil de acesso inválido.");
        user = {
          id: account.id,
          name: account.name,
          email: account.email,
          role:
            account.profile === "administrador"
              ? "Administrador"
              : "Operador de Captação",
          active: true,
        };
        const savedUser = state.users.find((u) => u.id === user.id);
        if (savedUser) Object.assign(savedUser, user);
        else state.users.push({ ...user });
        lastActivity = Date.now();
        lastSessionTouch = lastActivity;
        page = user.role === "Administrador" ? "dashboard" : "funnel";
        D.reconcile(state, { id: "system", name: "Sistema" });
        D.ensureAutomations(state);
        save();
        render();
        fetchServerUsers();
        if (page === "funnel") fetchServerFunnel();
        if (page === "lists") fetchServerLists();
      } catch (err) {
        $(".error", f).textContent = err.message;
        btn.disabled = false;
      }
    };
  }
  function bindPage() {
    const all = $("[data-action=select-filtered]");
    if (all) {
      const eligible = visibleContacts().filter(emailEligible);
      all.indeterminate =
        !all.checked && eligible.some((c) => selectedContacts.has(c.id));
    }
    const search = $("#search");
    if (search)
      search.on("input", (e) => {
        filters.q = e.target.value;
        contactPage = 1;
        serverContacts = null;
        lastContactsRequestKey = "";
        if (isContactsListingPage()) fetchServerContacts();
        if (page === "funnel") fetchServerFunnel();
        if (page === "lists") fetchServerLists();
        if (
          page === "emails" &&
          emailTab === "history" &&
          !messageHistoryDemoMode
        ) {
          messageHistoryPagination.page = 1;
          fetchServerMessageHistory();
        }
        if (page === "emails" && emailTab === "messages" && schedulesOnServer())
          fetchServerSchedules();
        if (
          page === "emails" &&
          emailTab === "automations" &&
          automationRulesOnServer()
        )
          fetchServerAutomationRules();
        const pos = e.target.selectionStart;
        $("#main").markup = content() + pageFooter();
        bindPage();
        $("#search")?.focus();
        $("#search")?.setSelectionRange(pos, pos);
      });
    $$(
      ".filters select,.filters input[type=month],.filters input[type=date]",
    ).forEach(
      (el) =>
        (el.onchange = () => {
          if (el.name === "listStatus") {
            listStatusFilter = el.value;
            fetchServerLists();
            return;
          }
          if (el.name === "automationEvent" || el.name === "automationStatus") {
            automationRuleFilters[
              el.name === "automationEvent" ? "event" : "status"
            ] = el.value;
            fetchServerAutomationRules();
            return;
          }
          if (el.name === "scheduleStatus" || el.name === "scheduleType") {
            scheduleFilters[el.name === "scheduleStatus" ? "status" : "type"] =
              el.value;
            fetchServerSchedules();
            return;
          }
          if (
            page === "emails" &&
            emailTab === "history" &&
            !messageHistoryDemoMode &&
            [
              "historyOrigin",
              "historyChannel",
              "historyStatus",
              "historyDateFrom",
              "historyDateTo",
            ].includes(el.name)
          ) {
            const map = {
              historyOrigin: "origin",
              historyChannel: "channel",
              historyStatus: "status",
              historyDateFrom: "dateFrom",
              historyDateTo: "dateTo",
            };
            messageHistoryFilters[map[el.name]] = el.value;
            messageHistoryPagination.page = 1;
            fetchServerMessageHistory();
            return;
          }
          filters[el.name] = el.value;
          contactPage = 1;
          serverContacts = null;
          lastContactsRequestKey = "";
          if (isContactsListingPage()) fetchServerContacts();
          if (page === "funnel") fetchServerFunnel();
          render();
        }),
    );
    $$(".card[draggable=true]").forEach(
      (el) =>
        (el.ondragstart = (e) => {
          e.dataTransfer.setData("text/plain", el.dataset.contact);
          e.dataTransfer.effectAllowed = "move";
        }),
    );
    $$(".column[data-stage]").forEach((el) => {
      el.ondragover = (e) => {
        e.preventDefault();
        el.classList.add("over");
      };
      el.ondragleave = () => el.classList.remove("over");
      el.ondrop = async (e) => {
        e.preventDefault();
        el.classList.remove("over");
        const id = e.dataTransfer.getData("text/plain");
        const stage = Number(el.dataset.stage);
        try {
          activeUser();
          if (serverFunnel !== null) {
            if (funnelContact(id)?.stage === stage) return;
            // PB-013: a mudança exige anotação, registrada no modal.
            moveForm(id, stage);
            return;
          }
          D.move(state, user, id, stage);
          save();
          render();
          toast("Etapa atualizada no histórico.");
        } catch (err) {
          toast(err.message, "error");
          render();
        }
      };
    });
  }
  let returnFocus;
  function invalidateCampaignRequests() {
    currentCampaignReqId++;
    if (campaignAbort) {
      try {
        campaignAbort.abort();
      } catch {}
      campaignAbort = null;
    }
  }
  function startCampaignAbortController() {
    if (campaignAbort) {
      try {
        campaignAbort.abort();
      } catch {}
      campaignAbort = null;
    }
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    campaignAbort = controller;
    return controller;
  }
  function closeModal() {
    currentAdherenceReqId++;
    currentSuspensionReqId++;
    currentProfileReqId++;
    currentContactEmailReqId++;
    currentListDetailReqId++;
    currentListContactsReqId++;
    currentImportReportReqId++;
    invalidateCampaignRequests();
    currentMessageDetailReqId++;
    currentOccurrenceAuditReqId++;
    automationRuleModalSeq++;
    rulesPanel?.clearReview();
    ruleEditor?.cancel();
    const m = $("#modal");
    if (m.open) m.close();
    m.markup = "";
    m.classList.remove("wide");
    returnFocus?.focus();
  }
  function modal(title, body, footer = "", wide = false) {
    returnFocus = view.activeElement;
    const m = $("#modal");
    m.classList.toggle("wide", wide);
    m.markup = `<div class="modal-head"><h2 id="modal-title">${title}</h2><button type="button" class="icon-button" data-action="close" aria-label="Fechar">${icon("close")}</button></div><div class="modal-body">${body}</div>${footer ? `<div class="modal-foot">${footer}</div>` : ""}`;
    if (!m.open) m.showModal();
    m.scrollTop = 0;
  }
  function formModal(
    title,
    body,
    onSubmit,
    label = "Salvar",
    wide = false,
    auth = false,
  ) {
    modal(
      title,
      `<form id="modal-form"><div class="error" role="alert"></div>${body}<div class="modal-foot" style="margin:12px -28px -24px">${button("Cancelar", "close")}<button type="submit" class="btn">${label} ${icon("check")}</button></div></form>`,
      "",
      wide,
    );
    $("#modal-form").onsubmit = async (e) => {
      e.preventDefault();
      const f = e.currentTarget,
        submit = $("[type=submit]", f);
      submit.disabled = true;
      clearFieldErrors(f);
      $(".error", f).textContent = "";
      try {
        if (!auth) activeUser();
        await onSubmit(Object.fromEntries(runtime.formEntries(f)), f);
      } catch (err) {
        if (err && err.errors && typeof err.errors === "object") {
          for (const [fieldName, msg] of Object.entries(err.errors)) {
            setFieldError(fieldName, String(msg), f);
          }
        } else if (err && err.field) {
          setFieldError(String(err.field), err.message, f);
        }
        $(".error", f).textContent = err.message;
        submit.disabled = false;
      }
    };
  }
  function contactForm(id = "", draft = null) {
    const existing = findContactById(id),
      c = draft ||
        existing || {
          name: "",
          email: "",
          phone: "",
          type: "PF",
          document: "",
          origin: "Indicação",
          funnel: "Inbound",
          stage: 0,
          owner: user.id,
        };
    const isPJ = c.type === "PJ";
    const initialPhone = D.formatPhone(c.phone);
    const initialDoc = D.formatDocument(c.document, c.type);
    const getKnownContacts = () =>
      Array.isArray(serverContacts) && serverContacts.length > 0
        ? [...serverContactCache.values()]
        : state.contacts;
    formModal(
      existing ? "Editar relacionamento" : "Um novo relacionamento",
      `<div class="step-label">1 de 2 · Conhecer a pessoa</div><div class="form-grid">${field("Nome completo / razão social *", "name", c.name, "text", 'required maxlength="180" autocomplete="name"')}${selectField(
        "Tipo de pessoa",
        "type",
        [
          ["PF", "Pessoa física"],
          ["PJ", "Pessoa jurídica"],
        ],
        c.type,
      )}${field("E-mail", "email", c.email, "email", 'maxlength="254" placeholder="nome@exemplo.com" autocomplete="email"')}${field("Telefone / WhatsApp", "phone", initialPhone, "tel", 'inputmode="tel" maxlength="20" placeholder="(86) 99999-9999" autocomplete="tel"')}${field(isPJ ? "CNPJ (opcional)" : "CPF (opcional)", "document", initialDoc, "text", `inputmode="numeric" maxlength="${isPJ ? 18 : 14}" placeholder="${isPJ ? "00.000.000/0000-00" : "000.000.000-00"}"`)}<div class="full"><small>Informe pelo menos um e-mail ou telefone para mantermos esse laço.</small></div></div>`,
      (d) => {
        const merged = {
          ...c,
          ...d,
          name: D.normalizeName(d.name),
          email: String(d.email ?? "").trim(),
          phone: D.normalizePhoneDigits(d.phone),
          document: D.normalizeDocumentDigits(d.document, d.type || c.type),
        };
        D.validateContact(merged, getKnownContacts(), id, true);
        contactStepTwo(id, merged);
      },
      "Continuar",
    );
    const nameInput = $f("[name=name]"),
      typeSelect = $f("[name=type]"),
      emailInput = $f("[name=email]"),
      phone = $f("[name=phone]"),
      doc = $f("[name=document]"),
      docLabel = $('label[for="f-document"]', $("#modal"));
    const readStepOne = () => ({
      ...c,
      name: nameInput.value,
      type: typeSelect.value,
      email: emailInput.value,
      phone: phone.value,
      document: doc.value,
    });
    const validateFieldInline = (fieldName) => {
      const check = D.validateContactFields(
        readStepOne(),
        getKnownContacts(),
        id,
        true,
      );
      if (fieldName === "email" || fieldName === "phone") {
        const hasEmail = Boolean(String(emailInput.value || "").trim());
        const hasPhone = Boolean(String(phone.value || "").trim());
        if (!hasEmail && !hasPhone) {
          setFieldError(fieldName, check.errors[fieldName] || "");
        } else {
          setFieldError("email", hasEmail ? check.errors.email || "" : "");
          setFieldError("phone", hasPhone ? check.errors.phone || "" : "");
        }
        return;
      }
      setFieldError(fieldName, check.errors[fieldName] || "");
    };
    const syncDocumentMeta = () => {
      const pj = typeSelect.value === "PJ";
      if (docLabel)
        docLabel.textContent = pj ? "CNPJ (opcional)" : "CPF (opcional)";
      doc.setAttribute("maxlength", pj ? "18" : "14");
      doc.setAttribute(
        "placeholder",
        pj ? "00.000.000/0000-00" : "000.000.000-00",
      );
    };
    nameInput.oninput = () => {
      const cleaned = String(nameInput.value ?? "")
        .replace(/^\s+/, "")
        .replace(/\s{2,}/g, " ");
      if (cleaned !== nameInput.value) nameInput.value = cleaned;
      if (nameInput.getAttribute("aria-invalid")) validateFieldInline("name");
    };
    nameInput.onblur = () => {
      nameInput.value = D.normalizeName(nameInput.value);
      validateFieldInline("name");
    };
    emailInput.oninput = () => {
      const cleaned = String(emailInput.value ?? "").replace(/\s+/g, "");
      if (cleaned !== emailInput.value) emailInput.value = cleaned;
      if (
        emailInput.getAttribute("aria-invalid") ||
        phone.getAttribute("aria-invalid")
      ) {
        validateFieldInline("email");
      }
    };
    emailInput.onblur = () => {
      emailInput.value = String(emailInput.value || "").trim();
      validateFieldInline("email");
    };
    phone.oninput = () => {
      formatWithCursor(phone, D.formatPhone);
      if (
        phone.getAttribute("aria-invalid") ||
        emailInput.getAttribute("aria-invalid")
      ) {
        validateFieldInline("phone");
      }
    };
    phone.onblur = () => {
      phone.value = D.formatPhone(phone.value);
      validateFieldInline("phone");
    };
    doc.oninput = () => {
      formatWithCursor(doc, (v) => D.formatDocument(v, typeSelect.value));
      if (doc.getAttribute("aria-invalid")) validateFieldInline("document");
    };
    doc.onblur = () => {
      doc.value = D.formatDocument(doc.value, typeSelect.value);
      validateFieldInline("document");
    };
    typeSelect.onchange = () => {
      syncDocumentMeta();
      doc.value = D.formatDocument(doc.value, typeSelect.value);
      if (String(doc.value || "").trim()) validateFieldInline("document");
      else setFieldError("document", "");
    };
  }
  function contactStepTwo(id, c) {
    const existing = findContactById(id);
    const activeOperators = availableUsers().filter((u) => u.active !== false);
    formModal(
      "Onde começa esse caminho?",
      `<div class="step-label">2 de 2 · Origem e relacionamento</div><div class="notice green">${esc(c.name)} · ${esc(c.email || D.formatPhone(c.phone))}</div><div class="form-grid">${selectField("Origem", "origin", D.ORIGINS, c.origin)}${selectField("Classificação", "funnel", ["Inbound", "Outbound"], c.funnel)}${
        existing
          ? `<div class="full"><small>Etapa atual: ${esc(D.STAGES[existing.stage])}. Para movimentar a etapa, use o funil.</small></div>`
          : selectField(
              "Etapa inicial",
              "stage",
              D.STAGES.map((s, i) => [i, s]),
              c.stage,
            )
      }${
        user.role === "Administrador"
          ? selectField(
              "Operador responsável",
              "owner",
              activeOperators.map((u) => [u.id, u.name]),
              c.owner,
            )
          : ""
      }</div>${button("Voltar aos dados", "contact-back", id, "quiet")}`,
      async (d) => {
        const merged = {
          ...c,
          ...d,
          name: D.normalizeName(d.name ?? c.name),
          email: String(d.email ?? c.email ?? "").trim(),
          phone: D.normalizePhoneDigits(d.phone ?? c.phone),
          document: D.normalizeDocumentDigits(
            d.document ?? c.document,
            d.type ?? c.type,
          ),
          funnel: D.inboundOnly(d.origin || c.origin)
            ? "Inbound"
            : (d.funnel ?? c.funnel),
          stage: existing ? existing.stage : Number(d.stage ?? c.stage),
          owner: d.owner || c.owner || user.id,
        };
        const knownContacts =
          Array.isArray(serverContacts) && serverContacts.length > 0
            ? [...serverContactCache.values()]
            : state.contacts;
        D.validateContact(merged, knownContacts, id);

        const payload = {
          name: merged.name,
          type: merged.type,
          email: merged.email,
          phone: merged.phone,
          document: merged.document,
          origin: merged.origin,
          funnel: merged.funnel,
          ...(existing
            ? { version: existing.version }
            : { stage: merged.stage }),
          ...(user.role === "Administrador" ? { owner: merged.owner } : {}),
        };

        const url = existing ? `/api/contacts/${id}` : "/api/contacts";
        const method = existing ? "PATCH" : "POST";
        const headers = {
          "content-type": "application/json",
          ...(method === "POST"
            ? { "Idempotency-Key": generateIdempotencyKey() }
            : {}),
        };

        const response = await fetch(url, {
          method,
          headers,
          body: JSON.stringify(payload),
        });
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.contact) {
          throw Error(result.error || "Não foi possível salvar o contato.");
        }

        const savedContact = result.contact;
        serverContactCache.set(savedContact.id, savedContact);
        activeProfileContact = savedContact;
        lastContactsRequestKey = "";
        closeModal();
        if (page === "funnel") fetchServerFunnel();
        if (isContactsListingPage()) {
          await fetchServerContacts(true);
        } else {
          render();
        }
        await profile(savedContact.id);
        toast("Relacionamento salvo com carinho.");
      },
      "Salvar contato",
    );
    $("[data-action=contact-back]").onclick = (e) => {
      e.stopPropagation();
      const draft = Object.fromEntries(runtime.formEntries($("#modal-form")));
      contactForm(id, {
        ...c,
        ...draft,
        funnel: D.inboundOnly(draft.origin || c.origin)
          ? "Inbound"
          : (draft.funnel ?? c.funnel),
        stage: draft.stage ?? c.stage,
      });
    };
    bindOriginDirection();
  }
  function getActiveOptOutRec(s, contactId) {
    try {
      if (typeof D.getActiveOptOut === "function")
        return D.getActiveOptOut(s, contactId);
    } catch {}
    D.ensureOptOuts && D.ensureOptOuts(s);
    const list = s.optOuts || s.optouts || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i];
      if (o.contactId === contactId) {
        if (o.revokedAt || o.revogado_em) continue;
        if (o.active === false) continue;
        return o;
      }
    }
    return null;
  }

  function renderProfileModal(c) {
    const id = c.id;
    const ps =
      Array.isArray(c.payments) && c.payments.length > 0
        ? c.payments
        : state.payments.filter((p) => p.contactId === id);
    const optOutRec = c.optOutDetails || getActiveOptOutRec(state, id);
    const hasOptOut = !!(c.optOut || optOutRec);
    const optOutAt = optOutRec?.at || optOutRec?.data_hora;
    const optOutActor =
      optOutRec?.actorName ||
      availableUsers().find(
        (u) =>
          u.id ===
          (optOutRec?.actorId ||
            optOutRec?.registrado_por ||
            optOutRec?.registeredBy ||
            optOutRec?.actor),
      )?.name ||
      "";
    const optOutReason =
      optOutRec?.reason ||
      optOutRec?.motivo ||
      optOutRec?.observacao ||
      optOutRec?.note ||
      "";
    const history = Array.isArray(c.history) ? c.history : [];
    modal(
      "Ficha de relacionamento",
      `<div class="profile-hero">${avatar(c)}<div><h2>${esc(c.name)}</h2><p style="margin-top:7px">${statusBadge(c)} ${badge(c.type, "gold")}  ${hasOptOut ? badge("Descadastrado", "gray") : ""}</p></div></div>${hasOptOut ? `<div class="notice red" style="margin-bottom:18px"><strong>Contato com opt-out ativo</strong>${optOutAt ? " · " + date(optOutAt) + " " + time(optOutAt) : ""}${optOutActor ? " · " + esc(optOutActor) : ""}${optOutReason ? "<br><small>" + esc(optOutReason) + "</small>" : ""}</div>` : ""}<div class="profile-grid"><div><dl class="details"><div><dt>E-mail</dt><dd>${esc(c.email || "Não informado")}</dd></div><div><dt>Telefone</dt><dd>${esc(D.formatPhone(c.phone) || "Não informado")}</dd></div><div><dt>${c.type === "PJ" ? "CNPJ" : "CPF"}</dt><dd>${esc(D.formatDocument(c.document, c.type) || "Não informado")}</dd></div><div><dt>Origem</dt><dd>${esc(c.origin)} · ${c.funnel}</dd></div><div><dt>Responsável</dt><dd>${esc(resolveOwnerName(c))}</dd></div><div><dt>Desde</dt><dd>${date(c.created)}</dd></div></dl><div class="notice green"><small>Etapa atual</small><p>${D.STAGES[c.stage]}</p>${D.outsideCadence(c) ? `<p>Etapa de perdas: ${esc(D.LOSS_STAGES[D.lossStage(c)])}</p>${c.cadenceExit.followUpDate ? `<p>Retomada agendada: ${date(c.cadenceExit.followUpDate)}</p>` : ""}<p><b>Fora da cadência</b> · ${esc(c.cadenceExit.reason)}</p><p>${esc(c.cadenceExit.note)}</p><p>Saída: ${date(c.cadenceExit.date)} · ${esc(c.cadenceExit.actorName)}</p><p>Última etapa: ${esc(lossCaptureStageName(c.cadenceExit))}</p>` : ""}${c.plan ? `<p style="margin-top:10px">Compromisso: <b>${money(c.plan.amount)}</b> · ${c.plan.mode}${c.plan.due ? " · Dia " + c.plan.due : ""}</p>` : ""}</div>${enrollmentInfo(c)}${intakeSummary(c)}${contactTasks(c)}<div class="profile-actions">${button("Editar", "contact", id, "secondary small", "edit")}${D.outsideCadence(c) ? button("Mover etapa de perdas", "loss-move", id, "secondary small") + button("Retomar cadência", "cadence-resume", id, "secondary small") : button("Registrar perda", "cadence-exit", id, "secondary small")}${!c.plan && !D.outsideCadence(c) ? button("Mover etapa", "move", id, "secondary small", "funnel") + button("Converter em doador", "convert", id, "small", "heart") : c.plan ? button("Registrar doação", "payment", id, "small", "plus") + button("Alterar status", "donor-status", id, "secondary small") : ""}${button("Registrar interação", "interaction", id, "secondary small", "plus")}${button("Registrar resposta", "response", id, "secondary small", "mail")}${c.plan ? button("Comprovante de adesão", "adherence", id, "quiet small", "file") : ""}${!hasOptOut && c.email ? button("Enviar mensagem", "contact-mail", id, "quiet small", "mail") : ""}${!hasOptOut ? button("Registrar opt-out", "optout", id, "secondary small") : ""}${user.role === "Administrador" ? button("Excluir contato", "delete-contact", id, "danger small") : ""}</div>${
        ps.length
          ? `<h3 style="margin:22px 0 8px">Contribuições · ${money(total(ps))}</h3>${ps
              .slice(0, 4)
              .map(
                (p) =>
                  `<div class="list-row"><div><p>${money(p.amount)}</p><small>${date(p.date)} · ${monthLabel(p.period)}</small></div><button class="icon-button right" data-action="receipt" data-id="${p.id}" aria-label="Ver recibo">${icon("file")}</button></div>`,
              )
              .join("")}`
          : ""
      }</div><div><div class="flex between" style="margin-bottom:22px"><h3>Uma história de relacionamento</h3><small>${history.length} registros</small></div><div class="timeline">${history.map((e) => `<article class="event"><h3>${esc(e.action)}</h3><p>${esc(e.details)}</p><small>${time(e.at)} · ${esc(e.actorName)}</small></article>`).join("")}</div></div></div>`,
      "",
      true,
    );
  }

  async function profile(id) {
    const shouldUseApi =
      typeof fetch === "function" &&
      (isContactsListingPage() || isUuid(id) || serverContactCache.has(id));

    if (shouldUseApi) {
      const reqId = ++currentProfileReqId;
      try {
        const res = await fetch(`/api/contacts/${id}`, { cache: "no-store" });
        if (!user || reqId !== currentProfileReqId) return;
        if (res.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        if (res.ok) {
          const data = await res.json();
          if (!user || reqId !== currentProfileReqId) return;
          if (data.contact) {
            activeProfileContact = data.contact;
            serverContactCache.set(data.contact.id, data.contact);
            renderProfileModal(data.contact);
            return;
          }
        }
        const errData = await res.json().catch(() => ({}));
        if (!user || reqId !== currentProfileReqId) return;
        if (res.status === 503 && errData.code === "DATABASE_NOT_CONFIGURED") {
          const fallback = findContactById(id);
          if (fallback) {
            renderProfileModal(fallback);
            return;
          }
        }
        if (res.status === 404) {
          toast(errData.error || "Contato não encontrado.", "error");
          return;
        }
        toast(
          errData.error || "Não foi possível carregar a ficha do contato.",
          "error",
        );
        return;
      } catch (err) {
        if (!user || reqId !== currentProfileReqId) return;
        toast(
          err.message || "Não foi possível carregar a ficha do contato.",
          "error",
        );
        return;
      }
    }

    const c = findContactById(id);
    if (!c) throw Error("Contato não encontrado.");
    renderProfileModal(c);
  }
  function moveForm(id, targetStage) {
    const c = funnelContact(id);
    if (!c) throw Error("Contato não encontrado.");
    // Modo servidor: contato persistido (versão numérica e UUID), aberto pelo
    // funil, pela listagem ou pela ficha.
    const onServer =
      typeof fetch === "function" &&
      Number.isInteger(c.version) &&
      isUuid(c.id);
    // Uma chave por payload: reenvio idêntico reaproveita a chave; mudar etapa
    // ou anotação depois de um erro gera chave nova.
    let lastPayload = "";
    let idempotencyKey = "";
    formModal(
      "Um novo passo no relacionamento",
      `<p class="muted" style="margin-bottom:20px">${esc(c.name)}</p>${selectField(
        "Próxima etapa",
        "stage",
        D.STAGES.map((s, i) => [i, s]),
        Number.isInteger(targetStage) ? targetStage : c.stage,
      )}<div class="field"><label for="f-note">Anotações da mudança${onServer ? " *" : ""}</label><textarea id="f-note" name="note" placeholder="O que motivou este novo passo?" maxlength="1500" ${onServer ? "required" : ""}></textarea></div>`,
      async (d) => {
        const stage = Number(d.stage);
        if (onServer) {
          const note = String(d.note || "");
          if (!note.trim())
            throw Error("Descreva o que motivou a mudança de etapa.");
          if (stage === c.stage)
            throw Error("O contato já está nesta etapa. Escolha outra etapa.");
          const payload = JSON.stringify([stage, c.version, note]);
          if (payload !== lastPayload) {
            lastPayload = payload;
            idempotencyKey = generateIdempotencyKey();
          }
          try {
            if (!(await moveOnServer(c, stage, note, idempotencyKey))) return;
          } catch (err) {
            // Só conflito de versão fecha o modal; demais erros (inclusive
            // SAME_STAGE) mantêm a anotação digitada para correção.
            if (err.status !== 409 || err.code !== "VERSION_CONFLICT")
              throw err;
            closeModal();
            await refreshAfterStageConflict(id);
            render();
            toast(err.message, "error");
            return;
          }
        } else {
          D.move(state, user, id, stage, d.note);
          save();
        }
        closeModal();
        render();
        if (activeProfileContact?.id === id)
          renderProfileModal(activeProfileContact);
        toast("Etapa atualizada e registrada no histórico.");
      },
      "Atualizar etapa",
    );
  }
  function convertForm(id) {
    const c = findContactById(id);
    if (!c) throw Error("Contato não encontrado.");
    const useApi =
      typeof fetch === "function" &&
      (page === "contacts" ||
        page === "donors" ||
        isUuid(id) ||
        serverContactCache.has(id));
    const dueOptions = Array.from({ length: 28 }, (_, i) => i + 1);
    formModal(
      "Formalizar adesão de doador",
      `<div class="notice green">${esc(c.name)} passará a fazer parte da nossa rede de doadores.</div><div class="notice blue">Esta ação formaliza o plano sem gerar lançamento financeiro antecipado no caixa.</div>${selectField("Modalidade do plano *", "mode", ["Pontual", "Recorrente"], "Recorrente", "", true)}${field("Valor da contribuição (R$) *", "amount", "", "text", 'required inputmode="decimal" maxlength="18" placeholder="0,00"')}${selectField("Dia de vencimento mensal *", "due", dueOptions, "10", "Selecione o dia", true)}<small class="muted" id="f-due-help">Disponível entre os dias 1 e 28 para compatibilidade com todos os meses.</small><small class="muted">O comprovante de adesão não representa confirmação de pagamento.</small>`,
      async (d) => {
        const modalidade = d.mode === "Pontual" ? "Pontual" : "Recorrente";
        const valor = D.parseCurrencyBRL(d.amount);
        if (!Number.isFinite(valor) || valor <= 0) {
          const err = Error("Informe um valor maior que zero (ex.: 50,00).");
          err.field = "amount";
          throw err;
        }
        if (valor > 999999999999.99) {
          const err = Error("Informe um valor até 999.999.999.999,99.");
          err.field = "amount";
          throw err;
        }
        let diaVencimento = null;
        if (modalidade === "Recorrente") {
          const rawDue =
            d.due === "" || d.due === undefined ? NaN : Number(d.due);
          if (!Number.isInteger(rawDue) || rawDue < 1 || rawDue > 28) {
            const err = Error("Escolha o dia de vencimento entre 1 e 28.");
            err.field = "due";
            throw err;
          }
          diaVencimento = rawDue;
        }

        if (useApi) {
          const response = await fetch(`/api/contacts/${id}/converter`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": generateIdempotencyKey(),
            },
            body: JSON.stringify({
              modalidade,
              valor,
              diaVencimento,
            }),
          });
          if (response.status === 401) {
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const result = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw Error(
              result.error || "Não foi possível formalizar a adesão.",
            );
          }
          const updated = result.contact;
          serverContactCache.set(id, updated);
          if (Array.isArray(serverContacts)) {
            const index = serverContacts.findIndex((x) => x.id === id);
            if (index >= 0) serverContacts[index] = updated;
            else serverContacts.unshift(updated);
          }
          const local = state.contacts.find((x) => x.id === id);
          if (local) {
            local.plan = updated.plan;
            local.stage = updated.stage;
          }
          activeProfileContact = updated;
          save();
          closeModal();
          if (page === "funnel") fetchServerFunnel();
          if (isContactsListingPage()) await fetchServerContacts(true);
          render();
          renderProfileModal(updated);
          toast("Adesão formalizada sem lançamento financeiro antecipado.");
          return;
        }

        D.convert(state, user, id, {
          mode: modalidade,
          amount: valor,
          due: diaVencimento,
        });
        save();
        closeModal();
        render();
        adherence(id);
        toast("Contato convertido em doador ativo.");
      },
      "Confirmar adesão",
    );
    const modeSelect = $f("[name=mode]"),
      amountField = $f("[name=amount]"),
      dueField = $f("[name=due]"),
      dueHelp = $f("#f-due-help");
    amountField.oninput = () => {
      formatWithCursor(amountField, D.sanitizeCurrencyInput, /[\d,]/);
      if (amountField.getAttribute("aria-invalid")) {
        const v = D.parseCurrencyBRL(amountField.value);
        if (Number.isFinite(v) && v > 0 && v <= 999999999999.99) {
          setFieldError("amount", "");
        }
      }
    };
    amountField.onblur = () => {
      const raw = String(amountField.value || "").trim();
      if (!raw) {
        setFieldError(
          "amount",
          "Informe um valor maior que zero (ex.: 50,00).",
        );
        return;
      }
      const v = D.parseCurrencyBRL(raw);
      if (!Number.isFinite(v) || v <= 0) {
        setFieldError(
          "amount",
          "Informe um valor maior que zero (ex.: 50,00).",
        );
      } else if (v > 999999999999.99) {
        setFieldError("amount", "Informe um valor até 999.999.999.999,99.");
      } else {
        amountField.value = D.formatCurrencyInput(v);
        setFieldError("amount", "");
      }
    };
    dueField.closest(".field").hidden = modeSelect.value !== "Recorrente";
    dueField.required = modeSelect.value === "Recorrente";
    dueField.disabled = modeSelect.value !== "Recorrente";
    if (dueHelp) dueHelp.hidden = modeSelect.value !== "Recorrente";
    modeSelect.onchange = () => {
      const recurring = modeSelect.value === "Recorrente";
      dueField.closest(".field").hidden = !recurring;
      dueField.required = recurring;
      dueField.disabled = !recurring;
      if (dueHelp) dueHelp.hidden = !recurring;
      if (!recurring) dueField.value = "";
    };
  }
  function adherence(id) {
    const c = findContactById(id);
    if (!c || !c.plan) {
      throw Error("Este contato não possui plano de adesão confirmado.");
    }
    const canUseServerPdf =
      typeof fetch === "function" &&
      (isUuid(c.id) || serverContactCache.has(c.id));
    const receiptFile = c.plan.receiptFile;
    const integrityNote = receiptFile
      ? `<p class="muted" style="font-size:11px;margin-top:8px">Arquivo registrado: <code>${esc(receiptFile.nomeOriginal)}</code> · SHA-256: <code>${esc(String(receiptFile.hashSha256 || "").slice(0, 16))}…</code></p>`
      : "";
    modal(
      "Comprovante de adesão",
      `<div class="receipt">${brand()}<div class="eyebrow">Cuidar, contribuir, transformar</div><h2>Compromisso de contribuição</h2><p>${esc(c.name)} · ${esc(c.type || "PF")}${c.document ? " · " + esc(D.formatDocument(c.document, c.type)) : ""}</p><p>${esc(c.email || D.formatPhone(c.phone) || "Sem contato informado")}</p><strong class="amount">${money(c.plan.amount)}</strong><dl class="details"><div><dt>Modalidade</dt><dd>${esc(c.plan.mode)}</dd></div><div><dt>Adesão</dt><dd>${monthLabel(c.plan.since)}</dd></div><div><dt>Vencimento</dt><dd>${c.plan.due ? "Todo dia " + c.plan.due : "Contribuição única"}</dd></div><div><dt>Situação</dt><dd>${esc(c.plan.status)}</dd></div></dl><p>Obrigado por caminhar com a Luz da Esperança.</p><small>Aviso legal: este termo de adesão institucional não comprova liquidação financeira de doação.</small>${integrityNote}</div>`,
      button("Fechar", "close") +
        (canUseServerPdf
          ? button("Imprimir", "print", "", "secondary") +
            button(
              "Baixar comprovante PDF",
              "download-adherence-pdf",
              c.id,
              "",
              "download",
            )
          : button("Imprimir / salvar PDF", "print", "", "", "download")),
    );
  }
  async function downloadAdherencePdf(id) {
    const c = findContactById(id);
    if (!c || !c.plan) {
      toast("Este contato não possui plano de adesão confirmado.", "error");
      return;
    }
    if (typeof fetch !== "function") {
      window.print();
      return;
    }
    const reqId = ++currentAdherenceReqId;
    try {
      const genRes = await fetch(`/api/contacts/${id}/comprovante-adesao`, {
        method: "POST",
        headers: {
          "Idempotency-Key": generateIdempotencyKey(),
        },
        cache: "no-store",
      });
      if (!user || reqId !== currentAdherenceReqId) return;
      if (genRes.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const meta = await genRes.json().catch(() => ({}));
      if (!user || reqId !== currentAdherenceReqId) return;
      if (!genRes.ok || !meta.arquivo) {
        toast(
          meta.error ||
            "Não foi possível gerar o comprovante de adesão em PDF.",
          "error",
        );
        return;
      }

      const updatedPlan = { ...c.plan, receiptFile: meta.arquivo };
      const updatedContact = { ...c, plan: updatedPlan };
      serverContactCache.set(id, updatedContact);
      if (activeProfileContact && activeProfileContact.id === id) {
        activeProfileContact = updatedContact;
      }
      if (Array.isArray(serverContacts)) {
        const idx = serverContacts.findIndex((x) => x.id === id);
        if (idx >= 0) serverContacts[idx] = updatedContact;
      }

      const pdfRes = await fetch(`/api/contacts/${id}/comprovante-adesao`, {
        cache: "no-store",
      });
      if (!user || reqId !== currentAdherenceReqId) return;
      if (pdfRes.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      if (!pdfRes.ok) {
        const errData = await pdfRes.json().catch(() => ({}));
        toast(
          errData.error ||
            "Não foi possível baixar o PDF do comprovante de adesão.",
          "error",
        );
        return;
      }
      const pdfBytes = await pdfRes.arrayBuffer();
      if (!user || reqId !== currentAdherenceReqId) return;

      download(
        meta.arquivo.nomeOriginal || "comprovante-adesao.pdf",
        pdfBytes,
        "application/pdf",
      );
      adherence(id);
      toast("Comprovante institucional de adesão gerado e baixado em PDF.");
    } catch (err) {
      if (!user || reqId !== currentAdherenceReqId) return;
      toast(
        err?.message || "Não foi possível baixar o comprovante de adesão.",
        "error",
      );
    }
  }
  function interactionForm(id) {
    const nowLocal = new Date(
      Date.now() - new Date().getTimezoneOffset() * 60000,
    )
      .toISOString()
      .slice(0, 16);
    formModal(
      "Cultive esse relacionamento",
      `${selectField("Como foi o contato?", "channel", ["Telefone", "WhatsApp", "Reunião presencial", "E-mail"], "", "Selecione o canal")}<div class="field"><label for="f-date">Data e hora do contato *</label><input id="f-date" name="date" type="datetime-local" value="${nowLocal}" required max="${nowLocal}"></div><div class="field"><label for="f-summary">Resumo/detalhes *</label><textarea id="f-summary" name="summary" required maxlength="3000" placeholder="Conte o que foi conversado e os próximos passos."></textarea><small id="f-summary-count" class="muted">0 / 3000</small></div><small>Este registro preserva o histórico e identifica o operador responsável.</small>`,
      async (d) => {
        if (!d.channel) throw Error("Selecione o canal do contato.");
        if (!d.date) throw Error("Informe a data e hora do contato.");
        const interactionDate = new Date(d.date);
        if (Number.isNaN(interactionDate.getTime())) {
          throw Error("Data/hora inválida.");
        }
        if (interactionDate > new Date()) {
          throw Error("A data do contato não pode ser futura.");
        }
        const summary = String(d.summary ?? "").trim();
        if (!summary) throw Error("Informe o resumo da conversa.");
        if (summary.length > 3000) {
          throw Error("O resumo não pode ultrapassar 3000 caracteres.");
        }

        const response = await fetch(`/api/contacts/${id}/interacoes`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": generateIdempotencyKey(),
          },
          body: JSON.stringify({
            canal: d.channel,
            ocorridoEm: interactionDate.toISOString(),
            resumo: summary,
          }),
        });
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw Error(
            result.error || "Não foi possível registrar a interação.",
          );
        }

        closeModal();
        await profile(id);
        toast("Interação registrada no histórico.");
      },
      "Registrar interação",
    );
    const summaryEl = $f("#f-summary");
    const counterEl = $f("#f-summary-count");
    if (summaryEl && counterEl) {
      counterEl.textContent = `${summaryEl.value.length} / 3000`;
      summaryEl.oninput = () => {
        counterEl.textContent = `${summaryEl.value.length} / 3000`;
      };
    }
    const dateInput = $f("#f-date");
    if (dateInput) {
      const updateMax = () =>
        new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 16);
      dateInput.max = updateMax();
      dateInput.onchange = dateInput.oninput = () => {
        const selected = new Date(dateInput.value);
        if (!Number.isNaN(selected.getTime()) && selected > new Date()) {
          dateInput.value = updateMax();
        }
      };
    }
  }
  function contactMailForm(id) {
    const c =
      (activeProfileContact?.id === id ? activeProfileContact : null) ||
      serverContactCache.get(id) ||
      findContactById(id);
    if (!c) throw Error("Contato não encontrado.");

    const optOutRec = c.optOutDetails || getActiveOptOutRec(state, id);
    const hasOptOut = !!(c.optOut || optOutRec);
    if (hasOptOut) {
      throw Error(
        "Envio recusado: contato descadastrado (opt-out ativo) para e-mail.",
      );
    }
    if (!c.email || !String(c.email).trim()) {
      throw Error("Este contato não possui e-mail cadastrado.");
    }

    const onServer = typeof fetch === "function" && isUuid(c.id);
    let lastPayload = "";
    let idempotencyKey = "";

    formModal(
      "Enviar mensagem individual",
      `<div class="notice green" style="margin-bottom:16px">Para <b>${esc(c.name)}</b> &lt;${esc(c.email)}&gt;</div>${field("Assunto da mensagem *", "subject", "", "text", 'required maxlength="180" placeholder="Ex.: Agradecimento e próximos passos"')}<div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" required maxlength="10000" rows="6" placeholder="Escreva sua mensagem personalizada para este contato…"></textarea><small id="f-body-count" class="muted">0 / 10000</small></div><small>O envio respeita a trava de opt-out, é registrado no Hub Central de Envios e aparece na linha do tempo.</small>`,
      async (d) => {
        const subject = String(d.subject ?? "").trim();
        const body = String(d.body ?? "").trim();
        if (!subject) throw Error("Informe o assunto da mensagem.");
        if (/[\r\n\0]/.test(subject)) {
          throw Error("O assunto contém caracteres inválidos.");
        }
        if (subject.length > 180) {
          throw Error("O assunto não pode ultrapassar 180 caracteres.");
        }
        if (!body) throw Error("Informe o conteúdo da mensagem.");
        if (body.length > 10000) {
          throw Error("A mensagem não pode ultrapassar 10000 caracteres.");
        }

        if (onServer) {
          const reqId = ++currentContactEmailReqId;
          const payloadObj = { assunto: subject, mensagem: body };
          const serialized = JSON.stringify(payloadObj);
          if (!idempotencyKey || serialized !== lastPayload) {
            idempotencyKey = generateIdempotencyKey();
            lastPayload = serialized;
          }

          const response = await fetch(`/api/contacts/${id}/email`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": idempotencyKey,
            },
            body: serialized,
          });
          if (!user || reqId !== currentContactEmailReqId) return;
          if (response.status === 401) {
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const result = await response.json().catch(() => ({}));
          if (!user || reqId !== currentContactEmailReqId) return;
          if (
            response.status === 503 &&
            result.code === "DATABASE_NOT_CONFIGURED"
          ) {
            activeUser();
            if (!state.contacts.some((item) => item.id === c.id)) {
              state.contacts.push({
                ...c,
                history: Array.isArray(c.history) ? [...c.history] : [],
                payments: Array.isArray(c.payments) ? [...c.payments] : [],
              });
            }
            D.send(state, user, [id], subject, body);
            save();
            render();
            await profile(id);
            if (!user || reqId !== currentContactEmailReqId) return;
            if ($f("#modal-form")) closeModal();
            toast("E-mail individual registrado na linha do tempo.");
            return;
          }
          if (!response.ok) {
            if (response.status === 409 && result.code === "CONTACT_OPT_OUT") {
              await profile(id);
              if (!user || reqId !== currentContactEmailReqId) return;
              toast(
                result.error ||
                  "Envio recusado: contato descadastrado (opt-out ativo) para e-mail.",
                "error",
              );
              return;
            }
            throw Error(result.error || "Não foi possível enviar o e-mail.");
          }

          await profile(id);
          if (!user || reqId !== currentContactEmailReqId) return;
          if ($f("#modal-form")) closeModal();
          toast("E-mail individual enviado e registrado na linha do tempo.");
          return;
        }

        activeUser();
        D.send(state, user, [id], subject, body);
        save();
        closeModal();
        render();
        await profile(id);
        toast("E-mail individual registrado na linha do tempo.");
      },
      "Enviar e-mail",
    );

    const bodyEl = $f("#f-body");
    const counterEl = $f("#f-body-count");
    if (bodyEl && counterEl) {
      counterEl.textContent = `${bodyEl.value.length} / 10000`;
      bodyEl.oninput = () => {
        counterEl.textContent = `${bodyEl.value.length} / 10000`;
      };
    }
  }
  function responseForm(id) {
    formModal(
      "Escutar também faz parte",
      `${selectField("Classificação da resposta", "classification", ["Positiva", "Negativa", "Pedido de descadastro"], "Positiva")}<div class="field"><label for="f-message">Conteúdo da resposta *</label><textarea id="f-message" name="message" required maxlength="3000" placeholder="Registre a resposta recebida."></textarea></div>`,
      async (d) => {
        const content = String(d.message ?? "").trim();
        if (!content) throw Error("Informe o conteúdo da resposta.");
        if (content.length > 3000) {
          throw Error(
            "O conteúdo da resposta não pode ultrapassar 3000 caracteres.",
          );
        }
        const isOptOut = d.classification === "Pedido de descadastro";
        const response = await fetch(`/api/contacts/${id}/respostas`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": generateIdempotencyKey(),
          },
          body: JSON.stringify({
            classificacao: d.classification,
            conteudo: content,
          }),
        });
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw Error(result.error || "Não foi possível registrar a resposta.");
        }

        if (isOptOut) {
          selectedContacts.delete(id);
          lastContactsRequestKey = "";
          if (isContactsListingPage()) await fetchServerContacts(true);
        }
        closeModal();
        await profile(id);
        toast(
          isOptOut
            ? "Descadastro registrado. Novos envios serão bloqueados."
            : "Resposta registrada.",
        );
      },
      "Registrar resposta",
    );
  }

  function optOutForm(id) {
    const c = findContactById(id);
    if (!c) throw Error("Contato não encontrado.");
    formModal(
      "Registrar opt-out",
      `<p class="notice red">Esta ação é sensível. Ao confirmar, o contato será marcado com opt-out ativo e envios (imediatos e agendados) serão bloqueados.</p><div class="field"><label for="f-motivo">Motivo/observação (opcional)</label><textarea id="f-motivo" name="motivo" maxlength="1000" placeholder="Informe o motivo ou observação opcional."></textarea></div>`,
      async (d) => {
        activeUser();
        const reason =
          String(d.motivo ?? "").trim() ||
          "Pedido de descadastro registrado manualmente";
        const response = await fetch(`/api/contacts/${id}/respostas`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": generateIdempotencyKey(),
          },
          body: JSON.stringify({
            classificacao: "descadastro",
            conteudo: reason,
          }),
        });
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw Error(result.error || "Não foi possível registrar o opt-out.");
        }

        selectedContacts.delete(id);
        lastContactsRequestKey = "";
        closeModal();
        if (isContactsListingPage()) await fetchServerContacts(true);
        await profile(id);
        toast("Opt-out registrado com sucesso.");
      },
      "Confirmar opt-out",
    );
  }
  function statusForm(id) {
    const c = findContactById(id);
    if (!c || !c.plan) {
      throw Error("Este contato não possui plano de adesão confirmado.");
    }
    const isServerPlan =
      typeof fetch === "function" && isUuid(c.id) && isUuid(c.plan.id);

    if (isServerPlan) {
      if (c.plan.mode !== "Recorrente") {
        modal(
          "Suspensões do plano",
          `<p class="notice">${esc(c.name)} possui plano <strong>${esc(c.plan.mode)}</strong> (${esc(c.plan.status)}).</p><p class="notice">Somente planos recorrentes podem receber suspensões temporais. Recebimentos já registrados e o histórico permanecem preservados.</p>`,
          button("Fechar", "close"),
        );
        return;
      }

      const planId = c.plan.id;
      const reqId = ++currentSuspensionReqId;
      const formatSuspensionDate = (iso) =>
        iso ? date(String(iso).slice(0, 10)) : "Indeterminado";
      let lastPayload = "";
      let idempotencyKey = "";

      formModal(
        "Cuidar do ciclo do doador · Suspensões",
        `<p class="notice green">${esc(c.name)} · ${esc(c.plan.mode)} (${money(c.plan.amount)}) · Situação atual: <strong>${esc(c.plan.status)}</strong></p><div id="plan-suspensions-list" style="margin-bottom:14px"><p class="muted" role="status">Carregando suspensões registradas…</p></div><div class="form-grid">${field("Início da suspensão *", "inicioEm", D.today(), "date", "required")}${field("Fim da suspensão (opcional)", "fimEm", "", "date")}<div class="full"><small class="muted">Deixe o fim em branco para suspensão sem data de término definida.</small></div></div><p class="notice">Suspensões inativam apenas competências recorrentes agendadas no intervalo [início, fim). Débitos anteriores e recebimentos já registrados permanecem preservados. Sobreposição de períodos é bloqueada.</p><div class="field"><label for="f-motivo">Motivo da suspensão *</label><textarea id="f-motivo" name="motivo" required maxlength="500"></textarea></div>`,
        async (d) => {
          const inicioEm = String(d.inicioEm || "").trim();
          const fimEmRaw = String(d.fimEm || "").trim();
          const fimEm = fimEmRaw || null;
          const motivo = String(d.motivo || "").trim();
          if (!inicioEm) {
            throw Error("Informe uma data de início válida para a suspensão.");
          }
          if (fimEm && fimEm <= inicioEm) {
            throw Error("O fim da suspensão deve ser posterior ao início.");
          }
          if (!motivo) {
            throw Error("Informe o motivo da suspensão.");
          }
          if (motivo.length > 500) {
            throw Error(
              "O motivo da suspensão deve ter no máximo 500 caracteres.",
            );
          }

          const payloadKey = JSON.stringify([inicioEm, fimEm, motivo]);
          if (payloadKey !== lastPayload) {
            lastPayload = payloadKey;
            idempotencyKey = generateIdempotencyKey();
          }

          const response = await fetch(`/api/plans/${planId}/suspensions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify({ inicioEm, fimEm, motivo }),
          });
          if (response.status === 401) {
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const result = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw Error(
              result.error || "Não foi possível registrar a suspensão.",
            );
          }

          serverContactCache.delete(id);
          lastContactsRequestKey = "";
          closeModal();
          if (isContactsListingPage()) await fetchServerContacts(true);
          await profile(id);
          const inativadas = Number(result.inativadas || 0);
          toast(
            inativadas > 0
              ? `Suspensão registrada (${inativadas} competência(s) agendada(s) inativada(s)).`
              : "Suspensão registrada e histórico preservado.",
          );
        },
        "Registrar suspensão",
      );

      fetch(`/api/plans/${planId}/suspensions`, { cache: "no-store" })
        .then(async (res) => {
          if (!user || reqId !== currentSuspensionReqId) return;
          if (res.status === 401) {
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const listEl = $("#plan-suspensions-list");
          if (!listEl) return;
          if (!res.ok) {
            listEl.markup =
              '<p class="muted">Não foi possível carregar suspensões anteriores.</p>';
            return;
          }
          const data = await res.json().catch(() => ({}));
          if (!user || reqId !== currentSuspensionReqId) return;
          const items = Array.isArray(data.suspensions) ? data.suspensions : [];
          listEl.markup = items.length
            ? `<div class="notice"><strong>Suspensões registradas (${items.length}):</strong>${items
                .map(
                  (s) =>
                    `<div class="list-row" style="margin-top:6px"><span>${esc(formatSuspensionDate(s.inicioEm))} → ${esc(formatSuspensionDate(s.fimEm))}</span></div>`,
                )
                .join("")}</div>`
            : '<p class="muted">Nenhuma suspensão registrada para este plano.</p>';
        })
        .catch(() => {
          if (!user || reqId !== currentSuspensionReqId) return;
          const listEl = $("#plan-suspensions-list");
          if (listEl) {
            listEl.markup =
              '<p class="muted">Não foi possível carregar suspensões anteriores.</p>';
          }
        });
      return;
    }

    formModal(
      "Cuidar do ciclo do doador",
      `${selectField("Novo status", "status", D.DONOR_STATUSES, c.plan.status)}${field("Data do evento", "date", D.today(), "date", `required max="${D.today()}"`)}<p class="notice">Suspenso interrompe competências cujo vencimento ocorre entre a suspensão (inclusive) e a retomada (exclusive). Débitos anteriores permanecem. Recebimentos não reativam automaticamente o doador.</p><div class="field"><label for="f-reason">Motivo da alteração *</label><textarea id="f-reason" name="reason" required maxlength="2000"></textarea></div>`,
      (d) => {
        if (d.date > D.today()) throw Error("A data não pode ser futura.");
        if (!d.reason.trim()) throw Error("Informe o motivo.");
        D.changeStatus(state, user, id, d);
        save();
        closeModal();
        render();
        profile(id);
        toast("Status atualizado e histórico preservado.");
      },
      "Atualizar status",
    );
  }
  function paymentForm(id = "", period = "", draft = null) {
    const c = state.contacts.find((c) => c.id === id),
      pending = D.pending(state).find(
        (p) => p.contactId === id && p.period === period,
      ),
      d = draft || {
        contactId: id,
        amount: pending?.amount || c?.plan?.amount || "",
        date: D.today(),
        period: period || D.month(),
        destination: "Obras sociais",
      };
    formModal(
      "Registrar doação recebida",
      `<div class="step-label">1 de 2 · Doação já recebida</div><div class="form-grid">${selectField(
        "Doador *",
        "contactId",
        state.contacts.filter((c) => c.plan).map((c) => [c.id, c.name]),
        d.contactId,
        "Selecione um doador",
      )}${field("Valor recebido (R$) *", "amount", d.amount ? D.formatCurrencyInput(d.amount) || d.amount : "", "text", 'required inputmode="decimal" maxlength="18" placeholder="0,00"')}${field("Data do pagamento *", "date", d.date, "date", 'required max="' + D.today() + '"')}${field("Competência mensal *", "period", d.period, "month", "required")}${selectField("Destinação do recurso", "destination", D.DESTINATIONS, d.destination)}<div class="full"><small>Informe o valor que já foi efetivamente recebido, em reais, e a data do pagamento. Este registro gera o recebimento e o recibo da doação.</small></div></div>`,
      (data) => {
        if (!data.contactId) {
          const err = Error("Selecione um doador.");
          err.field = "contactId";
          throw err;
        }
        const amount = D.parseCurrencyBRL(data.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          const err = Error("Informe um valor maior que zero (ex.: 50,00).");
          err.field = "amount";
          throw err;
        }
        paymentStepTwo({ ...data, amount });
      },
      "Continuar",
    );
    const pick = $f("[name=contactId]"),
      payAmount = $f("[name=amount]");
    payAmount.oninput = () => {
      formatWithCursor(payAmount, D.sanitizeCurrencyInput, /[\d,]/);
      if (payAmount.getAttribute("aria-invalid")) {
        const v = D.parseCurrencyBRL(payAmount.value);
        if (Number.isFinite(v) && v > 0) setFieldError("amount", "");
      }
    };
    payAmount.onblur = () => {
      const raw = String(payAmount.value || "").trim();
      const v = D.parseCurrencyBRL(raw);
      if (!Number.isFinite(v) || v <= 0) {
        setFieldError(
          "amount",
          "Informe um valor maior que zero (ex.: 50,00).",
        );
      } else {
        payAmount.value = D.formatCurrencyInput(v);
        setFieldError("amount", "");
      }
    };
    pick.required = true;
    pick.onchange = () => {
      const donor = state.contacts.find((c) => c.id === pick.value);
      if (donor) {
        payAmount.value = D.formatCurrencyInput(donor.plan.amount);
        setFieldError("amount", "");
        $f("[name=period]").min = donor.plan.since;
        $f("[name=period]").closest(".field").hidden =
          donor.plan.mode === "Pontual";
        $f("[name=period]").required = donor.plan.mode === "Recorrente";
      }
    };
    if (c) {
      $f("[name=period]").min = c.plan.since;
      $f("[name=period]").closest(".field").hidden = c.plan.mode === "Pontual";
      $f("[name=period]").required = c.plan.mode === "Recorrente";
    }
  }
  function fileData(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () =>
        resolve({ name: file.name, type: file.type, data: r.result });
      r.onerror = () => reject(Error("Não foi possível ler o arquivo."));
      r.readAsDataURL(file);
    });
  }
  function paymentStepTwo(d) {
    formModal(
      "Vincule o comprovante",
      `<div class="step-label">2 de 2 · Identificação do recebimento</div><div class="notice green">${esc(state.contacts.find((c) => c.id === d.contactId).name)} · <b>${money(d.amount)}</b> · ${date(d.date)}</div>${field("Código / referência Pix", "pix", "", "text", 'maxlength="180" placeholder="Identificador do recebimento"')}${field("Comprovante (opcional)", "attachment", "", "file", 'accept="image/png,image/jpeg,application/pdf"')}<small>Informe a referência Pix ou anexe um comprovante (PNG, JPG ou PDF, até 2 MB).</small><div style="margin-top:14px">${button("Voltar à contribuição", "payment-back", "", "quiet")}</div>`,
      async (data, f) => {
        const file = $f("[name=attachment]", f).files[0];
        if (
          file &&
          (file.size > 2 * 1024 * 1024 ||
            !["image/png", "image/jpeg", "application/pdf"].includes(file.type))
        )
          throw Error("Anexe PNG, JPG ou PDF de até 2 MB.");
        const attachment = file ? await fileData(file) : null,
          p = D.payment(state, user, { ...d, pix: data.pix, attachment });
        save();
        closeModal();
        render();
        receipt(p.id);
        toast("Doação registrada. Pendência e indicadores atualizados.");
      },
      "Confirmar recebimento",
    );
    $("[data-action=payment-back]").onclick = (e) => {
      e.stopPropagation();
      paymentForm(d.contactId, d.period, d);
    };
  }
  function receipt(id) {
    const p = state.payments.find((p) => p.id === id),
      c = state.contacts.find((c) => c.id === p.contactId);
    modal(
      "Recibo de contribuição",
      `<div class="receipt">${brand()}<div class="eyebrow">${p.receipt}</div><h2>Obrigado por espalhar esperança.</h2><p>Recebemos de <b>${esc(c.name)}</b> uma contribuição financeira para apoiar nossas obras sociais.</p><strong class="amount">${money(p.amount)}</strong><dl class="details"><div><dt>Data do pagamento</dt><dd>${date(p.date)}</dd></div><div><dt>Competência</dt><dd>${monthLabel(p.period)}</dd></div><div><dt>Modalidade</dt><dd>${p.mode}</dd></div><div><dt>Destinação</dt><dd>${esc(p.destination)}</dd></div><div><dt>Referência Pix</dt><dd>${esc(p.pix || "Comprovante anexo")}</dd></div><div><dt>Responsável pelo registro</dt><dd>${esc(p.actorName)} · ${time(p.at)}</dd></div></dl>${p.attachment ? button("Baixar comprovante · " + esc(p.attachment.name), "attachment", p.id, "secondary small", "download") : ""}<p>Centro Espírita e Obras Sociais Luz da Esperança<br>Parnaíba, PI</p></div>`,
      button("Fechar", "close") +
        button("Enviar por e-mail", "receipt-email", id, "secondary", "mail") +
        button("Imprimir / salvar PDF", "print", "", "", "download"),
    );
  }
  function listForm(id = "") {
    const onServer = !listsDemoMode;
    const l = onServer
      ? serverListById(id)
      : state.lists.find((l) => l.id === id);
    formModal(
      l ? "Editar lista" : "Uma nova rede de conexões",
      `${field("Nome da lista *", "name", l?.name || "", "text", `required maxlength="${onServer ? 180 : 120}"`)}${onServer ? field("Categoria dos contatos", "category", l?.category || "", "text", 'maxlength="100" placeholder="Sem categoria"') : field("Categoria dos contatos *", "category", l?.category || "", "text", 'required maxlength="80"')}<div class="field"><label for="f-description">Descrição da lista</label><textarea id="f-description" name="description" maxlength="${onServer ? 2000 : 1500}">${esc(l?.description || "")}</textarea></div>`,
      async (d) => {
        if (onServer) {
          // Categoria em branco assume "Sem categoria" no servidor (PB-022).
          if (!d.name.trim()) throw Error("Informe o nome da lista.");
          const saved = await saveServerList(l?.id || "", {
            name: d.name,
            category: d.category,
            description: d.description,
          });
          if (!saved) return;
          closeModal();
          render();
          toast(l ? "Lista atualizada." : "Lista criada.");
          return;
        }
        if (!d.name.trim() || !d.category.trim())
          throw Error("Informe nome e categoria.");
        if (l) Object.assign(l, d);
        else
          state.lists.unshift({ ...d, id: D.uid(), contacts: [], imports: [] });
        D.audit(
          state,
          user,
          l ? "Lista atualizada" : "Lista criada",
          null,
          d.name,
        );
        save();
        closeModal();
        render();
        toast("Lista salva.");
      },
      "Salvar lista",
    );
  }
  // PB-023 / PB-025: detalhe persistido da lista e relatório de importação assíncrona.
  let listDetailFilters = { q: "", funnel: "" };
  async function serverListDetail(id, keepFilters = false) {
    if (!keepFilters) listDetailFilters = { q: "", funnel: "" };
    const reqId = ++currentListDetailReqId;
    const params = new URLSearchParams();
    if (listDetailFilters.q) params.set("q", listDetailFilters.q);
    if (listDetailFilters.funnel)
      params.set("funnel", listDetailFilters.funnel);
    let data;
    try {
      const res = await fetch(
        `/api/lists/${id}/contacts?${params.toString()}`,
        {
          cache: "no-store",
        },
      );
      if (res.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw Error(data.error || "Não foi possível abrir a lista.");
    } catch (err) {
      if (user && reqId === currentListDetailReqId) toast(err.message, "error");
      return;
    }
    if (!user || reqId !== currentListDetailReqId) return;
    renderServerListDetail(data);
  }
  function renderServerListDetail({
    list: l,
    members = [],
    totalMembers = 0,
    lastImport = null,
  }) {
    // Mantém o card do catálogo coerente com o detalhe (ex.: outro operador já desvinculou).
    const cached = serverListById(l.id);
    if (cached && cached.contactCount !== l.contactCount) {
      cached.contactCount = l.contactCount;
      if (page === "lists") render();
    }
    const filtered = Boolean(listDetailFilters.q || listDetailFilters.funnel);
    const importStatus = {
      pendente: "Aguardando processamento",
      processando: "Em processamento",
      concluida: "Concluída",
      falhou: "Falhou",
    };
    const rows = members
      .map(
        (m) =>
          `<tr><td><strong>${esc(m.name)}</strong><small class="automation-meta">${esc(m.email || "Sem e-mail")}</small></td><td>${esc(m.origin || "—")} · ${esc(m.funnel)}</td><td>${time(m.linkedAt)}</td><td><button class="icon-button" data-action="remove-list-contact" data-id="${esc(l.id + "|" + m.contactId)}" aria-label="Desvincular ${esc(m.name)} da lista" title="Desvincular da lista">${icon("close")}</button></td></tr>`,
      )
      .join("");
    const importBlock = lastImport
      ? `<h3 style="margin:22px 0 10px">Último lote importado</h3><div class="notice ${lastImport.status === "falhou" ? "red" : "green"}">${esc(importStatus[lastImport.status] || lastImport.status)} · ${time(lastImport.createdAt)} — ${lastImport.imported} importados · ${lastImport.duplicates} duplicados · ${lastImport.invalid} inválidos${lastImport.totalLines !== null ? ` de ${lastImport.totalLines} linhas` : ""}</div><div class="flex" style="flex-wrap:wrap;margin-bottom:10px">${button("Ver relatório linha a linha", "import-report", `${lastImport.id}|${l.id}`, "secondary small", "file")}${lastImport.status === "pendente" || lastImport.status === "processando" ? button("Atualizar status", "import-refresh", l.id, "quiet small") : ""}</div>${lastImport.discarded.length ? `<details><summary>Ver registros descartados</summary><p style="font-size:11px;margin-top:10px">${lastImport.discarded.map((r) => `Linha ${r.line}: ${esc(r.reason)}`).join("<br>")}</p></details>` : ""}`
      : `<p class="muted" style="margin-top:18px">Nenhum lote importado para esta lista.</p>`;
    modal(
      esc(l.name),
      `<p class="muted" style="margin-bottom:12px">${esc(l.description)}</p><div class="flex" style="flex-wrap:wrap;margin-bottom:16px">${badge(l.category, "gold")}${l.status === "arquivada" ? badge("Arquivada", "gray") : ""}<span class="muted">${l.contactCount} ${l.contactCount === 1 ? "contato vinculado" : "contatos vinculados"}</span>${l.status !== "arquivada" ? button("Importar CSV / Excel", "import", l.id, "small", "upload") + button("Adicionar contatos", "list-contacts", l.id, "secondary small", "plus") : ""}${button("Editar lista", "list", l.id, "quiet small", "edit")}</div><form class="filters" id="list-detail-filters" data-list-id="${esc(l.id)}"><div class="search">${icon("search")}<input name="q" type="search" aria-label="Buscar contatos da lista" placeholder="Buscar por nome ou e-mail…" value="${esc(listDetailFilters.q)}"></div><select name="funnel" aria-label="Filtrar por funil"><option value="">Todos os funis</option>${["Inbound", "Outbound"].map((f) => `<option${f === listDetailFilters.funnel ? " selected" : ""}>${f}</option>`).join("")}</select><button class="btn secondary small" type="submit">Filtrar</button></form>${members.length ? `<div class="table-wrap"><table><thead><tr><th>Contato</th><th>Origem</th><th>Na lista desde</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>${totalMembers > members.length ? `<p class="muted">Exibindo ${members.length} de ${totalMembers} contatos. Refine a busca.</p>` : ""}` : empty(filtered ? "Nenhum contato encontrado para estes filtros." : "Esta lista ainda não tem contatos vinculados.")}${importBlock}`,
      "",
      true,
    );
    const form = $("#list-detail-filters");
    if (form)
      form.onsubmit = (e) => {
        e.preventDefault();
        listDetailFilters = {
          q: String($('[name="q"]', form).value || "").trim(),
          funnel: $('[name="funnel"]', form).value,
        };
        serverListDetail(l.id, true);
      };
  }
  function listDetail(id) {
    if (!listsDemoMode) {
      if (!serverListById(id))
        throw Error("Lista não encontrada. Atualize a página.");
      serverListDetail(id);
      return;
    }
    const l = state.lists.find((l) => l.id === id);
    modal(
      esc(l.name),
      `<p class="muted" style="margin-bottom:20px">${esc(l.description)}</p><div class="flex" style="flex-wrap:wrap;margin-bottom:20px">${button("Importar CSV / Excel", "import", id, "", "upload")}${button("Adicionar contatos", "list-contacts", id, "secondary", "plus")}${button("Criar campanha", "campaign", id, "secondary", "mail")}${button("Editar lista", "list", id, "quiet", "edit")}</div><div class="table-wrap"><table><thead><tr><th>Contato</th><th>Envios</th><th></th></tr></thead><tbody>${l.contacts
        .map((id) => state.contacts.find((c) => c.id === id))
        .filter(Boolean)
        .map(
          (c) =>
            `<tr><td>${contactCell(c)}</td><td>${badge(c.optOut ? "Descadastrado" : c.email ? "Elegível" : "Sem e-mail", c.optOut ? "gray" : "")}</td><td><button class="icon-button" data-action="remove-list-contact" data-id="${l.id + "|" + c.id}" aria-label="Remover da lista">${icon("close")}</button></td></tr>`,
        )
        .join(
          "",
        )}</tbody></table></div>${!l.contacts.length ? empty("Importe um arquivo ou adicione contatos da sua rede.") : ""}${l.imports.length ? `<h3 style="margin:22px 0 10px">Última importação</h3><div class="notice green">${l.imports[0].imported} importados · ${l.imports[0].duplicates} duplicados · ${l.imports[0].invalid} inválidos</div>${l.imports[0].rows.length ? `<details><summary>Ver registros descartados</summary><p style="font-size:11px;margin-top:10px">${l.imports[0].rows.map(esc).join("<br>")}</p></details>` : ""}` : ""}`,
      "",
      true,
    );
  }
  function enrollmentInfo(c) {
    if (!isEnrolled(c)) return "";
    const since = c.plan.adheredAt,
      days = since
        ? Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 86400000))
        : null;
    return `<p class="notice enrolled-alert"><b>Sócio Inscrito · Doador</b><br>Colabora com a Luz da Esperança. Nenhuma doação financeira registrada.<br>${since ? "Adesão: " + date(since) + " · " + days + " dias desde a adesão" : "Data de adesão não disponível"}</p>`;
  }
  function contactTasks(c) {
    const ts = state.tasks.filter((t) => t.contactId === c.id);
    return ts.length
      ? `<section class="contact-tasks"><h3>Acompanhamento</h3>${ts.map((t) => `<div class="list-row"><div><p>${esc(t.text)}</p><small>${t.due ? "Prazo: " + date(t.due) : date(t.at)} · ${esc(state.users.find((u) => u.id === t.owner)?.name || "Equipe")} · ${t.done ? "Concluído" : "Pendente"}</small></div>${!t.done ? button("Concluir", "task-done", t.id, "quiet small", "check") : ""}</div>`).join("")}</section>`
      : "";
  }
  function intakeSummary(c) {
    D.ensureExtensions(state);
    const run = state.intakeRuns.find((r) => r.contactId === c.id);
    if (!run) return "";
    return `<section class="intake-summary"><h3>Resultado do pós-cadastro</h3><small>${run.rule ? esc(run.rule.name) + " · versão " + run.rule.version + " · Configurada por " + esc(run.rule.updatedByName) : "Nenhuma ação operacional configurada."}</small>${run.actions.map((x) => `<p>${badge(x.status, x.status === "falha" || x.status === "bloqueada" ? "red" : "")} ${esc(x.type)} · ${esc(x.detail)}<small class="automation-meta">${time(x.at)} · Sistema</small></p>`).join("")}${run.actions.some((x) => x.status === "falha") ? button("Recuperar ações com falha", "intake-retry", run.id, "secondary small") : ""}<p><small>Mensagens e respectivos resultados constam no histórico de automações e na linha do tempo.</small></p></section>`;
  }
  let rulesPanel = null,
    ruleEditor = null;
  function demoIntakeRulesHTML() {
    D.ensureExtensions(state);
    return `<section class="panel intake-rules"><div class="panel-header"><div><h2>Tratamento pós-cadastro</h2><p>Modo demonstração local (banco de dados não configurado).</p></div>${button("Nova regra pós-cadastro", "intake-new", "", "secondary small", "plus")}</div><div class="panel-body">${state.intakeRules.map((r) => `<article class="list-row"><div><h3>${esc(r.name)} ${badge(r.active ? "Ativa" : "Pausada", r.active ? "" : "gray")}</h3><p>${esc(r.origin)} · ${esc(r.direction)}</p><small>Versão ${esc(r.version)} · ${esc(r.updatedByName)}</small></div><div class="flex">${button("Editar", "intake-edit", r.id, "quiet small")}${r.active ? button("Pausar", "intake-pause", r.id, "secondary small") : button("Revisar e ativar", "intake-review", r.id, "secondary small")}</div></article>`).join("") || "<p>Nenhuma regra operacional configurada. As mensagens continuam nas regras de e-mail abaixo.</p>"}</div></section>`;
  }
  function intakeRulesHTML() {
    rulesPanel ??= createRulesPanel({
      admin: user.role === "Administrador",
      refresh: render,
      expire: () => logout("Sua sessão expirou. Entre novamente."),
      modal,
      closeModal,
      button,
      badge,
      esc,
      empty,
      fallbackHtml: demoIntakeRulesHTML,
    });
    ruleEditor ??= createRuleEditor({
      admin: user.role === "Administrador",
      formModal,
      modal,
      closeModal,
      canStart: () => rulesPanel.isReady(),
      field,
      selectField,
      esc,
      button,
      find: $,
      refresh: render,
      reload: () => rulesPanel.load(),
      expire: () => logout("Sua sessão expirou. Entre novamente."),
    });
    return (
      rulesPanel.html() + (rulesPanel.isDemoMode() ? "" : ruleEditor.html())
    );
  }
  // Editor local reservado à demonstração explícita sem banco configurado.
  function intakeForm(id = "", draft = null) {
    D.ensureExtensions(state);
    const r = draft ||
      state.intakeRules.find((r) => r.id === id) || {
        name: "",
        origin: "Site",
        direction: "Inbound",
        stage: "",
        owner: "",
        listId: "",
        taskText: "",
        days: 1,
      };
    formModal(
      "Regra de pós-cadastro",
      `<div class="step-label">1 de 2 · Origem e destino</div>${field("Nome da regra *", "name", r.name, "text", 'required maxlength="120"')}${selectField("Origem", "origin", D.ORIGINS, r.origin)}${selectField("Classificação", "funnel", ["Inbound", "Outbound"], r.direction)}${selectField(
        "Etapa inicial",
        "stage",
        D.STAGES.map((n, i) => [i, n]),
        r.stage,
        "Manter etapa do cadastro",
      )}`,
      (d) =>
        intakeActionsForm(id, {
          ...r,
          ...d,
          direction: D.inboundOnly(d.origin) ? "Inbound" : d.funnel,
        }),
      "Continuar",
    );
    bindOriginDirection();
  }
  function intakeActionsForm(id, r) {
    const owners = state.users.filter(
      (u) => u.active && (user.role === "Administrador" || u.id === user.id),
    );
    formModal(
      "Ações após o cadastro",
      `<div class="step-label">2 de 2 · Acompanhamento</div>${selectField(
        "Responsável fixo",
        "owner",
        owners.map((u) => [u.id, u.name]),
        r.owner,
        "Manter responsável do cadastro",
      )}${selectField(
        "Lista de entrada",
        "listId",
        state.lists.map((l) => [l.id, l.name]),
        r.listId,
        "Não incluir em lista",
      )}${field("Tarefa de acompanhamento", "taskText", r.taskText, "text", 'maxlength="500"')}${field("Prazo da tarefa (dias após cadastro)", "days", r.days, "number", 'required min="0" max="365" step="1"')}<p class="notice">As boas-vindas usam as regras de e-mail em Automações. Esta regra vale para novos cadastros após a ativação.</p>${button("Voltar", "intake-back-local", "", "quiet")}`,
      (d) => {
        const rule = D.saveIntake(state, user, { ...r, ...d }, id);
        save();
        intakeReview(rule.id);
      },
      "Salvar e revisar",
    );
    $("[data-action=intake-back-local]").onclick = (e) => {
      e.stopPropagation();
      intakeForm(id, {
        ...r,
        ...Object.fromEntries(runtime.formEntries($("#modal-form"))),
      });
    };
  }
  function intakeReview(id) {
    const r = state.intakeRules.find((r) => r.id === id);
    if (!r) throw Error("Regra não encontrada.");
    modal(
      "Revisar pós-cadastro",
      `<h3>${esc(r.name)}</h3><p class="notice">${esc(r.origin)} · ${esc(r.direction)}</p><dl class="details"><div><dt>Etapa inicial</dt><dd>${r.stage === "" ? "Manter cadastro" : esc(D.STAGES[r.stage])}</dd></div><div><dt>Responsável</dt><dd>${esc(state.users.find((u) => u.id === r.owner)?.name || "Manter cadastro")}</dd></div><div><dt>Lista de entrada</dt><dd>${esc(state.lists.find((l) => l.id === r.listId)?.name || "Nenhuma")}</dd></div><div><dt>Tarefa</dt><dd>${esc(r.taskText || "Nenhuma")}${r.taskText ? " · Prazo: " + r.days + " dias" : ""}</dd></div></dl><p>Mensagens usam AJ-03. Não há aplicação retroativa nem integração externa.</p>`,
      button("Fechar", "close") + button("Ativar regra", "intake-activate", id),
    );
  }
  function receiptEmailForm(id) {
    D.ensureExtensions(state);
    const snapshot = D.receiptSnapshot(state, id),
      c = state.contacts.find((c) => c.id === snapshot.contactId),
      last = state.receiptSends.find((r) => r.paymentId === id);
    formModal(
      "Enviar recibo por e-mail",
      `<p class="notice">Envio simulado. O recibo é representado como anexo PDF; nenhum arquivo será transmitido. O comprovante Pix não será incluído.</p>${last ? `<p>Último envio simulado: ${time(last.at)} · ${esc(last.recipient)}. Confirmar novamente registra um reenvio intencional.</p>` : ""}${c.optOut ? '<p class="notice red">Contato descadastrado. O envio está bloqueado; impressão/PDF continua disponível.</p>' : ""}${field("Destinatário *", "recipient", c.email, "email", 'required maxlength="150"')}${field("Assunto *", "subject", "Recibo " + snapshot.receipt, "text", 'required maxlength="180"')}<div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" required maxlength="5000">${esc("Olá, " + c.name + "! Segue o recibo da sua contribuição. Obrigado por apoiar a Luz da Esperança.")}</textarea></div><section class="receipt-preview"><h3>Recibo ${esc(snapshot.receipt)}</h3><p>${esc(snapshot.donor)} · ${money(snapshot.amount)}</p><p>${date(snapshot.date)} · Competência ${monthLabel(snapshot.period)}</p><p>${esc(snapshot.mode)} · ${esc(snapshot.destination)}</p><small>Centro Espírita e Obras Sociais Luz da Esperança · Parnaíba, PI<br>Representação do anexo PDF na simulação; nenhum arquivo PDF foi gerado por este envio.</small></section>`,
      (d) => {
        modal(
          "Revisar envio do recibo",
          `<p><b>Para:</b> ${esc(d.recipient)}</p><h3>${esc(d.subject)}</h3><div class="campaign-preview">${esc(d.body)}</div><p>Recibo ${esc(snapshot.receipt)} · ${esc(snapshot.donor)} · ${money(snapshot.amount)} · ${date(snapshot.date)} · ${monthLabel(snapshot.period)} · ${esc(snapshot.mode)} · ${esc(snapshot.destination)}</p><p class="notice">Envio simulado de recibo, sem entrega real. O endereço informado não altera o cadastro.</p>`,
          button("Voltar", "receipt-back-local") +
            button(
              "Confirmar envio simulado",
              "receipt-send-local",
              "",
              "",
              "mail",
            ),
        );
        $("[data-action=receipt-back-local]").onclick = (e) => {
          e.stopPropagation();
          receiptEmailForm(id);
          $f("[name=recipient]").value = d.recipient;
          $f("[name=subject]").value = d.subject;
          $f("[name=body]").value = d.body;
        };
        $("[data-action=receipt-send-local]").onclick = (e) => {
          e.stopPropagation();
          try {
            activeUser();
            D.sendReceipt(state, user, id, d);
            save();
            receipt(id);
            toast("Envio simulado registrado. Nenhum e-mail real foi enviado.");
          } catch (err) {
            toast(err.message, "error");
          }
        };
      },
      "Revisar envio",
      true,
    );
    const hasOptOutRec2 = (function () {
      try {
        return typeof D.getActiveOptOut === "function"
          ? D.getActiveOptOut(state, c.id)
          : null;
      } catch {
        return null;
      }
    })();
    if (c.optOut || hasOptOutRec2)
      $("[type=submit]", $("#modal-form")).disabled = true;
  }
  function reportPrint() {
    admin();
    const { period, payments: ps } = D.reportData(state, filters);
    // Use the same rendered report and dataset as the screen, omitting interactive controls.
    const doc = view.createElement("div");
    doc.markup = reports();
    doc.findAll("button,.filters,.page-heading").forEach((el) => el.remove());
    modal(
      "Exportar relatório em PDF",
      `<p class="print-help notice">Use Imprimir / salvar PDF e selecione Salvar como PDF no navegador.</p><article class="print-report">${brand()}<h1>Relatório administrativo</h1><p>Período: ${monthLabel(period)} · Modalidade: ${esc(filters.mode || "Todas")} · Etapa: ${filters.stage ? esc(D.STAGES[Number(filters.stage)]) : "Todas"}</p><p>Emitido em ${new Date().toLocaleString("pt-BR")} · ${ps.length} contribuições · Total ${money(total(ps))}</p>${doc.markup}</article>`,
      button("Fechar", "close") +
        button(
          "Imprimir / salvar PDF",
          "report-print-local",
          "",
          "",
          "download",
        ),
      true,
    );
    $("[data-action=report-print-local]").onclick = (e) => {
      e.stopPropagation();
      try {
        admin();
        D.audit(
          state,
          user,
          "Impressão de relatório solicitada",
          null,
          period +
            " · " +
            (filters.mode || "Todas as modalidades") +
            " · " +
            (filters.stage
              ? D.STAGES[Number(filters.stage)]
              : "Todas as etapas"),
        );
        save();
        window.print();
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }
  function exportReportCSV() {
    admin();
    const { period, payments: ps } = D.reportData(state, filters);
    download(
      "contribuicoes-luz.csv",
      csv([
        [
          "Recibo",
          "Doador",
          "Valor R$",
          "Pagamento",
          "Competencia",
          "Modalidade",
          "Destinacao",
          "Pix",
          "Operador",
        ],
        ...ps.map((p) => [
          p.receipt,
          state.contacts.find((c) => c.id === p.contactId)?.name ||
            "Contato não encontrado",
          p.amount,
          p.date,
          p.period,
          p.mode,
          p.destination,
          p.pix,
          p.actorName,
        ]),
      ]),
    );
    D.audit(
      state,
      user,
      "Relatório CSV exportado",
      null,
      period +
        " · " +
        (filters.mode || "Todas as modalidades") +
        " · " +
        (filters.stage ? D.STAGES[Number(filters.stage)] : "Todas as etapas"),
    );
    save();
    toast("Relatório CSV exportado.");
  }
  function listContacts(id) {
    const onServer = !listsDemoMode;
    const l = onServer
      ? serverListById(id)
      : state.lists.find((item) => item.id === id);
    if (!l) {
      throw Error("Lista não encontrada. Atualize a página.");
    }
    if (onServer && l.status === "arquivada") {
      throw Error("Não é possível adicionar contatos a uma lista arquivada.");
    }
    const chosen = new Set(),
      excluded = new Set();
    let current = [];
    let selectAllMatching = false;
    let allMatchingFilters = null;
    let allMatchingTotal = 0;
    let serverTotalCount = 0;
    let modalPage = 1;
    let modalTotalPages = 1;
    let lastSubmitPayloadKey = "";
    let submitIdempotencyKey = "";
    const modalPageSize = 50;

    formModal(
      "Adicionar à nossa rede",
      `<p>${esc(l.name)}</p><div class="form-grid segment-filters">${field("Buscar nome ou e-mail", "q", "", "search")}${selectField(
        "Tipo/vínculo",
        "link",
        [
          ["donors", "Doadores"],
          ["leads", "Potenciais doadores"],
        ],
        "",
        "Todos os contatos",
      )}${selectField("Origem", "origin", D.ORIGINS, "", "Todas")}${selectField("Etapa", "stage", D.STAGES.map((name, index) => [String(index), name]), "", "Todas as etapas")}${selectField("Status de doador", "status", D.DONOR_STATUSES, "", "Todos os status")}${selectField("Modalidade", "mode", ["Recorrente", "Pontual"], "", "Todas")}${selectField("Identificação", "enrolled", [["yes", "Sócio Inscrito"]], "", "Todas")}${selectField("Classificação", "direction", ["Inbound", "Outbound"], "", "Todas")}${selectField("Responsável", "owner", availableUsers().map((u) => [u.id, u.name]), "", "Todos")}${field("Período", "period", "", "month")}</div><div class="selection-summary" aria-live="polite"></div><label class="select-filtered"><input type="checkbox" id="list-all"> Selecionar todos os resultados <span id="list-count"></span></label>${button("Limpar seleção", "list-clear-local", "", "quiet small")}<div class="check-list" id="list-results"></div><div id="list-pagination" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px"></div>`,
      async () => {
        const hasExplicit = chosen.size > 0;
        const hasGlobal = selectAllMatching && allMatchingTotal - excluded.size > 0;
        if (!hasExplicit && !hasGlobal) throw Error("Selecione pelo menos um contato.");

        if (!onServer || typeof fetch !== "function") {
          const idsToAdd = selectAllMatching
            ? D.segmentContacts(
                state,
                Object.fromEntries(runtime.formEntries(f)),
                l.contacts,
              )
                .map((c) => c.id)
                .filter((cid) => !excluded.has(cid))
            : [...chosen];
          if (!idsToAdd.length) throw Error("Selecione pelo menos um contato.");
          const n = D.addToList(state, user, id, idsToAdd);
          save();
          closeModal();
          render();
          listDetail(id);
          toast(n + " contatos adicionados, sem duplicidades.");
          return;
        }

        const payload = selectAllMatching
          ? {
              selection: {
                mode: "all_matching",
                filters: allMatchingFilters || currentFilters(),
                excludedContactIds: [...excluded],
              },
            }
          : {
              selection: { mode: "explicit", contactIds: [...chosen] },
            };

        const payloadKey = JSON.stringify(payload);
        if (payloadKey !== lastSubmitPayloadKey) {
          lastSubmitPayloadKey = payloadKey;
          submitIdempotencyKey = generateIdempotencyKey();
        }

        const reqId = ++currentListContactsReqId;
        const response = await fetch(`/api/lists/${encodeURIComponent(id)}/contacts/bulk`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": submitIdempotencyKey,
          },
          body: payloadKey,
        });
        if (!user || reqId !== currentListContactsReqId || !$("#modal").open) return;
        if (response.status === 401) {
          closeModal();
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        const result = await response.json().catch(() => ({}));
        if (!user || reqId !== currentListContactsReqId || !$("#modal").open) return;
        if (!response.ok) {
          throw Error(result?.error || "Não foi possível incluir os contatos na lista.");
        }
        const n = Number(result?.added ?? 0);
        const already = Number(result?.alreadyLinked ?? 0);

        closeModal();
        await fetchServerLists();
        await serverListDetail(id, true);
        toast(n + " contatos adicionados. " + already + " já estavam na lista.");
      },
      "Adicionar contatos",
      true,
    );
    const f = $("#modal-form"),
      results = $("#list-results"),
      pagination = $("#list-pagination"),
      all = $("#list-all");

    const currentFilters = () => {
      const raw = Object.fromEntries(runtime.formEntries(f));
      const filters = {};
      if (raw.q && String(raw.q).trim()) filters.q = String(raw.q).trim();
      if (raw.origin && String(raw.origin).trim()) filters.origin = String(raw.origin).trim();
      if (raw.stage !== "" && raw.stage !== undefined) filters.stage = String(raw.stage);
      if (raw.link && String(raw.link).trim()) filters.tab = String(raw.link).trim();
      if (raw.status && String(raw.status).trim()) filters.status = String(raw.status).trim();
      if (raw.mode && String(raw.mode).trim()) filters.mode = String(raw.mode).trim();
      if (raw.enrolled === "yes") filters.enrolled = true;
      if (raw.direction && String(raw.direction).trim()) filters.funnel = String(raw.direction).trim();
      if (raw.owner && String(raw.owner).trim()) filters.owner = String(raw.owner).trim();
      if (raw.period && String(raw.period).trim()) filters.period = String(raw.period).trim();
      return filters;
    };

    const selectedCount = () => {
      if (selectAllMatching) return Math.max(0, allMatchingTotal - excluded.size);
      return chosen.size;
    };

    const isChecked = (contactId) => {
      if (selectAllMatching) return !excluded.has(contactId);
      return chosen.has(contactId);
    };

    const summary = () => {
      const visibleSelected = current.filter((c) => isChecked(c.id)).length;
      all.checked = current.length > 0 && visibleSelected === current.length && (selectAllMatching || chosen.size > 0);
      all.indeterminate = visibleSelected > 0 && visibleSelected < current.length;
      all.disabled = !current.length && serverTotalCount === 0;
      const outside = selectAllMatching
        ? Math.max(0, allMatchingTotal - excluded.size - visibleSelected)
        : [...chosen].filter((cid) => !current.some((c) => c.id === cid)).length;
      const totalLabel = selectAllMatching ? ` de ${allMatchingTotal} resultado(s) filtrado(s)` : "";
      $(".selection-summary", f).textContent =
        selectedCount() + " selecionados" + totalLabel + " · " + outside + " fora do resultado atual";
      $("#list-count").textContent =
        "(" + current.length + " nesta página · " + serverTotalCount + " no total)";
    };

    const renderPagination = () => {
      if (modalTotalPages <= 1) {
        pagination.markup = "";
        return;
      }
      pagination.markup = `<button type="button" class="btn quiet small" id="list-prev-page" ${modalPage <= 1 ? "disabled" : ""}>Anterior</button><span style="font-size:12px">Página ${modalPage} de ${modalTotalPages}</span><button type="button" class="btn quiet small" id="list-next-page" ${modalPage >= modalTotalPages ? "disabled" : ""}>Próxima</button>`;
      const prevBtn = $("#list-prev-page", f);
      const nextBtn = $("#list-next-page", f);
      if (prevBtn) {
        prevBtn.onclick = () => {
          if (modalPage > 1) {
            modalPage -= 1;
            update();
          }
        };
      }
      if (nextBtn) {
        nextBtn.onclick = () => {
          if (modalPage < modalTotalPages) {
            modalPage += 1;
            update();
          }
        };
      }
    };

    const renderResults = () => {
      results.markup =
        current
          .map(
            (c) =>
              `<label><input type="checkbox" value="${esc(c.id)}" ${isChecked(c.id) ? "checked" : ""}>${esc(c.name)} <small>${esc(c.plan?.status || "Potencial doador")}${c.enrolled || D.enrolled(state, c) ? " · Sócio Inscrito" : ""} · ${esc(c.email || D.formatPhone(c.phone))}</small></label>`,
          )
          .join("") || empty("Nenhum contato atende aos filtros.");
      results.findAll("input").forEach(
        (el) =>
        (el.onchange = () => {
          if (selectAllMatching) {
            if (el.checked) excluded.delete(el.value);
            else excluded.add(el.value);
          } else {
            el.checked ? chosen.add(el.value) : chosen.delete(el.value);
          }
          summary();
        }),
      );
      renderPagination();
      summary();
    };

    const update = async () => {
      const reqId = ++currentListContactsReqId;
      try {
        if (onServer && typeof fetch === "function") {
          const activeFilters = currentFilters();
          const params = new URLSearchParams({
            page: String(modalPage),
            pageSize: String(modalPageSize),
          });
          for (const [k, v] of Object.entries(activeFilters)) {
            if (v !== undefined && v !== "") params.set(k, String(v));
          }
          const res = await fetch(`/api/contacts?${params.toString()}`, { cache: "no-store" });
          if (!user || reqId !== currentListContactsReqId || !$("#modal").open) return;
          if (res.status === 401) {
            closeModal();
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const data = await res.json().catch(() => ({}));
          if (!user || reqId !== currentListContactsReqId || !$("#modal").open) return;
          if (!res.ok) {
            throw Error(data?.error || "Não foi possível carregar os contatos.");
          }
          current = Array.isArray(data.contacts) ? data.contacts : [];
          serverTotalCount = typeof data.total === "number" ? data.total : current.length;
          modalTotalPages = Math.max(1, Number(data.totalPages) || 1);
          modalPage = Math.max(1, Math.min(Number(data.page) || modalPage, modalTotalPages));
          if (selectAllMatching) {
            allMatchingTotal = serverTotalCount;
          }
        } else {
          const allLocal = D.segmentContacts(
            state,
            Object.fromEntries(runtime.formEntries(f)),
            l.contacts,
          );
          serverTotalCount = allLocal.length;
          modalTotalPages = Math.max(1, Math.ceil(allLocal.length / modalPageSize));
          modalPage = Math.max(1, Math.min(modalPage, modalTotalPages));
          current = allLocal.slice((modalPage - 1) * modalPageSize, modalPage * modalPageSize);
          if (selectAllMatching) {
            allMatchingTotal = serverTotalCount;
          }
        }
        $(".error", f).textContent = "";
        renderResults();
      } catch (e) {
        if (!user || reqId !== currentListContactsReqId || !$("#modal").open) return;
        current = [];
        serverTotalCount = 0;
        modalTotalPages = 1;
        results.markup = "";
        pagination.markup = "";
        $(".error", f).textContent = e.message;
        summary();
      }
    };

    const handleFilterChange = () => {
      modalPage = 1;
      if (selectAllMatching) {
        selectAllMatching = false;
        allMatchingFilters = null;
        allMatchingTotal = 0;
        excluded.clear();
        all.checked = false;
        toast("Seleção global reiniciada: os filtros mudaram.");
      }
      update();
    };
    $$(".segment-filters input", f).forEach((el) => {
      if (el.type === "month" || el.type === "date") el.onchange = handleFilterChange;
      else el.oninput = handleFilterChange;
    });
    $$(".segment-filters select", f).forEach((el) => {
      el.onchange = handleFilterChange;
    });
    all.onchange = () => {
      if (all.checked) {
        selectAllMatching = true;
        excluded.clear();
        allMatchingFilters = currentFilters();
        allMatchingTotal = serverTotalCount;
      } else {
        selectAllMatching = false;
        allMatchingFilters = null;
        allMatchingTotal = 0;
        excluded.clear();
        chosen.clear();
      }
      renderResults();
    };
    $("[data-action=list-clear-local]", f).onclick = (e) => {
      e.stopPropagation();
      chosen.clear();
      excluded.clear();
      selectAllMatching = false;
      allMatchingFilters = null;
      allMatchingTotal = 0;
      renderResults();
    };
    update();
  }

  async function excelRows(file) {
    const buf = await file.arrayBuffer(),
      v = new DataView(buf),
      bytes = new Uint8Array(buf),
      files = {};
    let eocd = -1;
    for (
      let i = v.byteLength - 22;
      i >= Math.max(0, v.byteLength - 65557);
      i--
    ) {
      if (v.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw Error("Excel inválido. Use .xlsx ou salve como CSV.");
    let pos = v.getUint32(eocd + 16, true),
      count = v.getUint16(eocd + 10, true),
      budget = 0;
    for (let i = 0; i < count; i++) {
      if (v.getUint32(pos, true) !== 0x02014b50)
        throw Error("Arquivo Excel inválido.");
      const method = v.getUint16(pos + 10, true),
        size = v.getUint32(pos + 20, true),
        rawSize = v.getUint32(pos + 24, true),
        nameLen = v.getUint16(pos + 28, true),
        extraLen = v.getUint16(pos + 30, true),
        commentLen = v.getUint16(pos + 32, true),
        offset = v.getUint32(pos + 42, true),
        name = new TextDecoder().decode(
          bytes.slice(pos + 46, pos + 46 + nameLen),
        );
      pos += 46 + nameLen + extraLen + commentLen;
      if (!/^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name))
        continue;
      budget += rawSize;
      if (budget > 20 * 1024 * 1024)
        throw Error(
          "Planilha muito grande. Importe até 20 MB de conteúdo descompactado.",
        );
      const start =
          offset +
          30 +
          v.getUint16(offset + 26, true) +
          v.getUint16(offset + 28, true),
        compressed = bytes.slice(start, start + size);
      let out;
      if (method === 0) out = compressed;
      else if (method === 8) {
        try {
          out = new Uint8Array(
            await new Response(
              new Blob([compressed])
                .stream()
                .pipeThrough(new DecompressionStream("deflate-raw")),
            ).arrayBuffer(),
          );
        } catch {
          throw Error(
            "Este navegador não lê o Excel comprimido. Use um navegador atualizado ou salve como CSV.",
          );
        }
      } else throw Error("Compressão Excel não suportada. Salve como CSV.");
      files[name] = new TextDecoder().decode(out);
    }
    const parser = new DOMParser(),
      strings = files["xl/sharedStrings.xml"]
        ? [
            ...parser
              .parseFromString(files["xl/sharedStrings.xml"], "application/xml")
              .getElementsByTagName("si"),
          ].map((si) =>
            [...si.getElementsByTagName("t")]
              .map((t) => t.textContent)
              .join(""),
          )
        : [];
    const sheet = Object.keys(files)
      .filter((n) => n.includes("worksheets/"))
      .sort()[0];
    if (!sheet) throw Error("Nenhuma planilha encontrada.");
    const xml = parser.parseFromString(files[sheet], "application/xml");
    if (xml.querySelector("parsererror")) throw Error("Planilha inválida.");
    return [...xml.getElementsByTagName("row")].map((row) => {
      const result = [];
      for (const c of row.getElementsByTagName("c")) {
        const ref = c.getAttribute("r") || "A",
          col =
            [...ref.replace(/\d/g, "")].reduce(
              (n, ch) => n * 26 + ch.charCodeAt(0) - 64,
              0,
            ) - 1,
          type = c.getAttribute("t"),
          val = c.getElementsByTagName("v")[0]?.textContent || "";
        result[col] =
          type === "s"
            ? strings[Number(val)] || ""
            : type === "inlineStr"
              ? [...c.getElementsByTagName("t")]
                  .map((t) => t.textContent)
                  .join("")
              : val;
      }
      return result;
    });
  }
  async function downloadImportTemplate(format = "csv") {
    const normalized = format === "xlsx" ? "xlsx" : "csv";
    if (!listsDemoMode && typeof fetch === "function") {
      try {
        const res = await fetch(`/api/importacoes/modelo?formato=${normalized}`, {
          cache: "no-store",
        });
        if (res.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw Error(err.error || "Não foi possível baixar a planilha modelo.");
        }
        if (typeof Blob !== "undefined" && typeof URL !== "undefined" && URL.createObjectURL) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          runtime.downloadURL(
            url,
            normalized === "xlsx"
              ? "modelo-importacao-contatos.xlsx"
              : "modelo-importacao-contatos.csv",
          );
          runtime.timeout(() => URL.revokeObjectURL(url), 1000);
        } else {
          const text = await res.text();
          download("modelo-importacao-contatos.csv", text);
        }
        return;
      } catch (err) {
        toast(err.message || "Falha ao baixar planilha modelo.", "error");
        return;
      }
    }
    download(
      "modelo-contatos-luz.csv",
      csv([
        ["nome", "email", "telefone", "documento", "tipo", "origem", "classificacao"],
        ["Novo Contato", "novo@exemplo.com", "86999990000", "", "PF", "Site", "Inbound"],
      ]),
    );
  }
  async function serverImportReport(
    importId,
    listId = "",
    opts = { status: "", page: 1 },
  ) {
    const statusFilter = String(opts?.status || "");
    const pageNum = Math.max(1, Number(opts?.page) || 1);
    const reqId = ++currentImportReportReqId;
    activeImportReportState = {
      importId,
      listId,
      status: statusFilter,
      page: pageNum,
    };

    try {
      const params = new URLSearchParams({
        page: String(pageNum),
        pageSize: "25",
      });
      if (statusFilter) params.set("status", statusFilter);

      const [batchRes, linesRes] = await Promise.all([
        fetch(`/api/importacoes/${importId}`, { cache: "no-store" }),
        fetch(`/api/importacoes/${importId}/linhas?${params.toString()}`, {
          cache: "no-store",
        }),
      ]);
      if (batchRes.status === 401 || linesRes.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const batchData = await batchRes.json().catch(() => ({}));
      const linesData = await linesRes.json().catch(() => ({}));
      if (!batchRes.ok) {
        throw Error(
          batchData.error || "Não foi possível consultar o lote de importação.",
        );
      }
      if (!linesRes.ok) {
        throw Error(
          linesData.error || "Não foi possível consultar as linhas do lote.",
        );
      }
      if (!user || reqId !== currentImportReportReqId) return;

      const batch = batchData.import;
      const statusLabels = {
        pendente: "Aguardando processamento",
        processando: "Em processamento",
        concluida: "Concluída",
        falhou: "Falhou",
      };
      const lineBadge = {
        importado: badge("Importado", ""),
        duplicado: badge("Duplicado", "gold"),
        invalido: badge("Inválido", "red"),
      };
      const inProgress =
        batch.status === "pendente" || batch.status === "processando";
      const rowsHtml = (linesData.lines || [])
        .map((line) => {
          const nome = line.rawData?.nome || "—";
          const email = line.rawData?.email || line.rawData?.telefone || "";
          return `<tr><td><strong>#${line.lineNumber}</strong></td><td>${lineBadge[line.status] || esc(line.status)}</td><td><strong>${esc(nome)}</strong>${email ? `<small class="automation-meta">${esc(email)}</small>` : ""}</td><td>${esc(line.reason || (line.status === "importado" ? "Contato importado e vinculado à lista." : "—"))}</td></tr>`;
        })
        .join("");

      const filterButtons = [
        ["", "Todas"],
        ["importado", `Importados (${batch.imported})`],
        ["duplicado", `Duplicados (${batch.duplicates})`],
        ["invalido", `Inválidos (${batch.invalid})`],
      ]
        .map(
          ([st, label]) =>
            `<button type="button" class="tab${statusFilter === st ? " active" : ""}" data-action="import-report-filter" data-id="${esc(st)}">${esc(label)}</button>`,
        )
        .join("");

      const paginationHtml =
        linesData.totalPages > 1
          ? `<div class="flex between" style="margin-top:14px"><small class="muted">Página ${linesData.page} de ${linesData.totalPages} (${linesData.total} linhas)</small><div class="flex">${linesData.page > 1 ? button("Anterior", "import-report-page", String(linesData.page - 1), "secondary small") : ""}${linesData.page < linesData.totalPages ? button("Próxima", "import-report-page", String(linesData.page + 1), "secondary small") : ""}</div></div>`
          : "";

      modal(
        "Relatório da importação",
        `<div class="notice ${batch.status === "falhou" ? "red" : "green"}" role="status"><strong>${esc(statusLabels[batch.status] || batch.status)}</strong>${batch.fileName ? ` · ${esc(batch.fileName)}` : ""}<br>${batch.imported} importados · ${batch.duplicates} duplicados · ${batch.invalid} inválidos${batch.totalLines !== null ? ` (${batch.processed} de ${batch.totalLines} linhas processadas)` : ""}${batch.lastError ? `<br>${esc(batch.lastError)}` : ""}</div><div class="tabs">${filterButtons}</div>${rowsHtml ? `<div class="table-wrap"><table><thead><tr><th>Linha</th><th>Status</th><th>Registro</th><th>Detalhe</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>${paginationHtml}` : empty(inProgress ? "Processando as linhas do lote…" : "Nenhuma linha encontrada para este filtro.")}`,
        (listId || batch.listId
          ? button(
              "Voltar à lista",
              "list-detail",
              listId || batch.listId,
              "secondary",
            )
          : "") + button("Fechar", "close"),
        true,
      );

      if (inProgress && $("#modal").open) {
        runtime.timeout(() => {
          if (user && reqId === currentImportReportReqId && $("#modal").open) {
            serverImportReport(importId, listId || batch.listId || "", {
              status: statusFilter,
              page: pageNum,
            });
          }
        }, 1500);
      } else if (batch.status === "concluida") {
        fetchServerLists();
      }
    } catch (err) {
      if (user && reqId === currentImportReportReqId) {
        toast(err.message || "Falha ao carregar relatório da importação.", "error");
      }
    }
  }
  function importForm(id) {
    let lastFileKey = "";
    let idempotencyKey = "";
    formModal(
      "Novos laços para a nossa lista",
      `<div class="notice green">Importe CSV ou Excel (.xlsx) com a coluna obrigatória <b>nome</b> e ao menos <b>email</b> ou <b>telefone</b> (opcionalmente <b>documento</b>, <b>tipo</b>, <b>origem</b> e <b>classificacao</b>). Linhas inválidas ou duplicadas são isoladas no relatório sem abortar o lote.</div>${field("Arquivo de contatos *", "file", "", "file", 'required accept=".csv,.xlsx"')}<div class="flex" style="flex-wrap:wrap;gap:14px">${button("Baixar modelo CSV", "csv-template", "", "quiet", "download")}${!listsDemoMode ? button("Baixar modelo Excel (.xlsx)", "xlsx-template", "", "quiet", "download") : ""}</div><small style="display:block;margin-top:12px">Até 5 MB e 10.000 contatos por lote. O relatório linha a linha fica disponível na lista.</small>`,
      async (d, f) => {
        const file = $("[name=file]", f).files[0];
        if (!file) throw Error("Selecione um arquivo CSV ou XLSX.");
        if (file.size > 5 * 1024 * 1024)
          throw Error("O arquivo deve ter até 5 MB.");
        if (!/\.(csv|xlsx)$/i.test(file.name))
          throw Error("Use CSV (.csv) ou Excel (.xlsx).");

        if (!listsDemoMode && typeof fetch === "function") {
          const fileKey = `${id}:${file.name}:${file.size}:${file.lastModified || 0}`;
          if (fileKey !== lastFileKey) {
            lastFileKey = fileKey;
            idempotencyKey = generateIdempotencyKey();
          }
          const formData = new FormData();
          formData.append("file", file, file.name);
          const response = await fetch(`/api/lists/${id}/imports`, {
            method: "POST",
            headers: { "Idempotency-Key": idempotencyKey },
            body: formData,
          });
          if (response.status === 401) {
            logout("Sua sessão expirou. Entre novamente.");
            return;
          }
          const result = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw Error(
              result.error || "Não foi possível iniciar a importação.",
            );
          }
          const batch = result.import;
          toast("Importação iniciada. Acompanhe o processamento e o relatório linha a linha.");
          if (batch?.id) {
            await serverImportReport(batch.id, id);
          } else {
            await serverListDetail(id, true);
          }
          return;
        }

        let rows;
        if (/\.xlsx$/i.test(file.name)) rows = await excelRows(file);
        else rows = D.parseCSV(await file.text());
        if (rows.length > 10001)
          throw Error("Importe até 10.000 contatos por arquivo.");
        const l = state.lists.find((l) => l.id === id),
          r = D.importRows(state, user, l, rows);
        save();
        closeModal();
        render();
        listDetail(id);
        toast(
          r.imported +
            " contatos importados · " +
            r.duplicates +
            " duplicados · " +
            r.invalid +
            " inválidos",
        );
      },
      "Importar contatos",
    );
  }
  async function campaignApi(path, payload, headers = {}, options = {}) {
    const response = await fetch(path, {
      method: options.method || "POST",
      headers: { "content-type": "application/json", ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: options.signal,
      cache: options.cache,
    });
    if (response.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      throw Error("Sua sessão expirou. Entre novamente.");
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = Error(
        result.error || "Não foi possível concluir a operação da campanha.",
      );
      error.status = response.status;
      error.code = result.code;
      throw error;
    }
    return result;
  }

  async function loadCampaignLists(signal) {
    const res = await fetch("/api/lists?status=ativa", {
      cache: "no-store",
      signal,
    });
    if (res.status === 401) {
      logout("Sua sessão expirou. Entre novamente.");
      throw Error("Sua sessão expirou. Entre novamente.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(data.lists)) {
      throw Error(data.error || "Não foi possível carregar as listas de contatos.");
    }
    return data.lists;
  }

  async function campaignForm(listId = "", contactId = "", draft = {}) {
    const selectedContact = contactId ? findContactById(contactId) : null;
    if (contactId && !selectedContact) {
      toast("Contato não encontrado para a campanha.", "error");
      return;
    }

    const reqId = ++currentCampaignReqId;
    const controller = startCampaignAbortController();
    let activeLists = [];
    try {
      activeLists = await loadCampaignLists(controller?.signal);
    } catch (err) {
      if (err?.name === "AbortError" || !isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      toast(err.message, "error");
      return;
    } finally {
      if (campaignAbort === controller) campaignAbort = null;
    }
    if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
    if (!activeLists.length) {
      toast("Crie uma lista de contatos ativa antes da campanha.", "error");
      return;
    }

    const initialListId =
      (listId && activeLists.some((l) => l.id === listId) && listId) ||
      activeLists[0]?.id ||
      "";
    const schedule = draft.schedule || defaultCampaignSchedule();

    formModal(
      "Uma mensagem pode aproximar",
      `${contactId
        ? `<div class="notice green">Campanha para o contexto de ${esc(selectedContact.name)}. Selecione a lista ativa que contém o público desta campanha.</div>`
        : ""}${selectField(
            "Lista de destinatários *",
            "listId",
            activeLists.map((l) => [l.id, l.name + (l.contactCount != null ? ` (${l.contactCount})` : "")]),
            initialListId,
          )}${field("Assunto da mensagem *", "subject", draft.subject || "", "text", 'required maxlength="180"')}<div class="field"><label for="f-body">Mensagem *</label><textarea id="f-body" name="body" required maxlength="10000" rows="6" placeholder="Olá! Queremos compartilhar um pouco do que estamos construindo juntos…">${esc(draft.body || "")}</textarea></div><div class="notice">O público é calculado no servidor no momento da revisão. Contatos descadastrados, sem e-mail válido, indisponíveis ou sem preferência vigente ficam bloqueados. A aprovação só ocorre após revisão explícita e usa a janela mínima de 30 minutos.</div>`,
      async (d) => {
        const targetList = activeLists.find((l) => l.id === d.listId);
        if (!targetList) throw Error("Selecione uma lista ativa.");

        const reqId = ++currentCampaignReqId;
        const controller = startCampaignAbortController();
        try {
          const saveResult = await campaignApi(
            "/api/campaigns/lifecycle",
            buildLifecycleSaveRequest({
              campaignId: draft.campaignId,
              versionId: draft.versionId,
              listId: targetList.id,
              subject: d.subject,
              body: d.body,
              schedule,
            }),
            { "Idempotency-Key": generateIdempotencyKey() },
            { signal: controller?.signal },
          );
          if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
          await campaignPreview(targetList, d.subject, d.body, {
            contactId,
            sourceListId: contactId ? "" : targetList.id,
            campaignId: saveResult.campaignId,
            versionId: saveResult.versionId,
            schedule,
          }, reqId);
        } catch (err) {
          if (err?.name === "AbortError") return;
          if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
          throw err;
        } finally {
          if (campaignAbort === controller) campaignAbort = null;
        }
      },
      "Revisar público",
      true,
    );
  }

  async function campaignPreview(targetList, subject, body, context, reqId) {
    const pages = [];
    let page = 1;
    let totalPages = 1;
    const controller = startCampaignAbortController();
    try {
      do {
        const request = buildCampaignPreviewRequest({
          subject,
          body,
          page,
          pageSize: CAMPAIGN_PREVIEW_PAGE_SIZE,
        });
        const preview = await campaignApi(
          `/api/lists/${encodeURIComponent(targetList.id)}/campaigns/preview`,
          request,
          {},
          { signal: controller?.signal },
        );
        if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
        pages.push(preview);
        totalPages = Number(preview.totalPages) || 1;
        page++;
      } while (page <= totalPages && page <= CAMPAIGN_PREVIEW_MAX_PAGES);

      const preview = mergeCampaignPreviewPages(pages);
      if (!preview) throw Error("Não foi possível carregar o público da campanha.");
      if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      let reviewResult = null;
      if (preview.eligibleCount > 0) {
        activeUser();
        reviewResult = await campaignApi(
          "/api/campaigns/lifecycle",
          buildLifecycleTransitionRequest("review", context),
          { "Idempotency-Key": generateIdempotencyKey() },
          { signal: controller?.signal },
        );
        if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      }
      campaignReview(preview, {
        ...context,
        campaignId: reviewResult?.campaignId || context.campaignId,
        versionId: reviewResult?.versionId || context.versionId,
        list: targetList,
        subject,
        body,
      }, reqId);
    } finally {
      if (campaignAbort === controller) campaignAbort = null;
    }
  }

  function campaignRecipientRows(recipients, emptyMessage) {
    if (!recipients.length) return `<p class="muted">${esc(emptyMessage)}</p>`;
    return `<div class="review-recipient-list">${recipients
      .map(
        (recipient) =>
          `<div class="review-recipient"><b>${esc(recipient.name)}</b><small>${esc(recipient.email || "Sem e-mail")}${recipient.reasonLabel ? " · " + esc(recipient.reasonLabel) : " · Elegível"}</small></div>`,
      )
      .join("")}</div>`;
  }

  function campaignReview(preview, context, reqId) {
    const { eligible, blocked } = groupCampaignRecipients(preview.recipients);
    const canConfirm = preview.eligibleCount > 0;

    modal(
      "Revisar e aprovar campanha",
      `<p class="notice green">${preview.total} analisados · ${preview.eligibleCount} elegíveis · ${preview.blockedCount} bloqueados</p><p class="muted"><b>${esc(context.list.name)}</b>${preview.totalPages > 1 ? " · relação nominal consolidada" : ""}</p><h3>${esc(preview.subject)}</h3><div class="campaign-preview">${esc(context.body)}</div><h3 style="margin-top:22px">Elegíveis (${eligible.length})</h3>${campaignRecipientRows(eligible, "Nenhum destinatário elegível nesta lista.")}<h3 style="margin-top:22px">Bloqueados (${blocked.length})</h3>${campaignRecipientRows(blocked, "Nenhum contato bloqueado.")}<p class="notice">A aprovação registra revisão explícita, congela a relação nominal no servidor e ativa a agenda (janela mínima de 30 minutos). Alterações posteriores na lista não afetam esta versão.</p>`,
      button("Voltar", "campaign-back") +
        (canConfirm
          ? button("Aprovar e congelar público", "campaign-freeze", "", "", "check")
          : ""),
      true,
    );

    $("[data-action=campaign-back]").onclick = (e) => {
      e.stopPropagation();
      if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      campaignForm(context.sourceListId, context.contactId, {
        campaignId: context.campaignId,
        versionId: context.versionId,
        subject: preview.subject,
        body: context.body,
        schedule: context.schedule,
      });
    };

    const freezeButton = $("[data-action=campaign-freeze]");
    if (!freezeButton) return;
    const activateIdempotencyKey = generateIdempotencyKey();
    freezeButton.onclick = async (e) => {
      e.stopPropagation();
      if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      freezeButton.disabled = true;
      const controller = startCampaignAbortController();
      try {
        activeUser();
        const activate = await campaignApi(
          "/api/campaigns/lifecycle",
          buildLifecycleTransitionRequest("activate", context),
          { "Idempotency-Key": activateIdempotencyKey },
          { signal: controller?.signal },
        );
        if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;

        const campaignId = activate.campaignId || context.campaignId;
        const versionId = activate.versionId || context.versionId;
        const entry = {
          id: campaignId,
          subject: preview.subject,
          body: context.body,
          contacts: eligible.map((recipient) => recipient.contactId),
          at: new Date().toISOString(),
          serverCampaignId: campaignId,
          versionId,
          listId: context.list.id,
          listName: context.list.name,
          status: activate.status || "ativa",
        };
        const existing = state.campaigns.findIndex((item) => item.id === campaignId);
        if (existing >= 0) state.campaigns[existing] = entry;
        else state.campaigns.unshift(entry);
        save();

        render();
        if (page === "emails" && emailTab === "messages" && serverSchedules !== null)
          fetchServerSchedules();
        toast(`${preview.eligibleCount} destinatário(s) congelado(s) nesta campanha.`);
        await campaignDetail(campaignId);
      } catch (err) {
        if (err?.name === "AbortError") return;
        if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
        freezeButton.disabled = false;
        toast(err.message, "error");
        // Recarrega a edição quando a revisão ficou desatualizada/expirada.
        if (err.status === 409 || err.status === 422) {
          campaignForm(context.sourceListId, context.contactId, {
            campaignId: context.campaignId,
            versionId: context.versionId,
            subject: preview.subject,
            body: context.body,
            schedule: context.schedule,
          });
        }
      } finally {
        if (campaignAbort === controller) campaignAbort = null;
      }
    };
  }
  async function campaignDetail(id, options = {}) {
    const local = state.campaigns.find((campaign) => campaign.id === id);
    if (!local) throw Error("Campanha não encontrada.");

    if (!local.serverCampaignId) {
      modal(
        esc(local.subject),
        `<p class="muted" style="margin-bottom:18px">${time(local.at)} · ${(local.contacts || []).length} destinatários</p><div class="campaign-preview">${esc(local.body)}</div><h3 style="margin:22px 0 10px">Destinatários</h3><p style="font-size:12px">${(local.contacts || []).map((contactId) => esc(state.contacts.find((c) => c.id === contactId)?.name || "Contato removido")).join(", ")}</p>`,
      );
      return;
    }

    const reqId = options.reqId ?? ++currentCampaignReqId;
    const controller = options.signal ? null : startCampaignAbortController();
    try {
      const response = await fetch(`/api/campaigns/${encodeURIComponent(local.serverCampaignId)}`, {
        cache: "no-store",
        signal: options.signal || controller?.signal,
      });
      if (response.status === 401) {
        logout("Sua sessão expirou. Entre novamente.");
        return;
      }
      const result = await response.json().catch(() => ({}));
      if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      if (!response.ok || !result.campaign)
        throw Error(result.error || "Não foi possível consultar a campanha.");
      const campaign = result.campaign;
      const canClone = true;
      modal(
        esc(campaign.subject),
        `<p class="notice green">Campanha ${esc(campaign.status)} · ${campaign.eligibleCount} destinatário(s) congelado(s) · ${campaign.blockedCount} bloqueado(s) na revisão</p><p class="muted" style="margin-bottom:14px">Lista de origem: <b>${esc(campaign.listName || local.listName || "—")}</b>${campaign.confirmedAt ? ` · Aprovada em ${date(campaign.confirmedAt)} ${time(campaign.confirmedAt)}` : ""}</p><div class="campaign-preview">${esc(campaign.body)}</div><h3 style="margin-top:22px">Relação nominal congelada</h3><div class="review-recipient-list">${(campaign.recipients || []).map((recipient) => `<div class="review-recipient"><b>${esc(recipient.name)}</b><small>${esc(recipient.email)} · ${esc(recipient.status)}</small></div>`).join("") || `<p class="muted">Nenhum destinatário congelado.</p>`}</div><p class="notice">Esta relação foi gravada no momento da aprovação. Inclusões, remoções ou alterações de cadastro posteriores na lista não modificam esta campanha.</p>`,
        button("Fechar", "close") +
          (canClone ? button("Nova versão", "campaign-new-version", campaign.id, "secondary") : ""),
        true,
      );
      const cloneButton = $("[data-action=campaign-new-version]");
      if (cloneButton) {
        cloneButton.onclick = async (e) => {
          e.stopPropagation();
          if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
          // Nova versão da mesma campanha: reutiliza campaignId no save do lifecycle.
          const listController = startCampaignAbortController();
          let lists = [];
          try {
            lists = await loadCampaignLists(listController?.signal);
          } catch (err) {
            if (err?.name === "AbortError" || !isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
            toast(err.message, "error");
            return;
          } finally {
            if (campaignAbort === listController) campaignAbort = null;
          }
          if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
          const sourceListId = lists.some((l) => l.id === campaign.listId) ? campaign.listId : (lists[0]?.id || "");
          if (!sourceListId) { toast("Selecione uma lista ativa para criar uma nova versão.", "error"); return; }
          campaignForm(sourceListId, "", {
            campaignId: campaign.id,
            versionId: campaign.versionId || local.versionId || "",
            subject: campaign.subject,
            body: campaign.body,
            schedule: defaultCampaignSchedule(),
          });
        };
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (!isCampaignRequestCurrent(reqId, currentCampaignReqId)) return;
      toast(err.message, "error");
    } finally {
      if (controller && campaignAbort === controller) campaignAbort = null;
    }
  }

  function userForm(id = "") {
    admin();
    const u = state.users.find((u) => u.id === id);
    formModal(
      u ? "Editar acesso" : "Uma nova pessoa na equipe",
      `<div class="form-grid">${field("Nome completo *", "name", u?.name || "", "text", 'required maxlength="100"')}${field("E-mail de acesso *", "email", u?.email || "", "email", 'required maxlength="150"')}${selectField("Perfil de acesso", "role", ["Administrador", "Operador de Captação"], u?.role || "Operador de Captação")}${selectField(
        "Status",
        "active",
        [
          ["yes", "Ativo"],
          ["no", "Inativo"],
        ],
        u?.active === false ? "no" : "yes",
      )}${field(u ? "Nova senha (opcional)" : "Senha inicial *", "password", "", "password", (u ? "" : "required ") + 'minlength="8" autocomplete="new-password"')}<small>Use pelo menos 8 caracteres. Senhas são armazenadas por hash.</small></div>`,
      async (d) => {
        admin();
        if (
          state.users.some(
            (x) =>
              x.id !== id && x.email.toLowerCase() === d.email.toLowerCase(),
          )
        )
          throw Error("Este e-mail já possui acesso.");
        if (
          u?.id === user.id &&
          (d.role !== "Administrador" || d.active === "no")
        )
          throw Error(
            "Você não pode remover seu próprio acesso administrativo.",
          );
        if (
          u?.role === "Administrador" &&
          (d.role !== "Administrador" || d.active === "no") &&
          state.users.filter(
            (x) => x.role === "Administrador" && x.active && x.id !== id,
          ).length === 0
        )
          throw Error("Mantenha pelo menos um administrador ativo.");
        const update = {
          name: d.name.trim(),
          email: d.email.trim(),
          role: d.role,
          active: d.active === "yes",
        };
        if (d.password) Object.assign(update, await credentials(d.password));
        if (u) Object.assign(u, update);
        else state.users.push({ ...update, id: D.uid() });
        D.audit(
          state,
          user,
          u ? "Usuário atualizado" : "Usuário cadastrado",
          null,
          d.name + " · " + d.role,
        );
        save();
        closeModal();
        render();
        toast("Acesso da equipe atualizado.");
      },
      "Salvar acesso",
    );
  }
  function recover() {
    formModal(
      "Vamos recuperar seu acesso",
      `<p class="muted" style="margin-bottom:20px">Informe o e-mail cadastrado para receber as instruções.</p>${field("E-mail de recuperação", "email", "", "email", "required")}`,
      async (d) => {
        let response;
        try {
          response = await fetch("/api/auth/recuperar-senha", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: d.email }),
          });
        } catch {
          // Resposta neutra opaca preservada em caso de falha transitória de rede
        }
        if (response && response.status === 429) {
          const result = await response.json().catch(() => ({}));
          throw Error(
            result.error ||
              "Muitas tentativas. Aguarde alguns minutos antes de tentar novamente.",
          );
        }
        if (response && response.status === 400) {
          const result = await response.json().catch(() => ({}));
          throw Error(result.error || "Informe um e-mail válido.");
        }
        loginNotice = {
          tone: "green",
          title: "Instruções enviadas",
          text: "Se o e-mail estiver cadastrado, você receberá as instruções de recuperação na caixa de entrada.",
        };
        render();
        modal(
          "Confira sua caixa de entrada",
          '<p class="notice green" style="margin-bottom:0">Se o e-mail estiver cadastrado, você receberá as instruções de recuperação na caixa de entrada.</p>',
          button("Voltar ao acesso", "close"),
        );
      },
      "Enviar instruções",
      false,
      true,
    );
  }
  function tasks() {
    modal(
      "Cultivar nossos relacionamentos",
      state.tasks
        .filter((t) => !t.done)
        .map(
          (t) =>
            `<div class="list-row"><div><h3>${esc(t.text)}</h3><small>${t.due ? "Prazo: " + date(t.due) : date(t.at)} · ${esc(state.users.find((u) => u.id === t.owner)?.name || "Equipe")} · ${t.intakeRunId ? "Acompanhamento" : "Reengajamento"}</small></div><div class="right flex">${button("Abrir contato", "profile", t.contactId, "secondary small")}<button class="icon-button" data-action="task-done" data-id="${t.id}" aria-label="Concluir ação">${icon("check")}</button></div></div>`,
        )
        .join("") ||
        empty("Nenhuma ação pendente. Os laços estão sendo bem cuidados."),
    );
  }
  function download(name, data, type = "text/csv;charset=utf-8") {
    const a = view.createElement("a"),
      url = URL.createObjectURL(new Blob([data], { type }));
    a.href = url;
    a.download = name;
    a.click();
    runtime.timeout(() => URL.revokeObjectURL(url), 1000);
  }
  function csv(rows) {
    return (
      "\uFEFF" +
      rows
        .map((r) =>
          r
            .map(
              (v) =>
                '"' +
                String(v ?? "")
                  .replace(/^(?:[\t\r\n ]*[=+\-@]|[\t\r])/, "'$&")
                  .replace(/"/g, '""') +
                '"',
            )
            .join(";"),
        )
        .join("\r\n")
    );
  }
  function localContactsForExport(isSelected) {
    if (isSelected) {
      return Array.from(selectedContacts)
        .map((id) => state.contacts.find((c) => c.id === id))
        .filter(Boolean);
    }
    return filterContacts().filter((c) =>
      effectiveContactsTab() === "leads"
        ? !c.plan
        : effectiveContactsTab() === "donors"
          ? c.plan
          : true,
    );
  }
  async function exportContacts() {
    const selectedIds = Array.from(selectedContacts);
    const isSelected = selectedIds.length > 0;
    const filename = isSelected
      ? "contatos-selecionados-luz.csv"
      : "relacionamentos-luz.csv";
    const successMessage = isSelected
      ? "Contatos selecionados exportados."
      : "Relacionamentos exportados.";

    // A exportação filtrada considera todos os resultados do servidor. A
    // exportação selecionada envia apenas os IDs marcados, inclusive os que
    // foram escolhidos em outras páginas.
    if (isContactsListingPage() && typeof fetch === "function") {
      try {
        const params = new URLSearchParams({
          export: "csv",
          ...contactFilterQueryParams(),
        });
        if (isSelected) params.set("ids", selectedIds.join(","));
        const response = await fetch(`/api/contacts?${params.toString()}`, {
          cache: "no-store",
        });
        if (response.status === 401) {
          logout("Sua sessão expirou. Entre novamente.");
          return;
        }
        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          toast(
            errData.error ||
              "Não foi possível exportar os contatos do servidor.",
            "error",
          );
          return;
        }
        const data = await response.text();
        const lines = data.trim().split(/\r?\n/).filter(Boolean);
        if (lines.length <= 1) {
          toast("Nenhum contato encontrado para exportação.", "error");
          return;
        }
        download(filename, data);
        toast(successMessage);
        return;
      } catch {
        toast("Não foi possível exportar os contatos do servidor.", "error");
        return;
      }
    }

    const cs = localContactsForExport(isSelected);
    if (cs.length === 0) {
      toast("Nenhum contato encontrado para exportação.", "error");
      return;
    }

    download(
      filename,
      csv([
        [
          "Nome",
          "Email",
          "Telefone",
          "Tipo",
          "Origem",
          "Funil",
          "Etapa",
          "Status",
          "Identificação",
        ],
        ...cs.map((c) => [
          c.name,
          c.email,
          c.phone,
          c.type,
          c.origin,
          c.funnel,
          D.STAGES[c.stage],
          c.plan?.status || "Potencial doador",
          isEnrolled(c) ? "Sócio Inscrito" : "",
        ]),
      ]),
    );
    toast(successMessage);
  }
  function exportFinance(report = false) {
    if (report) {
      exportReportCSV();
      return;
    }
    if (financeTab === "pending") {
      const ps = D.pending(state).filter(
        (p) =>
          (!filters.period || p.period === filters.period) &&
          (!filters.q ||
            p.name.toLowerCase().includes(filters.q.toLowerCase())) &&
          (!filters.status || p.overdue),
      );
      download(
        "pendencias-luz.csv",
        csv([
          ["Doador", "Competencia", "Vencimento", "Saldo", "Situacao"],
          ...ps.map((p) => [
            p.name,
            p.period,
            p.due,
            p.amount,
            p.overdue ? "Em atraso" : "A vencer",
          ]),
        ]),
      );
      return;
    }
    const ps = state.payments.filter(
      (p) =>
        (!filters.period || p.date.startsWith(filters.period)) &&
        (!filters.mode || p.mode === filters.mode) &&
        (!filters.stage ||
          String(state.contacts.find((c) => c.id === p.contactId)?.stage) ===
            filters.stage) &&
        (!filters.q ||
          state.contacts
            .find((c) => c.id === p.contactId)
            ?.name.toLowerCase()
            .includes(filters.q.toLowerCase())),
    );
    download(
      "contribuicoes-luz.csv",
      csv([
        [
          "Recibo",
          "Doador",
          "Valor R$",
          "Pagamento",
          "Competencia",
          "Modalidade",
          "Destinacao",
          "Pix",
          "Operador",
        ],
        ...ps.map((p) => [
          p.receipt,
          state.contacts.find((c) => c.id === p.contactId).name,
          p.amount,
          p.date,
          p.period,
          p.mode,
          p.destination,
          p.pix,
          p.actorName,
        ]),
      ]),
    );
    toast("Contribuições exportadas.");
  }
  view.on("click", (e) => {
    const b = e.target.closest("[data-action]");
    if (!b || b.disabled) return;
    const a = b.dataset.action,
      id = b.dataset.id || "";
    if (a === "theme") {
      toggleTheme();
      return;
    }
    try {
      if (!["recover", "close", "reset-link", "cancel-reset"].includes(a))
        activeUser();
      switch (a) {
        case "nav":
          navigate(id);
          break;
        case "menu":
          $(".sidebar").classList.toggle("open");
          break;
        case "logout":
          logout();
          break;
        case "close":
          closeModal();
          break;
        case "profile":
          profile(id);
          break;
        case "contact":
          contactForm(id);
          break;
        case "move":
          moveForm(id);
          break;
        case "convert":
          convertForm(id);
          break;
        case "adherence":
          adherence(id);
          break;
        case "download-adherence-pdf":
          downloadAdherencePdf(id);
          break;
        case "interaction":
          interactionForm(id);
          break;
        case "response":
          responseForm(id);
          break;
        case "optout":
          optOutForm(id);
          break;
        case "donor-status":
          statusForm(id);
          break;
        case "payment":
          paymentForm(id);
          break;
        case "payment-pending": {
          const [c, p] = id.split("|");
          paymentForm(c, p);
          break;
        }
        case "receipt":
          receipt(id);
          break;
        case "receipt-email":
          receiptEmailForm(id);
          break;
        case "report-pdf":
          reportPrint();
          break;
        case "rule-new":
          ruleEditor?.open();
          break;
        case "rule-edit":
          ruleEditor?.open(id);
          break;
        case "rule-save":
          ruleEditor?.confirm();
          break;
        case "rule-save-replay":
          ruleEditor?.send();
          break;
        case "rule-refresh":
          rulesPanel?.load();
          break;
        case "rule-replace":
          rulesPanel?.review(id, true);
          break;
        case "rule-review":
          rulesPanel?.review(id);
          break;
        case "rule-confirm":
          rulesPanel?.confirm(id);
          break;
        case "rule-replay":
          rulesPanel?.send();
          break;
        case "intake-new":
        case "intake-edit":
        case "intake-review":
        case "intake-activate":
        case "intake-pause":
          if (isUuid(user.id) || !rulesPanel?.isDemoMode()) break;
          if (a === "intake-new") intakeForm();
          else if (a === "intake-edit") intakeForm(id);
          else if (a === "intake-review") intakeReview(id);
          else {
            D.activateIntake(state, user, id, a === "intake-activate");
            save();
            closeModal();
            render();
          }
          break;
        case "intake-retry": {
          const run = state.intakeRuns.find((r) => r.id === id);
          D.retryIntake(state, user, id);
          save();
          profile(run.contactId);
          break;
        }
        case "print":
          window.print();
          break;
        case "attachment": {
          const p = state.payments.find((p) => p.id === id);
          const link = view.createElement("a");
          link.href = p.attachment.data;
          link.download = p.attachment.name;
          link.click();
          break;
        }
        case "loss-move":
          moveLossForm(id);
          break;
        case "automation-new":
          automationForm();
          break;
        case "automation-edit":
          automationForm(id);
          break;
        case "automation-review":
          automationReview(id);
          break;
        case "automation-pause":
          D.setAutomationActive(state, user, id, false);
          save();
          render();
          toast("Automação pausada. Envios pendentes cancelados.");
          break;
        case "automation-run":
          automationRunDetail(id);
          break;
        case "automation-now":
          D.processAutomations(state, new Date(), id);
          save();
          closeModal();
          render();
          automationRunDetail(id);
          break;
        case "automation-retry":
          D.retryAutomation(state, user, id);
          save();
          closeModal();
          render();
          automationRunDetail(id);
          break;
        case "automation-cancel":
          D.cancelAutomationRuns(
            state,
            (r) => r.id === id,
            "Cancelamento solicitado por " + user.name,
          );
          save();
          closeModal();
          render();
          automationRunDetail(id);
          break;
        case "retry-losses":
          fetchServerLosses();
          break;
        case "cadence-exit":
          exitCadenceForm(id);
          break;
        case "cadence-resume":
          resumeCadenceForm(id);
          break;
        case "funnel-view":
          funnelView = id;
          render();
          break;
        case "funnel-stage":
          funnelMobileStage = Number(id);
          render();
          break;
        case "select-contact":
        case "select-filtered":
        case "select-page":
          applyCheckboxAction(a, id, b);
          break;
        case "retry-contacts":
          lastContactsRequestKey = "";
          fetchServerContacts();
          break;
        case "retry-funnel":
          fetchServerFunnel();
          break;
        case "retry-lists":
          fetchServerLists();
          break;
        case "list-archive":
        case "list-restore": {
          const target = serverListById(id);
          if (!target) break;
          const archiving = a === "list-archive";
          if (
            archiving &&
            typeof confirm === "function" &&
            !confirm(
              `Arquivar "${target.name}"? Ela sai do catálogo ativo, mas contatos, vínculos e histórico são preservados.`,
            )
          )
            break;
          saveServerList(id, { status: archiving ? "arquivada" : "ativa" })
            .then((saved) => {
              if (!saved) return;
              render();
              toast(archiving ? "Lista arquivada." : "Lista reativada.");
            })
            .catch((err) => toast(err.message, "error"));
          break;
        }
        case "clear-selection":
          selectedContacts.clear();
          render();
          break;
        case "bulk-email":
          bulkEmailForm();
          break;
        case "email-new":
          selectedContacts.clear();
          emailComposeForm();
          break;
        case "email-tab":
          ruleEditor?.cancel();
          invalidateCampaignRequests();
          emailTab = id;
          filters.q = "";
          filters.status = "";
          currentMessageHistoryReqId++;
          currentMessageDetailReqId++;
          currentSchedulesReqId++;
          currentScheduleContextId++;
          currentOccurrenceAuditReqId++;
          if (emailTab === "history") {
            messageHistoryPagination.page = 1;
            fetchServerMessageHistory();
          }
          if (emailTab === "messages") {
            scheduleFilters = { status: "", type: "" };
            fetchServerSchedules();
          }
          currentAutomationRulesReqId++;
          automationRuleViewSeq++;
          automationRuleModalSeq++;
          if (emailTab === "automations") {
            automationRuleFilters = { event: "", status: "" };
            fetchServerAutomationRules();
          }
          render();
          break;
        case "retry-message-history":
          fetchServerMessageHistory();
          break;
        case "retry-schedules":
          fetchServerSchedules();
          break;
        case "retry-automation-rules":
          fetchServerAutomationRules();
          break;
        case "automation-rule-new":
          serverAutomationRuleForm().catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "automation-rule-edit":
          serverAutomationRuleForm(id).catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "automation-rule-detail":
          serverAutomationRuleDetail(id).catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "automation-rule-review":
          serverAutomationRuleReview(id);
          break;
        case "automation-rule-activate-confirm":
          changeServerAutomationRuleStatus(id, "ativa").catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "automation-rule-pause":
          serverAutomationRulePause(id);
          break;
        case "automation-rule-pause-confirm":
          changeServerAutomationRuleStatus(id, "pausada").catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "automation-rule-delete":
          serverAutomationRuleDelete(id);
          break;
        case "automation-rule-delete-confirm":
          confirmServerAutomationRuleDelete(id).catch((err) =>
            toast(err.message, "error"),
          );
          break;
        case "schedule-pause":
          runScheduleAction(id, "pause");
          break;
        case "schedule-resume":
          runScheduleAction(id, "resume");
          break;
        case "schedule-cancel":
          scheduleCancel(id);
          break;
        case "schedule-cancel-confirm": {
          const reason = String(
            $f('[name="scheduleCancelReason"]')?.value || "",
          ).trim();
          closeModal();
          runScheduleAction(id, "cancel", reason);
          break;
        }
        case "message-history-detail":
          openServerMessageDetail(id);
          break;
        case "occurrence-audit":
          openServerOccurrenceAudit(id, { reset: true });
          break;
        case "occurrence-audit-status":
          occurrenceAuditState.filters.status = id || "";
          occurrenceAuditState.pagination.page = 1;
          openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
          break;
        case "occurrence-audit-prev":
          if (occurrenceAuditState.pagination.page > 1) {
            occurrenceAuditState.pagination.page--;
            openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
          }
          break;
        case "occurrence-audit-next":
          if (
            occurrenceAuditState.pagination.page <
            occurrenceAuditState.pagination.totalPages
          ) {
            occurrenceAuditState.pagination.page++;
            openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
          }
          break;
        case "occurrence-audit-retry":
          openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
          break;
        case "occurrence-audit-clear":
          occurrenceAuditState.filters = { status: "", q: "" };
          occurrenceAuditState.pagination.page = 1;
          openServerOccurrenceAudit(occurrenceAuditState.occurrenceId);
          break;
        case "message-history-prev":
          if (messageHistoryPagination.page > 1) {
            messageHistoryPagination.page--;
            fetchServerMessageHistory();
          }
          break;
        case "message-history-next":
          if (
            messageHistoryPagination.page < messageHistoryPagination.totalPages
          ) {
            messageHistoryPagination.page++;
            fetchServerMessageHistory();
          }
          break;
        case "clear-message-history":
          filters.q = "";
          messageHistoryFilters = {
            origin: "",
            channel: "",
            status: "",
            dateFrom: "",
            dateTo: "",
          };
          messageHistoryPagination.page = 1;
          fetchServerMessageHistory();
          break;
        case "email-edit": {
          const m = state.mailings.find((m) => m.id === id);
          selectedContacts = new Set(m.contacts);
          emailComposeForm(m, id);
          break;
        }
        case "email-review":
          emailReview(id);
          break;
        case "email-pause":
          D.setMailingStatus(state, user, id, "paused");
          save();
          render();
          toast("Envios futuros pausados.");
          break;
        case "email-cancel":
          emailCancel(id);
          break;
        case "email-detail":
          emailMailingDetail(id);
          break;
        case "email-run":
          emailRunDetail(id);
          break;
        case "email-simulate":
          D.simulateMailing(state, user, id);
          save();
          render();
          emailMailingDetail(id);
          break;
        case "email-pick":
        case "email-select-all":
          applyCheckboxAction(a, id, b);
          break;
        case "email-clear":
          selectedContacts.clear();
          updateEmailRecipients();
          break;
        case "contact-tab":
          invalidateCampaignRequests();
          tab = id;
          contactPage = 1;
          serverContacts = null;
          lastContactsRequestKey = "";
          if (isContactsListingPage()) fetchServerContacts();
          render();
          break;
        case "finance-tab":
          invalidateCampaignRequests();
          financeTab = id;
          filters.mode = "";
          filters.status = "";
          render();
          break;
        case "clear":
          filters = {
            q: "",
            origin: "",
            owner: "",
            period: "",
            funnel: "",
            status: "",
            mode: "",
            stage: "",
          };
          contactPage = 1;
          serverContacts = null;
          lastContactsRequestKey = "";
          if (isContactsListingPage()) fetchServerContacts();
          if (page === "funnel") fetchServerFunnel();
          if (page === "lists") fetchServerLists();
          render();
          break;
        case "prev":
          contactPage--;
          serverContacts = null;
          lastContactsRequestKey = "";
          if (isContactsListingPage()) fetchServerContacts();
          render();
          break;
        case "next":
          contactPage++;
          serverContacts = null;
          lastContactsRequestKey = "";
          if (isContactsListingPage()) fetchServerContacts();
          render();
          break;
        case "list":
          listForm(id);
          break;
        case "list-detail":
          listDetail(id);
          break;
        case "list-contacts":
          listContacts(id);
          break;
        case "import":
          importForm(id);
          break;
        case "import-report": {
          const [importId, listId] = String(id || "").split("|");
          if (importId) serverImportReport(importId, listId || "");
          break;
        }
        case "import-refresh":
          if (id) serverListDetail(id, true);
          break;
        case "import-report-filter":
          if (activeImportReportState.importId) {
            serverImportReport(
              activeImportReportState.importId,
              activeImportReportState.listId,
              { status: String(id || ""), page: 1 },
            );
          }
          break;
        case "import-report-page":
          if (activeImportReportState.importId) {
            serverImportReport(
              activeImportReportState.importId,
              activeImportReportState.listId,
              {
                status: activeImportReportState.status,
                page: Number(id) || 1,
              },
            );
          }
          break;
        case "csv-template":
          downloadImportTemplate("csv");
          break;
        case "xlsx-template":
          downloadImportTemplate("xlsx");
          break;
        case "campaign":
          campaignForm(id);
          break;
        case "contact-mail":
          contactMailForm(id);
          break;
        case "campaign-detail":
          campaignDetail(id);
          break;
        case "remove-list-contact": {
          const [l, c] = id.split("|");
          if (!listsDemoMode) {
            if (
              typeof confirm === "function" &&
              !confirm(
                "Desvincular este contato da lista? O cadastro e o histórico do contato continuam no CRM.",
              )
            )
              break;
            fetch(`/api/lists/${l}/contacts/${c}`, { method: "DELETE" })
              .then(async (res) => {
                const data = await res.json().catch(() => ({}));
                if (res.status === 401) {
                  logout("Sua sessão expirou. Entre novamente.");
                  return;
                }
                if (!res.ok && res.status !== 404)
                  throw Error(data.error || "Não foi possível desvincular.");
                const target = serverListById(l);
                if (target && data.list) Object.assign(target, data.list);
                if (page === "lists") render();
                await serverListDetail(l, true);
                toast(
                  res.ok
                    ? "Contato desvinculado da lista."
                    : data.error || "O contato já não fazia parte da lista.",
                  res.ok ? "" : "error",
                );
              })
              .catch((err) => toast(err.message, "error"));
            break;
          }
          const list = state.lists.find((x) => x.id === l);
          list.contacts = list.contacts.filter((x) => x !== c);
          D.audit(state, user, "Contato removido da lista", c, list.name);
          save();
          render();
          listDetail(l);
          break;
        }
        case "user":
          userForm(id);
          break;
        case "recover":
          recover();
          break;
        case "reset-link":
          closeModal();
          runtime.timeout(() => {
            logout();
          }, 0);
          break;
        case "cancel-reset":
          loginNotice = null;
          limparTokenRedefinicao();
          render();
          break;
        case "tasks":
          tasks();
          break;
        case "task-done": {
          const t = state.tasks.find((t) => t.id === id);
          t.done = true;
          D.audit(
            state,
            user,
            t.intakeRunId
              ? "Acompanhamento concluído"
              : "Reengajamento concluído",
            t.contactId,
            t.text,
          );
          save();
          render();
          tasks();
          break;
        }
        case "export-contacts":
          exportContacts();
          break;
        case "export-finance":
          exportFinance();
          break;
        case "export-report":
          exportFinance(true);
          break;
        case "delete-contact": {
          admin();
          const c = findContactById(id);
          if (!c) throw Error("Contato não encontrado.");
          modal(
            "Excluir este relacionamento?",
            `<p>O cadastro de <b>${esc(c.name)}</b> será removido. Esta ação requer confirmação.</p>`,
            button("Manter cadastro", "profile", id) +
              button("Confirmar exclusão", "confirm-delete", id, "danger"),
          );
          break;
        }
        case "confirm-delete": {
          admin();
          fetch(`/api/contacts/${id}`, {
            method: "DELETE",
            headers: {
              "Idempotency-Key": generateIdempotencyKey(),
            },
          })
            .then(async (res) => {
              if (res.status === 401) {
                logout("Sua sessão expirou. Entre novamente.");
                return;
              }
              const result = await res.json().catch(() => ({}));
              if (res.status === 409) {
                modal(
                  "Uma história que precisa ser preservada",
                  `<p>${esc(result.error || "Este contato não pode ser excluído.")}</p>`,
                  button("Voltar à ficha", "profile", id),
                );
                return;
              }
              if (!res.ok) {
                toast(
                  result.error || "Não foi possível excluir o cadastro.",
                  "error",
                );
                return;
              }
              selectedContacts.delete(id);
              serverContactCache.delete(id);
              if (activeProfileContact?.id === id) activeProfileContact = null;
              lastContactsRequestKey = "";
              closeModal();
              if (page === "funnel") fetchServerFunnel();
              if (isContactsListingPage()) {
                await fetchServerContacts(true);
              } else {
                render();
              }
              toast("Cadastro excluído.");
            })
            .catch(() => {
              toast(
                "Não foi possível contatar o servidor para excluir o cadastro.",
                "error",
              );
            });
          break;
        }
      }
    } catch (err) {
      toast(err.message, "error");
    }
  });
  view.on("change", (e) => {
    const b = e.target.closest("[data-action]");
    if (!b || b.disabled) return;
    const a = b.dataset.action,
      id = b.dataset.id || "";
    if (
      ![
        "select-contact",
        "select-filtered",
        "select-page",
        "email-pick",
        "email-select-all",
      ].includes(a)
    )
      return;
    try {
      activeUser();
      applyCheckboxAction(a, id, b);
    } catch (err) {
      toast(err.message, "error");
    }
  });
  $("#modal").on("click", (e) => {
    if (e.target === $("#modal")) {
      const r = e.target.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      )
        closeModal();
    }
  });
  ["pointerdown", "keydown"].forEach((event) =>
    view.on(event, () => {
      if (!user || Date.now() - lastActivity > 30 * 60 * 1000) return;
      lastActivity = Date.now();
      if (Date.now() - lastSessionTouch < SESSION_TOUCH_INTERVAL) return;
      lastSessionTouch = Date.now();
      fetch("/api/auth/session", { method: "PUT" })
        .then((response) => {
          if (response.status === 401) {
            logout("Sua sessão foi encerrada por inatividade.");
          } else if (!response.ok) {
            toast("Não foi possível renovar sua sessão no servidor.", "error");
          }
        })
        .catch(() =>
          toast(
            "Não foi possível contatar o servidor para renovar a sessão.",
            "error",
          ),
        );
    }),
  );
  runtime.interval(() => {
    if (user) {
      if (Date.now() - lastActivity > 30 * 60 * 1000)
        logout("Sua sessão foi encerrada por inatividade.");
      else if (D.processAutomations(state) + D.processMailings(state)) {
        save();
        if (page === "emails" && !$("#modal").open) render();
      }
    }
  }, 15000);
  runtime.onWindow("hashchange", () => {
    if (!user) {
      closeModal();
      const token = tokenRedefinicao();
      if (!token) {
        redefinicao = { token: null, status: "idle" };
        render();
        return;
      }
      if (redefinicao.token !== token || redefinicao.status !== "valida") {
        validarTokenRedefinicao(token);
        return;
      }
      render();
    }
  });
  runtime.onWindow("storage", (e) => {
    if (e.key === THEME_KEY) {
      applyTheme(
        ["light", "dark"].includes(e.newValue)
          ? e.newValue
          : matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light",
      );
      return;
    }
    if (e.key === KEY && e.newValue) {
      try {
        state = D.repairLegacyHistory(JSON.parse(e.newValue));
        if (user) {
          if (!state.users.some((u) => u.id === user.id))
            state.users.push({ ...user });
          closeModal();
          render();
        }
      } catch {
        toast(
          "Não foi possível sincronizar os dados deste navegador.",
          "error",
        );
      }
    }
  });
  runtime.onMedia("change", (e) => {
    try {
      if (!localStorage.getItem(THEME_KEY))
        applyTheme(e.matches ? "dark" : "light");
    } catch {}
  });
  async function init() {
    try {
      const raw = localStorage.getItem(KEY);
      state = raw
        ? D.repairLegacyHistory(JSON.parse(raw))
        : D.createEmptyState();
      if (state.version !== 1 || !Array.isArray(state.contacts))
        throw Error("Dados locais incompatíveis.");
      const resetToken = tokenRedefinicao();
      if (!resetToken) {
        const response = await fetch("/api/auth/session", {
          cache: "no-store",
        });
        if (response.ok) {
          const result = await response.json();
          const account = result.user;
          if (
            !account ||
            typeof account.id !== "string" ||
            typeof account.name !== "string" ||
            typeof account.email !== "string" ||
            !["administrador", "operador_captacao"].includes(account.profile)
          )
            throw Error("O servidor retornou um perfil de acesso inválido.");
          user = {
            id: account.id,
            name: account.name,
            email: account.email,
            role:
              account.profile === "administrador"
                ? "Administrador"
                : "Operador de Captação",
            active: true,
          };
          const savedUser = state.users.find((u) => u.id === user.id);
          if (savedUser) Object.assign(savedUser, user);
          else state.users.push({ ...user });
          page = user.role === "Administrador" ? "dashboard" : "funnel";
          lastActivity = Date.now();
          lastSessionTouch = 0;
          fetchServerUsers();
          if (page === "funnel") fetchServerFunnel();
          if (page === "lists") fetchServerLists();
          if (page === "emails" && emailTab === "history")
            fetchServerMessageHistory();
          if (page === "emails" && emailTab === "messages")
            fetchServerSchedules();
          if (page === "emails" && emailTab === "automations")
            fetchServerAutomationRules();
        } else if (response.status !== 401) {
          const result = await response.json().catch(() => ({}));
          throw Error(result.error || "Não foi possível validar a sessão.");
        }
      }
      D.reconcile(state, { id: "system", name: "Sistema" });
      save();
      if (resetToken) {
        await validarTokenRedefinicao(resetToken);
      } else {
        render();
      }
    } catch (err) {
      $("#app").markup =
        `<div class="login-content" style="min-height:100vh"><div class="login-form">${brand()}<h2 style="margin-top:35px">Vamos preparar nosso espaço.</h2><p>${esc(err.message)}</p><p>Execute <b>npm run dev</b> e abra <b>http://localhost:3000</b>.</p><small>Para remover dados locais incompatíveis, limpe o armazenamento deste site no navegador.</small></div></div>`;
    }
  }
  init().finally(model.changed);
  function recipientMatches() {
    const query = ($f("#email-recipient-search")?.value || "")
      .trim()
      .toLocaleLowerCase("pt-BR");
    const link = $f("[name=recipientLink]")?.value,
      origin = $f("[name=recipientOrigin]")?.value,
      list = state.lists.find(
        (l) => l.id === $f("[name=recipientList]")?.value,
      );
    return state.contacts.filter(
      (c) =>
        (!query ||
          [c.name, c.email].some((x) =>
            String(x || "")
              .toLocaleLowerCase("pt-BR")
              .includes(query),
          )) &&
        (!link || (link === "leads" ? !c.plan : Boolean(c.plan))) &&
        (!origin || c.origin === origin) &&
        (!list || list.contacts.includes(c.id)),
    );
  }
  function updateEmailRecipients() {
    const focusedId =
      view.activeElement?.dataset.action === "email-pick"
        ? view.activeElement.dataset.id
        : null;
    cleanContactSelection();
    const matches = recipientMatches(),
      eligible = matches.filter(emailEligible),
      allSelected =
        eligible.length > 0 &&
        eligible.every((c) => selectedContacts.has(c.id));
    $f("#email-recipient-list").markup =
      matches
        .map(
          (c) =>
            `<label class="recipient-option ${selectedContacts.has(c.id) ? "is-picked" : ""} ${emailEligible(c) ? "" : "is-unavailable"}"><input type="checkbox" data-action="email-pick" data-id="${c.id}" ${selectedContacts.has(c.id) ? "checked" : ""} ${emailEligible(c) ? "" : "disabled"} aria-label="Enviar e-mail para ${esc(c.name)}"><span class="recipient-text"><b>${esc(c.name)}</b><small>${esc(c.email || "Sem e-mail cadastrado")}</small>${!emailEligible(c) ? `<span class="recipient-reason">${c.optOut ? "Descadastrado de e-mails" : "Sem e-mail válido"}</span>` : ""}</span></label>`,
        )
        .join("") || empty("Nenhum contato encontrado.");
    const outside = [...selectedContacts].filter(
      (id) => !matches.some((c) => c.id === id),
    ).length;
    $f("#email-selected-count").textContent =
      selectedContacts.size +
      " " +
      (selectedContacts.size === 1
        ? "destinatário selecionado"
        : "destinatários selecionados") +
      (outside ? " · " + outside + " fora do filtro" : "");
    const all = $f("#email-select-all");
    all.checked = allSelected;
    all.indeterminate =
      !allSelected && eligible.some((c) => selectedContacts.has(c.id));
    all.disabled = !eligible.length;
    $f("#email-filter-count").textContent = eligible.length + " disponíveis";
    $f("[type=submit]").disabled = selectedContacts.size === 0;
    if (focusedId)
      $f('[data-action=email-pick][data-id="' + focusedId + '"]')?.focus({
        preventScroll: true,
      });
  }
  function bulkEmailForm(draft = { subject: "", body: "" }) {
    emailComposeForm(draft);
  }

  $("#modal").on("cancel", () => {
    currentAdherenceReqId++;
    currentSuspensionReqId++;
    currentProfileReqId++;
    currentContactEmailReqId++;
    currentListDetailReqId++;
    currentListContactsReqId++;
    currentImportReportReqId++;
    invalidateCampaignRequests();
    currentMessageDetailReqId++;
    currentOccurrenceAuditReqId++;
    automationRuleModalSeq++;
    rulesPanel?.clearReview();
    ruleEditor?.cancel();
  });
  $("#modal").on("close", () => {
    currentAdherenceReqId++;
    currentSuspensionReqId++;
    currentProfileReqId++;
    currentContactEmailReqId++;
    currentListDetailReqId++;
    currentListContactsReqId++;
    currentImportReportReqId++;
    invalidateCampaignRequests();
    currentMessageDetailReqId++;
    currentOccurrenceAuditReqId++;
    automationRuleModalSeq++;
    rulesPanel?.clearReview();
    ruleEditor?.cancel();
    if (!$("#modal").open && user && ["contacts", "donors"].includes(page))
      render();
  });
}
