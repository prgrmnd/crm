import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import {
  getContact360FromDatabase,
  isValidUuid,
} from "@/lib/contact-service.ts";
import {
  validatePlanAdhesion,
  type PlanAdhesionInput,
  type PlanValidationField,
} from "@/lib/plan-validation.ts";
import type { DonationPlan } from "@/types/crm.ts";

export class PlanServiceError extends Error {
  status: number;
  code?: string;
  field?: PlanValidationField;
  afterWrite?: boolean;

  constructor(
    status: number,
    message: string,
    code?: string,
    field?: PlanValidationField,
    afterWrite = false,
  ) {
    super(message);
    this.name = "PlanServiceError";
    this.status = status;
    this.code = code;
    this.field = field;
    this.afterWrite = afterWrite;
  }
}

export interface ConvertContactToDonorResult {
  plan: DonationPlan;
  contact: Awaited<ReturnType<typeof getContact360FromDatabase>>;
  correlationId: string;
}

export const __testHooks: {
  afterPlanCreated?: () => void | Promise<void>;
} = {};

function toDonationPlan(row: any): DonationPlan {
  const amount =
    row.valorPactuado && typeof row.valorPactuado.toNumber === "function"
      ? row.valorPactuado.toNumber()
      : Number(row.valorPactuado);
  const date =
    row.dataAdesao instanceof Date
      ? row.dataAdesao.toISOString()
      : String(row.dataAdesao);
  return {
    mode: row.modalidade === "Pontual" ? "Pontual" : "Recorrente",
    amount,
    due: row.diaVencimento ?? null,
    since: date.slice(0, 10),
    adheredAt: date,
    status: "Ativo",
  };
}

/**
 * Formaliza a adesão de um contato sem tocar em tabelas financeiras/contábeis:
 * grava somente o plano, a etapa do funil, auditoria e o evento administrativo
 * no outbox. A chamada é idempotente por chave de requisição (na API) e
 * protegida contra concorrência por lock transacional no contato.
 */
export async function convertContactToDonor(
  client: any,
  actor: AuthenticatedUser,
  id: string,
  input: PlanAdhesionInput,
  correlationId: string,
): Promise<ConvertContactToDonorResult> {
  const validation = validatePlanAdhesion(input);
  if (!validation.ok) {
    throw new PlanServiceError(
      422,
      validation.message,
      validation.code,
      validation.field,
    );
  }
  if (!isValidUuid(id)) {
    throw new PlanServiceError(404, "Contato não encontrado.", "CONTACT_NOT_FOUND");
  }

  const { modalidade, valor, diaVencimento } = validation.value;

  const execute = async (tx: any): Promise<ConvertContactToDonorResult> => {
    const activeUser = await tx.usuario.findFirst({
      where: { id: actor.id, ativo: true },
      select: { id: true },
    });
    if (!activeUser) {
      throw new PlanServiceError(
        401,
        "Sua sessão expirou. Entre novamente.",
        "UNAUTHENTICATED",
      );
    }

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}::text, 0))`;

    const lockedRows = await tx.$queryRaw`
      SELECT id FROM contatos
      WHERE id = ${id}::uuid AND excluido_em IS NULL
      FOR UPDATE
    `;
    if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
      throw new PlanServiceError(
        404,
        "Contato não encontrado.",
        "CONTACT_NOT_FOUND",
      );
    }

    const contact = await tx.contato.findFirst({
      where: { id, excluidoEm: null },
      include: { etapaCaptacao: true },
    });
    if (!contact) {
      throw new PlanServiceError(
        404,
        "Contato não encontrado.",
        "CONTACT_NOT_FOUND",
      );
    }

    const activeLoss = await tx.episodioPerda.findFirst({
      where: { contatoId: id, encerradoEm: null },
      select: { id: true },
    });
    if (activeLoss) {
      throw new PlanServiceError(
        409,
        "Retome a cadência antes de converter em doador.",
        "OUTSIDE_CADENCE",
      );
    }

    const existingPlan = await tx.planoAdesao.findFirst({
      where: { contatoId: id },
    });
    if (existingPlan) {
      throw new PlanServiceError(
        409,
        "Este contato já possui um plano de adesão.",
        "PLAN_ALREADY_EXISTS",
      );
    }

    const convertedStage = await tx.etapaCaptacao.findUnique({
      where: { ordem: 4 },
    });
    if (!convertedStage) {
      throw new PlanServiceError(
        500,
        "Etapa de doador convertido não encontrada.",
        "STAGE_NOT_FOUND",
      );
    }

    let wrote = false;
    try {
      const now = new Date();
      const plano = await tx.planoAdesao.create({
        data: {
          contatoId: id,
          modalidade,
          valorPactuado: valor,
          diaVencimento,
          dataAdesao: now,
        },
      });
      wrote = true;
      await __testHooks.afterPlanCreated?.();

      const update = await tx.contato.updateMany({
        where: { id, excluidoEm: null, versao: contact.versao },
        data: {
          etapaCaptacaoId: convertedStage.id,
          versao: { increment: 1 },
        },
      });
      if (update.count !== 1) {
        throw new PlanServiceError(
          409,
          "Este contato foi alterado por outro operador. Recarregue a ficha e tente novamente.",
          "VERSION_CONFLICT",
          undefined,
          true,
        );
      }
      const contactVersion = contact.versao + 1;

      if (contact.etapaCaptacaoId !== convertedStage.id) {
        await tx.contatoEtapa.create({
          data: {
            contatoId: id,
            etapaAnteriorId: contact.etapaCaptacaoId,
            etapaId: convertedStage.id,
            usuarioId: actor.id,
            anotacoes: `Adesão ${modalidade} formalizada sem lançamento financeiro antecipado.`,
            dataMovimentacao: now,
          },
        });
      }

      const planSnapshot = toDonationPlan(plano);
      await recordAuditEvent(
        {
          actorType: "usuario",
          actorId: actor.id,
          contactId: id,
          action: "Conversão em doador",
          entityType: "PlanoAdesao",
          entityId: plano.id,
          reason: "Adesão formalizada sem lançamento financeiro antecipado",
          correlationId,
          before: {
            etapa: contact.etapaCaptacao?.ordem
              ? contact.etapaCaptacao.ordem - 1
              : 0,
            versao: contact.versao,
            plano: null,
          },
          after: {
            etapa: 3,
            versao: contactVersion,
            plano: planSnapshot,
          },
        },
        tx,
      );

      await tx.eventoDominio.create({
        data: {
          tipo: "adesao.plano_formalizado",
          agregadoTipo: "PlanoAdesao",
          agregadoId: plano.id,
          contatoId: id,
          atorTipo: "usuario",
          atorId: actor.id,
          payload: {
            planoId: plano.id,
            contatoId: id,
            modalidade,
            valor: valor.toFixed(2),
            diaVencimento,
            semLancamentoFinanceiro: true,
          },
          chaveDeduplicacao: `adesao.plano_formalizado:${plano.id}`,
          correlacaoId: correlationId,
        },
      });

      const contactAfter = await getContact360FromDatabase(tx, id);
      if (!contactAfter) {
        throw new PlanServiceError(
          500,
          "Não foi possível carregar o contato atualizado.",
          "CONTACT_READ_FAILED",
          undefined,
          true,
        );
      }

      return { plan: planSnapshot, contact: contactAfter, correlationId };
    } catch (error) {
      if (error instanceof PlanServiceError && wrote && !error.afterWrite) {
        error.afterWrite = true;
      }
      throw error;
    }
  };

  if (typeof client?.$transaction === "function") {
    return client.$transaction(execute);
  }
  return execute(client);
}
