import { test } from "node:test";
import assert from "node:assert/strict";
import { createRuleEditor } from "../src/lib/post-registration-editor.js";
const options = {
  origins: [{ id: "origin", nome: "Site", classificacaoFixa: "inbound" }],
  stages: [{ id: "stage", nome: "Etapa" }],
  owners: [{ id: "owner", nome: "Responsável" }],
  lists: [{ id: "list", nome: "Lista" }],
};
const rule = {
  id: "rule",
  name: "Configuração",
  originId: "origin",
  classification: "inbound",
  stageId: "stage",
  ownerId: "owner",
  listId: "list",
  task: { text: "Tarefa", days: 2 },
  version: 3,
  active: false,
};
const values = {
  name: "Configuração",
  originId: "origin",
  classification: "outbound",
  stageId: "stage",
  ownerId: "owner",
  listId: "list",
  taskText: "Tarefa",
  days: "2",
};
function rig(request, extra = {}) {
  const ui = { forms: [], dialogs: [], expired: false };
  const nodes = {
    "#modal-form .modal-foot": {
      setAttribute(k, v) {
        ui.footer = v;
      },
    },
    '[name="originId"]': { value: "origin" },
    '[name="classification"]': { setAttribute() {}, removeAttribute() {} },
  };
  const editor = createRuleEditor({
    admin: true,
    request,
    refresh() {},
    reload: async () => {},
    expire() {
      ui.expired = true;
    },
    formModal: (title, html, submit) => ui.forms.push({ title, html, submit }),
    modal: (...args) => ui.dialogs.push(args.join("")),
    closeModal() {},
    field: (label, name, v) => name + "=" + v,
    selectField: (label, name, items, v) => name + "=" + v,
    find: (k) => nodes[k],
    esc: (v) => String(v).replaceAll("<", "&lt;"),
    button: (label, action) => label + " " + action,
    ...extra,
  });
  return Object.assign(ui, editor);
}
test("envia configuração completa com revisão, sem apagar referências", async () => {
  let sent;
  const ui = rig(async (url, opts) => {
    if (opts.method) {
      sent = opts;
      return Response.json({ rule, changed: false });
    }
    return Response.json(url.endsWith("/options") ? options : { rule });
  });
  await ui.open("rule");
  assert.match(ui.forms[0].html, /ownerId=owner/);
  assert.match(ui.footer, /margin:12px 0 0/);
  ui.forms[0].submit(values);
  assert.match(ui.dialogs[0], /Revisar|Responsável/);
  assert.equal(sent, undefined);
  await ui.confirm();
  assert.deepEqual(JSON.parse(sent.body), {
    name: rule.name,
    originId: "origin",
    classification: "inbound",
    stageId: "stage",
    ownerId: "owner",
    listId: "list",
    task: rule.task,
    expectedVersion: 3,
  });
});
test("perda de resposta preserva chave e bytes e bloqueia duplo clique", async () => {
  const gate = Promise.withResolvers(),
    attempts = [];
  const ui = rig(async (url, opts) => {
    if (opts.method) {
      attempts.push([opts.headers["idempotency-key"], opts.body]);
      if (attempts.length === 1) return gate.promise;
      return Response.json({ rule });
    }
    return Response.json(url.endsWith("/options") ? options : { rule });
  });
  await ui.open("rule");
  ui.forms[0].submit(values);
  const pending = ui.confirm();
  ui.confirm();
  ui.send();
  assert.equal(attempts.length, 1);
  gate.reject(Error("Rede"));
  await pending;
  assert.match(ui.html(), /Recuperar salvamento/);
  await ui.send();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
});
test("resposta antiga e troca de sessão descartadas", async () => {
  const gate = Promise.withResolvers();
  const ui = rig(async () => gate.promise);
  const p = ui.open("rule");
  ui.dispose();
  gate.resolve(Response.json(options));
  await p;
  assert.equal(ui.forms.length, 0);
});
test("sessão expirada e acesso negado não abrem formulário", async () => {
  for (const status of [401, 403]) {
    const ui = rig(async () =>
      Response.json({ error: "Acesso negado" }, { status }),
    );
    await ui.open("rule");
    assert.equal(ui.forms.length, 0);
    assert.equal(ui.expired, status === 401);
  }
});
test("ativas exigem pausa; prazo zero legado abre para correção; operador e consulta pendente não iniciam", async () => {
  const activeUi = rig(async (url) =>
    Response.json(
      url.endsWith("/options") ? options : { rule: { ...rule, active: true } },
    ),
  );
  await activeUi.open("rule");
  assert.equal(activeUi.forms.length, 0);
  assert.match(activeUi.dialogs[0], /Pause a regra/);

  const zeroUi = rig(async (url) =>
    Response.json(
      url.endsWith("/options")
        ? options
        : { rule: { ...rule, task: { text: "Antiga", days: 0 } } },
    ),
  );
  await zeroUi.open("rule");
  assert.equal(zeroUi.forms.length, 1);
  assert.match(zeroUi.forms[0].html, /days=0/);
  assert.match(zeroUi.forms[0].html, /prazo legado 0/);
  assert.throws(
    () => zeroUi.forms[0].submit({ ...values, days: "0" }),
    /Prazo deve ser inteiro entre 1 e 365 dias/,
  );
  zeroUi.forms[0].submit({ ...values, days: "2" });
  assert.match(zeroUi.dialogs[0], /Revisar configuração/);

  for (const extra of [{ admin: false }, { canStart: () => false }]) {
    let calls = 0;
    const ui = rig(async () => {
      calls++;
      throw Error();
    }, extra);
    await ui.open("rule");
    assert.equal(calls, 0);
  }
});
test("conflito de versão reconsulta sem enviar nova intenção", async () => {
  let writes = 0,
    reads = 0;
  const ui = rig(async (url, opts) => {
    if (opts.method) {
      writes++;
      return Response.json({ error: "Versão desatualizada." }, { status: 409 });
    }
    reads++;
    return Response.json(
      url.endsWith("/options")
        ? options
        : { rule: { ...rule, version: reads > 2 ? 4 : 3 } },
    );
  });
  await ui.open("rule");
  ui.forms[0].submit(values);
  await ui.confirm();
  assert.equal(writes, 1);
  assert.match(ui.html(), /Conflito.*Versão 4/s);
});

test("cancelar uma consulta em voo não abre um formulário antigo", async () => {
  const gate = Promise.withResolvers();
  const ui = rig(async () => gate.promise);
  const pending = ui.open("rule");
  ui.cancel();
  gate.resolve(Response.json(options));
  await pending;
  assert.equal(ui.forms.length, 0);
  assert.equal(ui.expired, false);
});
