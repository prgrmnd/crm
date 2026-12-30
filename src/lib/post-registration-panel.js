const endpoint = "/api/post-registration-rules";

function retryTime(value) {
  if (!value) return 0;
  return /^\d+$/.test(value)
    ? Date.now() + Number(value) * 1000
    : Date.parse(value) || 0;
}

function classification(group) {
  return (
    (group.classification === "inbound" ? "Inbound" : "Outbound") +
    (group.fixedClassification ? " (fixa)" : "")
  );
}

// Instância por sessão. Nem o catálogo nem o comando pendente entram no estado local do CRM.
export function createRulesPanel({
  admin,
  refresh,
  expire,
  modal,
  closeModal,
  button,
  badge,
  esc,
  empty,
  fallbackHtml = null,
  request = fetch,
}) {
  let groups = null,
    demoMode = false,
    loading = false,
    sending = false,
    error = "",
    notice = "",
    pending = null,
    reviewed = null;
  let generation = 0,
    disposed = false,
    visible = false,
    retryAt = 0,
    timer;

  function draw() {
    if (visible && !disposed) refresh();
  }
  function expireSession() {
    dispose();
    expire();
  }
  function dispose() {
    disposed = true;
    demoMode = false;
    generation++;
    clearTimeout(timer);
    pending = null;
    reviewed = null;
  }
  function clearReview() {
    reviewed = null;
  }
  function show(open) {
    if (visible === open || disposed) return;
    visible = open;
    if (!open) {
      generation++;
      loading = false;
      reviewed = null;
    } else if (!sending) void load();
  }
  async function load() {
    if (disposed || sending || loading) return;
    const ticket = ++generation;
    loading = true;
    reviewed = null;
    error = "";
    draw();
    try {
      const response = await request(endpoint, {
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (ticket !== generation) return;
      if (response.status === 401) return expireSession();
      if (response.status === 403) {
        demoMode = false;
        groups = null;
        error = "Você não tem acesso a estas regras.";
        return;
      }
      if (response.status === 503) {
        const data = await response.json().catch(() => null);
        if (ticket !== generation) return;
        if (
          data?.code === "DATABASE_NOT_CONFIGURED" &&
          typeof fallbackHtml === "function"
        ) {
          demoMode = true;
          groups = null;
          error = "";
          return;
        }
        throw Error();
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (ticket !== generation) return;
      if (
        !Array.isArray(data.groups) ||
        !data.groups.every(
          (g) => Array.isArray(g.rules) && g.rules.every((r) => r.summary),
        )
      )
        throw Error();
      demoMode = false;
      groups = data.groups;
    } catch {
      if (ticket === generation) {
        demoMode = false;
        error =
          "Não foi possível atualizar as regras. " +
          (groups?.length
            ? "A lista mostra a última consulta confirmada."
            : "Tente novamente.");
      }
    } finally {
      if (ticket === generation) {
        loading = false;
        draw();
      }
    }
  }

  function allowed(rule) {
    return (
      admin &&
      rule.canToggle === true &&
      !pending &&
      !sending &&
      !loading &&
      !error
    );
  }
  function review(id, replace = false) {
    reviewed = null;
    for (const group of groups ?? []) {
      const rule = group.rules.find((r) => r.id === id);
      if (!rule) continue;
      const { summary } = rule;
      const fields = [
        ["Regra", rule.name],
        ["Origem", group.originName],
        ["Classificação", classification(group)],
        ["Versão", rule.version],
        ["Estado", rule.active ? "Ativa" : "Pausada"],
        ["Etapa", summary.stage ?? "Manter cadastro"],
        ["Lista", summary.list ?? "Nenhuma"],
        [
          "Prazo",
          summary.days == null ? "Sem prazo" : summary.days + " dia(s)",
        ],
      ];
      const previous = replace
        ? group.rules.find((r) => r.active && r.id !== id)
        : null;
      const canReplace =
        admin &&
        previous &&
        !rule.active &&
        rule.summary.days !== 0 &&
        !pending &&
        !sending &&
        !loading &&
        !error;
      const confirm = replace ? canReplace : allowed(rule);
      if (confirm)
        reviewed = {
          ...rule,
          ...(previous
            ? {
                replaceActive: {
                  id: previous.id,
                  expectedVersion: previous.version,
                },
              }
            : {}),
        };
      modal(
        "Revisar regra pós-cadastro",
        '<dl class="details">' +
          fields
            .map(
              ([label, value]) =>
                `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`,
            )
            .join("") +
          '</dl><p class="notice">' +
          (previous
            ? "Substituir " +
              esc(previous.name) +
              " de forma atômica. A regra atual será pausada. "
            : rule.active
              ? "Pausar esta regra para novos cadastros. "
              : "A ativação vale para novos cadastros. ") +
          "Este resumo não inclui o responsável nem o texto da tarefa.</p>",
        button("Fechar", "close") +
          (confirm
            ? button(
                previous
                  ? "Substituir regra ativa"
                  : rule.active
                    ? "Pausar regra"
                    : "Ativar regra",
                "rule-confirm",
                id,
                "primary",
              )
            : ""),
      );
      return;
    }
  }

  function confirm(id) {
    if (
      !reviewed ||
      reviewed.id !== id ||
      !(reviewed.replaceActive
        ? admin && !pending && !sending && !loading && !error
        : allowed(reviewed))
    )
      return;
    pending = {
      id,
      key: crypto.randomUUID(),
      body: JSON.stringify({
        active: !reviewed.active,
        expectedVersion: reviewed.version,
        ...(reviewed.replaceActive
          ? { replaceActive: reviewed.replaceActive }
          : {}),
      }),
    };
    reviewed = null;
    closeModal();
    return send();
  }

  async function send() {
    if (!pending || sending || loading || disposed || Date.now() < retryAt)
      return;
    const replay = !!notice;
    sending = true;
    notice = "";
    draw();
    try {
      const response = await request(
        endpoint + "/" + encodeURIComponent(pending.id) + "/status",
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": pending.key,
          },
          body: pending.body,
          signal: AbortSignal.timeout(15000),
        },
      );
      if (disposed) return;
      if (response.status === 401) return expireSession();
      const data = await response.json().catch(() => null);
      if (disposed) return;
      retryAt = retryTime(response.headers.get("Retry-After"));
      if (
        response.status >= 500 ||
        [408, 429].includes(response.status) ||
        (response.status === 409 && retryAt)
      )
        throw Error();
      if (response.ok) {
        if (
          data?.rule?.id !== pending.id ||
          data.rule.active !== JSON.parse(pending.body).active ||
          typeof data.changed !== "boolean"
        )
          throw Error();
        notice = replay
          ? "Resposta recuperada. Confira o estado na consulta atualizada."
          : data.changed
            ? "Alteração de estado confirmada."
            : "O estado já estava confirmado.";
      } else if (response.status === 403)
        notice = "Você não tem permissão para ativar esta regra.";
      else
        notice =
          data?.error || "O servidor recusou a ativação. Revise a regra.";
      pending = null;
    } catch {
      if (disposed) return;
      notice =
        "Resultado não confirmado. Recupere a resposta da mesma operação.";
      if (retryAt > Date.now())
        timer = setTimeout(draw, retryAt - Date.now() + 10);
    } finally {
      sending = false;
      if (visible && !disposed) await load();
    }
  }

  function html() {
    if (demoMode && typeof fallbackHtml === "function") return fallbackHtml();
    const busy = loading || sending;
    const retry =
      pending && !busy
        ? Date.now() < retryAt
          ? "Aguarde para recuperar."
          : button("Recuperar resposta", "rule-replay", "", "secondary small")
        : "";
    const status = sending
      ? "Aguarde a confirmação da ativação…"
      : loading
        ? "Consultando regras…"
        : "";
    const rows = (groups ?? [])
      .map((group) => {
        const active = group.rules.some((r) => r.active);
        return `<section data-id="${esc(group.originId)}:${esc(group.classification)}"><div class="panel-header"><h3>${esc(group.originName)} · ${classification(group)}</h3>${badge(active ? "Com regra ativa" : "Sem regra ativa", active ? "" : "gray")}</div>
 ${group.rules
   .map((rule) => {
     const reason = !admin
       ? "Somente consulta"
       : rule.active
         ? "Pausa disponível mediante revisão"
         : active
           ? "Já existe uma regra ativa"
           : !rule.canToggle
             ? "Ativação indisponível no momento"
             : "";
     return `<article class="list-row"><div><h3>${esc(rule.name)} ${badge(rule.active ? "Ativa" : "Pausada", rule.active ? "" : "gray")}</h3><small>Versão ${esc(rule.version)}${reason ? " · " + reason : ""}</small></div>${busy ? "" : button(allowed(rule) ? (rule.active ? "Revisar pausa" : "Revisar e ativar") : "Ver resumo", "rule-review", rule.id, "secondary small")}${admin && !busy && !rule.active && rule.summary.days !== 0 ? button("Editar configuração", "rule-edit", rule.id, "quiet small") : ""}${admin && active && !rule.active && rule.summary.days !== 0 && !busy && !pending && !error ? button("Substituir ativa", "rule-replace", rule.id, "secondary small") : ""}</article>`;
   })
   .join("")}</section>`;
      })
      .join("");
    return `<section class="panel intake-rules"><div class="panel-header"><div><h2>Tratamento pós-cadastro</h2><p>Regras por origem e classificação. Configuração disponível a administradores para regras inativas.</p></div>${busy ? "" : button(error ? "Tentar novamente" : "Atualizar", "rule-refresh", "", "secondary small")}</div>
 <div class="panel-body"><div role="status">${status}${notice ? `<p class="notice">${esc(notice)} ${retry}</p>` : ""}</div>${error ? `<p class="notice red" role="alert">${esc(error)}</p>` : ""}${rows || (!busy && !error && groups ? empty("Nenhuma regra pós-cadastro encontrada.") : "")}</div></section>`;
  }
  return {
    show,
    html,
    load,
    review,
    clearReview,
    confirm,
    send,
    dispose,
    isDemoMode: () => demoMode,
    isReady: () =>
      visible &&
      !demoMode &&
      groups !== null &&
      !loading &&
      !error &&
      !pending &&
      !sending,
  };
}
