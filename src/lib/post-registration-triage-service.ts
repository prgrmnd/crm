import type { Prisma } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { ensureActiveContactListLink } from "@/lib/list-service.ts";

export const POST_REGISTRATION_COMPLETED_EVENT =
  "captacao.pos_cadastro_concluido";

export type PostRegistrationTriageSituation = "concluida" | "sem_regra";

export class PostRegistrationTriageError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = "PostRegistrationTriageError";
    this.status = status;
    this.code = code;
  }
}

export interface ExecutePostRegistrationTriageInput {
  contactId: string;
  actor: AuthenticatedUser;
  correlationId: string;
}

export interface PostRegistrationTriageResult {
  situacao: PostRegistrationTriageSituation;
  regraId: string | null;
  versaoRegra: number | null;
  etapaFinal: string;
  responsavelId: string;
  listaId: string | null;
  tarefaId: string | null;
  jaExecutada: boolean;
}

export function buildPostRegistrationTaskOriginKey(
  contactId: string,
  ruleId: string,
  ruleVersion: number,
): string {
  return `pos_cadastro:${contactId}:${ruleId}:${ruleVersion}:acompanhamento`;
}

function configError(message: string, code: string) {
  return new PostRegistrationTriageError(409, message, code);
}

/**
 * Executa a triagem operacional pós-cadastro dentro da transação do caso de uso
 * de criação do contato. Não abre transação própria e não captura erros:
 * qualquer falha propaga para provocar rollback integral.
 */
