import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "./auth-service.ts";
import { recordAuditEvent } from "./audit-service.ts";
import {
  CADENCE_EXIT_CANCEL_REASON,
  CADENCE_EXIT_EVENT_TYPE,
  cancelPendingAutomationExecutionsForContact,
} from "./automation-engine-service.ts";
import { ContactServiceError, isValidUuid } from "./contact-service.ts";
import { lossCivilDate } from "./loss-dates.mjs";
import {
  validateCadenceResume,
  validateLossExit,
  validateScheduling,
} from "./loss-validation.ts";

export async function updateLossLifecycle(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  id: string,
  input: Record<string, unknown>,
  correlationId: string,
  now = new Date(),
) {
  const { action } = input;
  if (action !== "exit" && action !== "move" && action !== "resume") {
    throw new ContactServiceError(400, "Operação de perdas inválida.");
  }
  if (!isValidUuid(id)) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  // Todas as operações de perdas adquirem o mesmo lock do contato primeiro.
  // A saída e a retomada também invalidam versões antigas da captação.
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM contatos WHERE id = ${id}::uuid AND excluido_em IS NULL FOR UPDATE
  `;
  if (!locked.length) {
    throw new ContactServiceError(404, "Contato não encontrado.");
  }

  const contact = await tx.contato.findUniqueOrThrow({ where: { id } });
  if (input.version !== contact.versao) {
    throw new ContactServiceError(
      409,
      "O contato foi alterado. Recarregue a ficha e tente novamente.",
      "VERSION_CONFLICT",
    );
  }
  const episode = await tx.episodioPerda.findFirst({
    where: { contatoId: id, encerradoEm: null },
    include: { etapaPerda: true, etapaCaptacaoSaida: true },
  });
  const today = lossCivilDate(now);
  let episodeId: string;
  let before: object | undefined;
  let after: object;
  let reason: string | undefined;
  let auditAction: string;

  if (action === "exit") {
    if (episode) {
      throw new ContactServiceError(
        409,
        "Este contato já está fora da cadência.",
      );
    }
    const reasons = await tx.motivoPerda.findMany();
    const result = validateLossExit(
      {
        reasonCode: input.reasonCode,
        note: input.note,
        exitDate: input.exitDate,
      },
      {
        reasons: reasons.map(({ codigo, exigeObservacao }) => ({
          code: codigo,
          requiresNote: exigeObservacao,
        })),
        registrationDate: lossCivilDate(contact.dataCadastro),
        referenceDate: today,
      },
    );
    if (!result.ok) {
      const message = {
        reasonCode: "Selecione um motivo de perda válido.",
        note: "Informe uma observação válida. Ela é obrigatória para Outros e aceita até 2.000 caracteres.",
        exitDate: "Informe uma data de saída válida entre o cadastro e hoje.",
        dateContext:
          "A data de cadastro do contato é incompatível com a data de saída.",
      }[result.field];
      throw new ContactServiceError(400, message, result.code);
    }
    const initial = await tx.etapaPerda.findUniqueOrThrow({
      where: { codigo: "perda_registrada" },
    });
    const created = await tx.episodioPerda.create({
      data: {
        contatoId: id,
        motivoPerdaId: reasons.find(
          ({ codigo }) => codigo === result.value.reasonCode,
        )!.id,
        etapaPerdaId: initial.id,
        etapaCaptacaoSaidaId: contact.etapaCaptacaoId,
        usuarioRegistroId: actor.id,
        dataSaida: new Date(result.value.exitDate),
        observacao: result.value.note || null,
      },
    });
    await tx.contato.update({
      where: { id },
      data: { versao: { increment: 1 } },
    });
    // PB-036: emite evento na Outbox e cancela imediatamente disparos
    // pendentes de automação para o contato na saída da cadência (PB-015).
    const exitEvent = await tx.eventoDominio.create({
      data: {
        tipo: CADENCE_EXIT_EVENT_TYPE,
        agregadoTipo: "EpisodioPerda",
        agregadoId: created.id,
        contatoId: id,
        atorTipo: "usuario",
        atorId: actor.id,
        payload: {
          contatoId: id,
          episodioId: created.id,
          motivo: result.value.reasonCode,
          etapaCaptacaoSaidaId: contact.etapaCaptacaoId,
          dataSaida: result.value.exitDate,
        },
        chaveDeduplicacao: `${CADENCE_EXIT_EVENT_TYPE}:${created.id}`,
        correlacaoId: correlationId,
      },
    });
    await cancelPendingAutomationExecutionsForContact(tx, {
      contactId: id,
      reason: CADENCE_EXIT_CANCEL_REASON,
      cancelledByEventId: exitEvent.id,
      now,
    });
    episodeId = created.id;
    auditAction = "contato.cadencia_saida";
    reason = result.value.note || undefined;
    after = {
      motivo: result.value.reasonCode,
      etapaPerda: initial.codigo,
      etapaCaptacaoSaidaId: contact.etapaCaptacaoId,
      dataSaida: result.value.exitDate,
    };
  } else {
    if (!episode || episode.id !== input.episodeId) {
      throw new ContactServiceError(
        409,
        "O episódio informado não está aberto. Recarregue a ficha.",
      );
    }
    episodeId = episode.id;
    before = {
      etapaPerda: episode.etapaPerda.codigo,
      dataRetomada: episode.dataRetomada?.toISOString().slice(0, 10) ?? null,
    };
    if (action === "move") {
      const stage =
        typeof input.stage === "number" &&
        Number.isInteger(input.stage) &&
        input.stage >= 0 &&
        input.stage < 5
          ? await tx.etapaPerda.findUnique({
              where: { ordem: input.stage + 1 },
            })
          : null;
      if (!stage) {
        throw new ContactServiceError(
          400,
          "Selecione uma etapa de perdas válida.",
        );
      }
      if (
        input.note != null &&
        (typeof input.note !== "string" || input.note.trim().length > 2000)
      ) {
        throw new ContactServiceError(
          400,
          "Informe uma observação com até 2.000 caracteres.",
        );
      }
      const result = validateScheduling(
        {
          requiresScheduling: stage.exigeAgendamento,
          followUpDate: stage.exigeAgendamento ? input.followUpDate : undefined,
        },
        { referenceDate: today, allowSameDay: false },
      );
      if (!result.ok) {
        throw new ContactServiceError(
          400,
          "Informe uma data de retomada posterior a hoje.",
          result.code,
        );
      }
      reason = typeof input.note === "string" ? input.note.trim() : undefined;
      after = {
        etapaPerda: stage.codigo,
        dataRetomada: result.value.followUpDate,
      };
      if (
        stage.id === episode.etapaPerdaId &&
        result.value.followUpDate ===
          (episode.dataRetomada?.toISOString().slice(0, 10) ?? null) &&
        !reason
      )
        return { episodeId };
      await tx.episodioPerda.update({
        where: { id: episode.id },
        data: {
          etapaPerdaId: stage.id,
          dataRetomada: result.value.followUpDate
            ? new Date(result.value.followUpDate)
            : null,
        },
      });
      await tx.contato.update({
        where: { id },
        data: { versao: { increment: 1 } },
      });
      auditAction = "contato.etapa_perda_alterada";
    } else {
      const stages = await tx.etapaCaptacao.findMany({
        orderBy: { ordem: "asc" },
      });
      const returnStage =
        input.stage == null
          ? undefined
          : stages.find(({ ordem }) => ordem - 1 === input.stage);
      if (input.stage != null && !returnStage) {
        throw new ContactServiceError(
          400,
          "Selecione uma etapa de captação válida.",
        );
      }
      const result = validateCadenceResume(
        { reason: input.reason, returnStageCode: returnStage?.codigo },
        {
          episode: {
            closedAt: null,
            exitCaptureStageCode: episode.etapaCaptacaoSaida.codigo,
            exitDate: episode.dataSaida.toISOString().slice(0, 10),
          },
          captureStageCodes: stages.map(({ codigo }) => codigo),
          // PB-063/PB-065 ainda não fornecem uma fila física.
          messages: [],
          referenceDate: today,
        },
      );
      if (!result.ok) {
        throw new ContactServiceError(
          400,
          result.field === "dateContext"
            ? "O encerramento não pode anteceder a saída."
            : "Informe um motivo de retomada válido com até 2.000 caracteres.",
          result.code,
        );
      }
      const stage = stages.find(
        ({ codigo }) => codigo === result.value.returnStageCode,
      )!;
      const changedStage = stage.id !== contact.etapaCaptacaoId;
      await tx.contato.update({
        where: { id },
        data: {
          ...(changedStage ? { etapaCaptacaoId: stage.id } : {}),
          versao: { increment: 1 },
        },
      });
      if (changedStage) {
        await tx.contatoEtapa.create({
          data: {
            contatoId: id,
            etapaAnteriorId: contact.etapaCaptacaoId,
            etapaId: stage.id,
            usuarioId: actor.id,
          },
        });
      }
      await tx.episodioPerda.update({
        where: { id: episode.id },
        data: { encerradoEm: now },
      });
      auditAction = "contato.cadencia_retomada";
      reason = result.value.reason;
      after = { encerradoEm: now.toISOString(), etapaCaptacaoId: stage.id };
    }
  }

  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      contactId: id,
      action: auditAction,
      entityType: "EpisodioPerda",
      entityId: episodeId,
      correlationId,
      before,
      after,
      reason,
    },
    tx,
  );
  return { episodeId };
}
