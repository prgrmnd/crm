import type { AuthenticatedUser } from "@/lib/auth-service.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { isValidUuid } from "@/lib/contact-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  validateSuspensionInput,
  type SuspensionInput,
  type SuspensionValidationField,
} from "@/lib/suspension-validation.ts";

export class SuspensionServiceError extends Error {
  status: number;
  code?: string;
  field?: SuspensionValidationField;
  afterWrite?: boolean;

  constructor(
    status: number,
    message: string,
    code?: string,
    field?: SuspensionValidationField,
    afterWrite = false,
  ) {
    super(message);
    this.name = "SuspensionServiceError";
    this.status = status;
    this.code = code;
    this.field = field;
    this.afterWrite = afterWrite;
  }
}

export const __testHooks: {
  afterSuspensionCreated?: () => void | Promise<void>;
} = {};

export interface CreateSuspensionResult {
  suspension: {
    id: string;
    planoAdesaoId: string;
    inicioEm: string;
    fimEm: string | null;
    criadoEm: string;
  };
  inativadas: number;
  correlationId: string;
}

function toIso(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function getClient(client: any) {
  return client ?? getPrismaClient();
}

export async function createPlanSuspension(
  client: any,
  actor: AuthenticatedUser,
  planId: string,
  input: SuspensionInput,
  correlationId: string,
): Promise<CreateSuspensionResult> {
  const validation = validateSuspensionInput(input);
  if (!validation.ok) {
    throw new SuspensionServiceError(
      422,
      validation.message,
      validation.code,
      validation.field,
    );
  }
  if (!isValidUuid(planId)) {
    throw new SuspensionServiceError(404, "Plano de adesão não encontrado.", "PLAN_NOT_FOUND");
  }

  const prisma = getClient(client);
  const { inicioEm, fimEm } = validation.value;

  const execute = async (tx: any): Promise<CreateSuspensionResult> => {
    const activeUser = await tx.usuario.findFirst({
      where: { id: actor.id, ativo: true },
      select: { id: true },
    });
    if (!activeUser) {
      throw new SuspensionServiceError(401, "Sua sessão expirou. Entre novamente.", "UNAUTHENTICATED");
    }

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${planId}::text, 0))`;

    const planRows = await tx.$queryRaw`
      SELECT p.id, p.contato_id AS "contatoId", p.modalidade, p.data_adesao AS "dataAdesao",
             c.excluido_em AS "contatoExcluidoEm"
      FROM planos_adesao p
      JOIN contatos c ON c.id = p.contato_id
      WHERE p.id = ${planId}::uuid
      FOR UPDATE OF p
    `;
    const plan = Array.isArray(planRows) ? planRows[0] : null;
    if (!plan || plan.contatoExcluidoEm) {
      throw new SuspensionServiceError(404, "Plano de adesão não encontrado.", "PLAN_NOT_FOUND");
    }
    if (plan.modalidade !== "Recorrente") {
      throw new SuspensionServiceError(
        422,
        "Somente planos recorrentes podem ser suspensos.",
        "SUSPENSION_ONLY_RECURRING",
        "planoAdesaoId",
      );
    }

    let wrote = false;
    try {
      const inserted = await tx.$queryRaw`
        INSERT INTO suspensoes_plano (plano_adesao_id, inicio_em, fim_em)
        VALUES (${planId}::uuid, ${inicioEm}::timestamptz, ${fimEm}::timestamptz)
        RETURNING id, plano_adesao_id AS "planoAdesaoId", inicio_em AS "inicioEm",
                  fim_em AS "fimEm", criado_em AS "criadoEm"
      `;
      const suspension = Array.isArray(inserted) ? inserted[0] : null;
      if (!suspension) {
        throw new SuspensionServiceError(500, "Não foi possível registrar a suspensão.", "SUSPENSION_CREATE_FAILED");
      }
      wrote = true;
      await __testHooks.afterSuspensionCreated?.();

      // Inativa apenas competências recorrentes AGENDADAS contidas no período [inicio, fim).
      // Competências anteriores à suspensão e qualquer competência paga/parcial/cancelada permanecem intactas.
      // As datas são convertidas explicitamente em UTC para não depender do TimeZone da sessão PostgreSQL.
      const inativadasRows = await tx.$queryRaw`
        UPDATE competencias_recorrentes
        SET situacao = 'inativada_suspensao',
            suspensao_plano_id = ${suspension.id}::uuid,
            inativada_em = CURRENT_TIMESTAMP,
            atualizado_em = CURRENT_TIMESTAMP
        WHERE plano_adesao_id = ${planId}::uuid
          AND situacao = 'agendada'
          AND vencimento_em >= ((${inicioEm}::timestamptz) AT TIME ZONE 'UTC')::date
          AND (${fimEm}::timestamptz IS NULL
            OR vencimento_em < ((${fimEm}::timestamptz) AT TIME ZONE 'UTC')::date)
        RETURNING id
      `;
      const inativadas = Array.isArray(inativadasRows) ? inativadasRows.length : 0;

      await recordAuditEvent(
        {
          actorType: "usuario",
          actorId: actor.id,
          contactId: plan.contatoId,
          action: "Suspensão de plano registrada",
          entityType: "SuspensaoPlano",
          entityId: suspension.id,
          reason: validation.value.motivo || "Suspensão temporal de plano recorrente",
          correlationId,
          before: {
            planoAdesaoId: planId,
            modalidade: plan.modalidade,
            suspensao: null,
          },
          after: {
            planoAdesaoId: planId,
            modalidade: plan.modalidade,
            suspensao: {
              id: suspension.id,
              inicioEm,
              fimEm,
            },
            competenciasInativadas: inativadas,
          },
        },
        tx,
      );

      await tx.eventoDominio.create({
        data: {
          tipo: "plano.suspensao_registrada",
          agregadoTipo: "SuspensaoPlano",
          agregadoId: suspension.id,
          contatoId: plan.contatoId,
          atorTipo: "usuario",
          atorId: actor.id,
          payload: {
            planoAdesaoId: planId,
            suspensaoId: suspension.id,
            inicioEm,
            fimEm,
            competenciasInativadas: inativadas,
          },
          chaveDeduplicacao: `plano.suspensao_registrada:${suspension.id}`,
          correlacaoId: correlationId,
        },
      });

      return {
        suspension: {
          id: suspension.id,
          planoAdesaoId: suspension.planoAdesaoId,
          inicioEm: toIso(suspension.inicioEm) as string,
          fimEm: toIso(suspension.fimEm),
          criadoEm: toIso(suspension.criadoEm) as string,
        },
        inativadas,
        correlationId,
      };
    } catch (error) {
      if (error instanceof SuspensionServiceError && wrote && !error.afterWrite) {
        error.afterWrite = true;
      }
      throw error;
    }
  };

  if (typeof prisma?.$transaction === "function") {
    return prisma.$transaction(execute);
  }
  return execute(prisma);
}

export async function listPlanSuspensions(client: any, actor: AuthenticatedUser, planId: string) {
  if (!isValidUuid(planId)) {
    throw new SuspensionServiceError(404, "Plano de adesão não encontrado.", "PLAN_NOT_FOUND");
  }
  const prisma = getClient(client);
  const activeUser = await prisma.usuario.findFirst({
    where: { id: actor.id, ativo: true },
    select: { id: true },
  });
  if (!activeUser) {
    throw new SuspensionServiceError(401, "Sua sessão expirou. Entre novamente.", "UNAUTHENTICATED");
  }
  const plan = await prisma.planoAdesao.findFirst({
    where: { id: planId, contato: { excluidoEm: null } },
    select: { id: true },
  });
  if (!plan) {
    throw new SuspensionServiceError(404, "Plano de adesão não encontrado.", "PLAN_NOT_FOUND");
  }
  const rows = await prisma.suspensaoPlano.findMany({
    where: { planoAdesaoId: planId },
    orderBy: [{ inicioEm: "desc" }, { criadoEm: "desc" }],
  });
  return rows.map((row: any) => ({
    id: row.id,
    planoAdesaoId: row.planoAdesaoId,
    inicioEm: toIso(row.inicioEm),
    fimEm: toIso(row.fimEm),
    criadoEm: toIso(row.criadoEm),
  }));
}