export async function executePostRegistrationTriage(
  tx: Prisma.TransactionClient,
  input: ExecutePostRegistrationTriageInput,
): Promise<PostRegistrationTriageResult> {
  const contact = await tx.contato.findFirst({
    where: { id: input.contactId, excluidoEm: null },
    include: {
      origem: true,
      etapaCaptacao: true,
      responsavel: { select: { id: true, ativo: true } },
    },
  });
  if (!contact || contact.excluidoEm !== null) {
    throw new PostRegistrationTriageError(
      404,
      "Contato não encontrado para a triagem pós-cadastro.",
      "TRIAGE_CONTACT_NOT_FOUND",
    );
  }

  const existing = await tx.postCadastroExecucao.findUnique({
    where: { contatoId: contact.id },
  });
  if (existing) {
    return {
      situacao: existing.situacao as PostRegistrationTriageSituation,
      regraId: existing.regraId,
      versaoRegra: existing.versaoRegra,
      etapaFinal: contact.etapaCaptacao.codigo,
      responsavelId: contact.responsavelId,
      listaId: null,
      tarefaId: null,
      jaExecutada: true,
    };
  }

  const rule = await tx.postCadastroRegra.findFirst({
    where: {
      origemId: contact.origemId,
      classificacao: contact.classificacao,
      ativa: true,
    },
    orderBy: { versao: "desc" },
  });

  if (!rule) {
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO execucoes_pos_cadastro
        (contato_id, regra_id, versao_regra, situacao, correlacao_id)
      VALUES (${contact.id}::uuid, NULL, NULL, 'sem_regra', ${input.correlationId}::uuid)
      ON CONFLICT (contato_id) DO NOTHING
      RETURNING id
    `;
    if (inserted.length === 0) {
      const concurrent = await tx.postCadastroExecucao.findUniqueOrThrow({
        where: { contatoId: contact.id },
      });
      return {
        situacao: concurrent.situacao as PostRegistrationTriageSituation,
        regraId: concurrent.regraId,
        versaoRegra: concurrent.versaoRegra,
        etapaFinal: contact.etapaCaptacao.codigo,
        responsavelId: contact.responsavelId,
        listaId: null,
        tarefaId: null,
        jaExecutada: true,
      };
    }

    const completedAt = new Date();
    await tx.postCadastroExecucao.update({
      where: { id: inserted[0].id },
      data: { concluidoEm: completedAt },
    });

    await recordAuditEvent(
      {
        actorType: "sistema",
        actorId: null,
        contactId: contact.id,
        action: "captacao.pos_cadastro_sem_regra",
        entityType: "Contato",
        entityId: contact.id,
        correlationId: input.correlationId,
        after: {
          situacao: "sem_regra",
          etapaFinal: contact.etapaCaptacao.codigo,
          responsavelId: contact.responsavelId,
        },
      },
      tx,
    );

    await tx.eventoDominio.create({
      data: {
        tipo: POST_REGISTRATION_COMPLETED_EVENT,
        versaoEsquema: 1,
        agregadoTipo: "Contato",
        agregadoId: contact.id,
        contatoId: contact.id,
        atorTipo: "sistema",
        atorId: null,
        payload: {
          contatoId: contact.id,
          situacao: "sem_regra",
          regraId: null,
          versaoRegra: null,
          etapaFinal: contact.etapaCaptacao.codigo,
          responsavelId: contact.responsavelId,
          listaId: null,
          tarefaId: null,
        },
        chaveDeduplicacao: `${POST_REGISTRATION_COMPLETED_EVENT}:${contact.id}`,
        correlacaoId: input.correlationId,
      },
    });

    return {
      situacao: "sem_regra",
      regraId: null,
      versaoRegra: null,
      etapaFinal: contact.etapaCaptacao.codigo,
      responsavelId: contact.responsavelId,
      listaId: null,
      tarefaId: null,
      jaExecutada: false,
    };
  }

  let finalStageId = contact.etapaCaptacaoId;
  let finalStageCode = contact.etapaCaptacao.codigo;
  if (rule.etapaInicialId && rule.etapaInicialId !== contact.etapaCaptacaoId) {
    const stage = await tx.etapaCaptacao.findUnique({
      where: { id: rule.etapaInicialId },
      select: { id: true, codigo: true },
    });
    if (!stage) {
      throw configError(
        "Etapa inicial configurada na triagem pós-cadastro não existe.",
        "TRIAGE_INVALID_STAGE",
      );
    }
    finalStageId = stage.id;
    finalStageCode = stage.codigo;
  }

  const finalOwnerId = rule.responsavelId ?? contact.responsavelId;
  const owner = await tx.usuario.findFirst({
    where: { id: finalOwnerId, ativo: true },
    select: { id: true },
  });
  if (!owner) {
    throw configError(
      "Responsável configurado na triagem pós-cadastro está inativo ou não existe.",
      "TRIAGE_INVALID_OWNER",
    );
  }

  if (rule.listaId) {
    const list = await tx.listaContato.findUnique({
      where: { id: rule.listaId },
      select: { id: true, situacao: true },
    });
    if (!list) {
      throw configError(
        "Lista configurada na triagem pós-cadastro não existe.",
        "TRIAGE_INVALID_LIST",
      );
    }
    if (list.situacao !== "ativa") {
      throw configError(
        "Lista configurada na triagem pós-cadastro está arquivada.",
        "TRIAGE_INVALID_LIST",
      );
    }
  }

  const taskText = rule.tarefaTexto?.trim() || null;
  let taskDeadlineDays: number | null = null;
  if (taskText) {
    const days = rule.tarefaPrazoDias;
    if (
      days === null ||
      !Number.isInteger(days) ||
      days < 0 ||
      days > 365
    ) {
      throw configError(
        "Prazo da tarefa configurada na triagem pós-cadastro é inválido.",
        "TRIAGE_INVALID_TASK",
      );
    }
    taskDeadlineDays = days;
  } else if (rule.tarefaPrazoDias !== null) {
    throw configError(
      "Configuração da tarefa da triagem pós-cadastro está incompleta.",
      "TRIAGE_INVALID_TASK",
    );
  }

  // A execução é reivindicada antes das ações: a restrição única por contato
  // impede que duas tentativas concorrentes apliquem efeitos duplicados.
  const executionRows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO execucoes_pos_cadastro
      (contato_id, regra_id, versao_regra, situacao, correlacao_id)
    VALUES (
      ${contact.id}::uuid,
      ${rule.id}::uuid,
      ${rule.versao},
      'concluida',
      ${input.correlationId}::uuid
    )
    ON CONFLICT (contato_id) DO NOTHING
    RETURNING id
  `;
  if (executionRows.length === 0) {
    const concurrent = await tx.postCadastroExecucao.findUniqueOrThrow({
      where: { contatoId: contact.id },
    });
    return {
      situacao: concurrent.situacao as PostRegistrationTriageSituation,
      regraId: concurrent.regraId,
      versaoRegra: concurrent.versaoRegra,
      etapaFinal: contact.etapaCaptacao.codigo,
      responsavelId: contact.responsavelId,
      listaId: null,
      tarefaId: null,
      jaExecutada: true,
    };
  }
  const executionId = executionRows[0].id;

  const stageChanged = finalStageId !== contact.etapaCaptacaoId;
  const ownerChanged = finalOwnerId !== contact.responsavelId;
  if (stageChanged || ownerChanged) {
    await tx.contato.update({
      where: { id: contact.id },
      data: {
        ...(stageChanged ? { etapaCaptacaoId: finalStageId } : {}),
        ...(ownerChanged ? { responsavelId: finalOwnerId } : {}),
        versao: { increment: 1 },
      },
    });
  }
  if (stageChanged) {
    await tx.contatoEtapa.create({
      data: {
        contatoId: contact.id,
        etapaAnteriorId: contact.etapaCaptacaoId,
        etapaId: finalStageId,
        usuarioId: input.actor.id,
        anotacoes: `Triagem pós-cadastro automática (regra ${rule.nome}).`,
      },
    });
  }

  let appliedListId: string | null = null;
  if (rule.listaId) {
    await ensureActiveContactListLink(
      tx,
      rule.listaId,
      contact.id,
      input.actor.id,
    );
    appliedListId = rule.listaId;
  }

  let taskId: string | null = null;
  if (taskText && taskDeadlineDays !== null) {
    const originKey = buildPostRegistrationTaskOriginKey(
      contact.id,
      rule.id,
      rule.versao,
    );
    const deadline = new Date(
      contact.dataCadastro.getTime() + taskDeadlineDays * 24 * 60 * 60 * 1000,
    );
    const title =
      taskText.length > 180 ? `${taskText.slice(0, 177)}...` : taskText;
    const insertedTask = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO tarefas_operacionais
        (chave_origem, tipo, titulo, descricao, responsavel_id, contato_id, prazo_em, status)
      VALUES (
        ${originKey},
        'pos_cadastro',
        ${title},
        ${taskText},
        ${finalOwnerId}::uuid,
        ${contact.id}::uuid,
        ${deadline},
        'pendente'
      )
      ON CONFLICT (chave_origem) DO NOTHING
      RETURNING id
    `;
    if (insertedTask.length > 0) {
      taskId = insertedTask[0].id;
    } else {
      const existingTask = await tx.tarefaOperacional.findUniqueOrThrow({
        where: { chaveOrigem: originKey },
        select: { id: true },
      });
      taskId = existingTask.id;
    }
  }

  const completedAt = new Date();
  await tx.postCadastroExecucao.update({
    where: { id: executionId },
    data: { concluidoEm: completedAt },
  });

  await recordAuditEvent(
    {
      actorType: "sistema",
      actorId: null,
      contactId: contact.id,
      action: "captacao.pos_cadastro_concluido",
      entityType: "Contato",
      entityId: contact.id,
      correlationId: input.correlationId,
      after: {
        situacao: "concluida",
        regraId: rule.id,
        versaoRegra: rule.versao,
        etapaFinal: finalStageCode,
        responsavelId: finalOwnerId,
        listaId: appliedListId,
        tarefaId: taskId,
      },
    },
    tx,
  );

  await tx.eventoDominio.create({
    data: {
      tipo: POST_REGISTRATION_COMPLETED_EVENT,
      versaoEsquema: 1,
      agregadoTipo: "Contato",
      agregadoId: contact.id,
      contatoId: contact.id,
      atorTipo: "sistema",
      atorId: null,
      payload: {
        contatoId: contact.id,
        situacao: "concluida",
        regraId: rule.id,
        versaoRegra: rule.versao,
        etapaFinal: finalStageCode,
        responsavelId: finalOwnerId,
        listaId: appliedListId,
        tarefaId: taskId,
      },
      chaveDeduplicacao: `${POST_REGISTRATION_COMPLETED_EVENT}:${contact.id}`,
      correlacaoId: input.correlationId,
    },
  });

  return {
    situacao: "concluida",
    regraId: rule.id,
    versaoRegra: rule.versao,
    etapaFinal: finalStageCode,
    responsavelId: finalOwnerId,
    listaId: appliedListId,
    tarefaId: taskId,
    jaExecutada: false,
  };
}
