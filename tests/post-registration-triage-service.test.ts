import { test } from "node:test";
import assert from "node:assert/strict";
import {
  POST_REGISTRATION_COMPLETED_EVENT,
  PostRegistrationTriageError,
  buildPostRegistrationTaskOriginKey,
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
