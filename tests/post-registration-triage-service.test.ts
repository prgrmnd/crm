import { test } from "node:test";
import assert from "node:assert/strict";
import {
  POST_REGISTRATION_COMPLETED_EVENT,
  PostRegistrationTriageError,
  buildPostRegistrationTaskOriginKey,
  executePostRegistrationTriage,
} from "../src/lib/post-registration-triage-service.ts";

test("[Issue #99] chave_origem da tarefa é determinística por contato, regra e versão", () => {
  const contactId = "11111111-1111-4111-8111-111111111111";
  const ruleId = "22222222-2222-4222-8222-222222222222";

  const first = buildPostRegistrationTaskOriginKey(contactId, ruleId, 3);
  const second = buildPostRegistrationTaskOriginKey(contactId, ruleId, 3);

  assert.equal(first, second);
  assert.equal(
    first,
    `pos_cadastro:${contactId}:${ruleId}:3:acompanhamento`,
  );
  assert.notEqual(
    first,
    buildPostRegistrationTaskOriginKey(contactId, ruleId, 4),
  );
});

test("[Issue #99] contrato do evento de conclusão permanece estável", () => {
  assert.equal(
    POST_REGISTRATION_COMPLETED_EVENT,
    "captacao.pos_cadastro_concluido",
  );
});

test("[Issue #99] erro de triagem carrega status HTTP e código estável", () => {
  const error = new PostRegistrationTriageError(
    409,
    "Responsável inválido.",
    "TRIAGE_INVALID_OWNER",
  );

  assert.equal(error.name, "PostRegistrationTriageError");
  assert.equal(error.status, 409);
  assert.equal(error.code, "TRIAGE_INVALID_OWNER");
  assert.equal(error.message, "Responsável inválido.");
});

test("[Issue #99] triagem exige excluidoEm === null e rejeita contato soft-deleted", async () => {
  const contactId = "11111111-1111-4111-8111-111111111111";
  const correlationId = "33333333-3333-4333-8333-333333333333";
  const actor = {
    id: "44444444-4444-4444-8444-444444444444",
    name: "Admin Triagem",
    email: "admin@luz.example",
    profile: "administrador" as const,
  };

  let capturedWhere: Record<string, unknown> | undefined;
  let ruleLookedUp = false;
  const txFilterCheck: any = {
    contato: {
      findFirst: async (args: any) => {
        capturedWhere = args?.where;
        return null;
      },
    },
    postCadastroExecucao: {
      findUnique: async () => {
        ruleLookedUp = true;
        return null;
      },
    },
  };

  await assert.rejects(
    () =>
      executePostRegistrationTriage(txFilterCheck, {
        contactId,
        actor,
        correlationId,
      }),
    (err: unknown) =>
      err instanceof PostRegistrationTriageError &&
      err.status === 404 &&
      err.code === "TRIAGE_CONTACT_NOT_FOUND",
  );
  assert.deepEqual(capturedWhere, { id: contactId, excluidoEm: null });
  assert.equal(ruleLookedUp, false);

  // Defesa em profundidade: mesmo que findFirst retorne registro com excluidoEm preenchido, é bloqueado.
  const txSoftDeletedRow: any = {
    contato: {
      findFirst: async () => ({
        id: contactId,
        excluidoEm: new Date("2026-12-26T00:00:00.000Z"),
        origemId: "orig-1",
        classificacao: "inbound",
        etapaCaptacaoId: "stage-1",
        responsavelId: actor.id,
        etapaCaptacao: { codigo: "aprendizado_descoberta" },
      }),
    },
    postCadastroExecucao: {
      findUnique: async () => {
        ruleLookedUp = true;
        return null;
      },
    },
  };

  await assert.rejects(
    () =>
      executePostRegistrationTriage(txSoftDeletedRow, {
        contactId,
        actor,
        correlationId,
      }),
    (err: unknown) =>
      err instanceof PostRegistrationTriageError &&
      err.status === 404 &&
      err.code === "TRIAGE_CONTACT_NOT_FOUND",
  );
  assert.equal(ruleLookedUp, false);
});
