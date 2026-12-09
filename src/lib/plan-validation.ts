import D from "./domain.cjs";

export type PlanModalidade = "Pontual" | "Recorrente";

export interface PlanAdhesionInput {
  readonly modalidade?: unknown;
  readonly mode?: unknown;
  readonly valor?: unknown;
  readonly amount?: unknown;
  readonly diaVencimento?: unknown;
  readonly due?: unknown;
}

export interface ValidatedPlanAdhesion {
  readonly modalidade: PlanModalidade;
  readonly valor: number;
  readonly diaVencimento: number | null;
}

export type PlanValidationField =
  | "modalidade"
  | "valor"
  | "diaVencimento";

export type PlanValidationResult =
  | { ok: true; value: ValidatedPlanAdhesion }
  | {
      ok: false;
      field: PlanValidationField;
      code: string;
      message: string;
    };

/**
 * Validação pura da adesão. A modalidade e o vencimento seguem as regras de
 * PB-019/PB-020: somente Pontual ou Recorrente, valor > 0 e vencimento
 * inteiro de 1 a 28 exclusivamente para planos recorrentes.
 */
export function validatePlanAdhesion(
  input: PlanAdhesionInput,
): PlanValidationResult {
  return D.validatePlanAdhesion(input) as PlanValidationResult;
}
