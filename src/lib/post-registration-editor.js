const endpoint = "/api/post-registration-rules";
export function createRuleEditor({
  admin,
  formModal,
  modal,
  closeModal,
  field,
  selectField,
  esc,
  button,
  find,
  refresh,
  reload,
  expire,
  canStart = () => true,
  request = fetch,
}) {
  let generation = 0,
    disposed = false,
    busy = false,
    pending = null,
    reviewed = null,
    message = "",
    options = null,
    retryAt = 0,
    timer;
  function draw() {
    if (!disposed) refresh();
  }
  function dispose() {
    disposed = true;
    generation++;
    reviewed = null;
    pending = null;
    clearTimeout(timer);
  }
  function cancel() {
    generation++;
    reviewed = null;
  }
  async function read(url) {
    const response = await request(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (disposed) throw Error("Sessão encerrada.");
    if (response.status === 401) {
      dispose();
      expire();
      throw Error("Sua sessão expirou.");
    }
    const data = await response.json();
    if (!response.ok)
      throw Error(data.error || "Não foi possível consultar os dados.");
    return data;
  }
  function choice(values, id) {
    return id && !values.some((v) => v.id === id)
      ? [...values, { id, nome: "Referência indisponível (" + id + ")" }]
      : values;
  }
  async function open(id) {
    if (!admin || disposed || pending || busy || !canStart()) return;
    const ticket = ++generation;
    reviewed = null;
    message = "Carregando configuração…";
    draw();
    try {
      const [catalog, data] = await Promise.all([
        read(endpoint + "/options"),
        id
          ? read(endpoint + "/" + encodeURIComponent(id))
          : Promise.resolve({
              rule: {
                name: "",
                originId: null,
                classification: "inbound",
                stageId: null,
                ownerId: null,
                listId: null,
                task: null,
                version: 1,
              },
            }),
      ]);
      if (disposed || ticket !== generation) return;
      options = catalog;
      const rule = data.rule;
      if (rule.active) {
        message = "Pause a regra antes de editar a configuração.";
        modal(
          "Configuração indisponível",
          '<p class="notice">' + esc(message) + "</p>",
          button("Fechar", "close"),
        );
        draw();
        return;
      }
      if (!options.origins.length)
        throw Error("Nenhuma origem ativa disponível.");
      if (!rule.originId) rule.originId = options.origins[0].id;
      edit(rule, id);
      message = "";
      draw();
    } catch (error) {
      if (!disposed && ticket === generation) {
        message = error.message;
        draw();
      }
    }
  }
  function edit(rule, id) {
    const select = (label, name, items, value, empty) =>
      selectField(
        label,
        name,
        choice(items, value).map((x) => [x.id, x.nome]),
        value ?? "",
        empty,
      );
    formModal(
      id ? "Editar regra pós-cadastro" : "Nova regra pós-cadastro",
      field("Nome *", "name", rule.name, "text", 'required maxlength="180"') +
        select("Origem *", "originId", options.origins, rule.originId) +
        selectField(
          "Classificação *",
          "classification",
          [
            ["inbound", "Inbound"],
            ["outbound", "Outbound"],
          ],
          rule.classification,
        ) +
        select(
          "Etapa inicial",
          "stageId",
          options.stages,
          rule.stageId,
          "Manter cadastro",
        ) +
        select(
          "Responsável fixo",
          "ownerId",
          options.owners,
          rule.ownerId,
          "Manter cadastro",
        ) +
        select(
          "Lista de entrada",
          "listId",
          options.lists,
          rule.listId,
          "Não incluir em lista",
        ) +
        field(
          "Tarefa operacional",
          "taskText",
          rule.task?.text ?? "",
          "text",
          'maxlength="1000"',
        ) +
        field(
          "Prazo da tarefa em dias",
          "days",
          rule.task?.days ?? "",
          "number",
          'min="1" max="365" step="1"',
        ) +
        (rule.task?.days === 0
          ? '<p class="notice">Esta regra possui prazo legado 0. Informe um prazo entre 1 e 365 dias ou remova a tarefa para salvar.</p>'
          : "") +
        '<p class="notice">Salvar mantém a regra inativa. Se fechar ou recarregar durante o envio, consulte as regras antes de tentar novamente.</p>',
      (values) => {
        if (disposed || pending) return;
        const origin = options.origins.find((o) => o.id === values.originId);
        if (!origin) throw Error("Selecione origem válida.");
        const text = values.taskText.trim(),
          days = Number(values.days);
        if (text && (!Number.isInteger(days) || days < 1 || days > 365))
          throw Error("Prazo deve ser inteiro entre 1 e 365 dias.");
        if (!text && values.days !== "")
          throw Error("Informe o texto da tarefa ou remova o prazo.");
        const body = {
          name: values.name.trim(),
          originId: values.originId,
          classification: origin.classificacaoFixa || values.classification,
          stageId: values.stageId || null,
          ownerId: values.ownerId || null,
          listId: values.listId || null,
          task: text ? { text, days } : null,
          ...(id ? { expectedVersion: rule.version } : {}),
        };
        reviewed = { id, body };
        const label = (items, key) =>
          key
            ? choice(items, key).find((x) => x.id === key)?.nome
            : "Manter cadastro / nenhuma";
        const rows = [
          ["Nome", body.name],
          ["Origem", origin.nome],
          ["Classificação", body.classification],
          ["Etapa", label(options.stages, body.stageId)],
          ["Responsável", label(options.owners, body.ownerId)],
          ["Lista", label(options.lists, body.listId)],
          ["Tarefa", body.task?.text ?? "Nenhuma"],
          ["Prazo", body.task?.days ?? "Sem prazo"],
          ["Versão consultada", rule.version],
        ];
        modal(
          "Revisar configuração",
          '<dl class="details">' +
            rows
              .map(
                ([k, v]) =>
                  "<div><dt>" + k + "</dt><dd>" + esc(v) + "</dd></div>",
              )
              .join("") +
            '</dl><p class="notice">Salvar não ativa nem reaplica ações a contatos anteriores.</p>',
          button("Fechar", "close") +
            button("Confirmar salvamento", "rule-save", "", "primary"),
        );
      },
      "Revisar configuração",
    );
    const footer = find("#modal-form .modal-foot");
    if (footer) {
      footer.setAttribute("style", "margin:12px 0 0;flex-wrap:wrap");
    }
    const originField = find('[name="originId"]'),
      classification = find('[name="classification"]');
    const fixed = () => {
      const origin = options.origins.find((o) => o.id === originField.value);
      if (origin?.classificacaoFixa) {
        classification.value = origin.classificacaoFixa;
        classification.setAttribute("aria-disabled", "true");
      } else classification.removeAttribute("aria-disabled");
    };
    originField.onchange = fixed;
    classification.onchange = fixed;
    fixed();
  }
  function confirm() {
    if (disposed || busy || pending || !reviewed) return;
    pending = {
      id: reviewed.id,
      body: JSON.stringify(reviewed.body),
      key: crypto.randomUUID(),
    };
    reviewed = null;
    closeModal();
    return send();
  }
  async function send() {
    if (disposed || busy || !pending || Date.now() < retryAt) return;
    busy = true;
    message = "Aguardando confirmação do salvamento…";
    draw();
    let savedId = null,
      conflict = false;
    try {
      const response = await request(
        endpoint + (pending.id ? "/" + pending.id : ""),
        {
          method: pending.id ? "PATCH" : "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": pending.key,
          },
          body: pending.body,
          signal: AbortSignal.timeout(15000),
        },
      );
      if (disposed) return;
      if (response.status === 401) {
        dispose();
        expire();
        return;
      }
      const data = await response.json().catch(() => null);
      if (disposed) return;
      const retry = response.headers.get("retry-after");
      retryAt = retry
        ? /^\d+$/.test(retry)
          ? Date.now() + Number(retry) * 1000
          : Date.parse(retry) || 0
        : 0;
      if (
        response.status >= 500 ||
        [408, 429].includes(response.status) ||
        (response.status === 409 && retryAt)
      )
        throw Error();
      if (response.ok) {
        if (!data?.rule?.id || typeof data.rule.version !== "number")
          throw Error();
        savedId = data.rule.id;
        message = "Resposta de salvamento confirmada.";
      } else {
        conflict = response.status === 409;
        message =
          (conflict ? "Conflito. " : "") +
          (data?.error || "Salvamento recusado.");
        savedId = pending.id;
      }
      pending = null;
    } catch {
      if (disposed) return;
      message =
        "Resultado não confirmado. Recupere a mesma operação. Após fechar ou recarregar, consulte o estado antes de criar outra intenção.";
      if (retryAt > Date.now())
        timer = setTimeout(draw, retryAt - Date.now() + 5);
    } finally {
      busy = false;
      if (!disposed) {
        await reload();
        if (savedId) {
          try {
            const current = await read(endpoint + "/" + savedId);
            if (!disposed)
              message +=
                " Estado atual consultado. Versão " +
                current.rule.version +
                (current.rule.active ? " · Ativa" : " · Inativa");
          } catch (e) {
            if (!disposed) message += " " + e.message;
          }
        }
        draw();
      }
    }
  }
  function html() {
    if (!admin) return "";
    return (
      '<section class="panel rule-configuration"><div class="panel-body"><p role="status">' +
      esc(message) +
      "</p>" +
      (!busy && !pending && canStart()
        ? button("Nova regra pós-cadastro", "rule-new", "", "secondary small")
        : "") +
      (pending && !busy
        ? Date.now() < retryAt
          ? " Aguarde antes de recuperar."
          : button(
              "Recuperar salvamento",
              "rule-save-replay",
              "",
              "secondary small",
            )
        : "") +
      "<p><small>Configuração restrita a administradores para regras inativas.</small></p></div></section>"
    );
  }
  return { open, confirm, send, html, dispose, cancel };
}
