import type { CampanhaAgenda } from "@/generated/prisma/client.ts";
import { nextOccurrence } from "./recurrence-calendar.ts";

const SEARCH_MS = 366 * 86_400_000;
const MAX_DUE = 520;

function following(a: CampanhaAgenda, after: number) {
  if (a.tipoAgenda === "unico") return null;
  const horizonMs = Math.min(
    after + SEARCH_MS,
    a.fimVigencia?.getTime() ?? Infinity,
  );
  const result = nextOccurrence(
    {
      frequency: a.frequencia === "semanal" ? "weekly" : "monthly",
      ordinal:
        a.ordinalMensal === null
          ? undefined
          : a.ordinalMensal === "ultima"
            ? "last"
            : Number(a.ordinalMensal),
      weekday: a.diaSemana,
      localTime: a.horarioLocal,
      timeZone: a.fusoHorario,
    },
    after,
    { boundary: "exclusive", horizonMs },
  );
  if (!result.ok) throw new Error("Calendário: " + result.code);
  if (!result.value && horizonMs < (a.fimVigencia?.getTime() ?? Infinity))
    throw new Error("Calendário sem ocorrência no horizonte de busca");
  return result.value?.instantMs ?? null;
}

// O cursor foi calculado pela PB-030. Não repetir o cálculo por destinatário.
export function planRecovery(a: CampanhaAgenda, reference: Date) {
  const now = reference.getTime();
  const first = a.proximaExecucaoEm?.getTime();
  if (!Number.isFinite(now) || first == null || !Number.isFinite(first))
    throw new Error("Referência inválida");
  if (first > now) return null;
  if (
    first < (a.inicioVigencia?.getTime() ?? -Infinity) ||
    first > (a.fimVigencia?.getTime() ?? Infinity) ||
    (a.tipoAgenda === "unico" && a.agendadoPara?.getTime() !== first)
  )
    throw new Error("Cursor fora da programação");
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: a.fusoHorario,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const due = [];
  let cursor: number | null = first;
  while (cursor !== null && cursor <= now) {
    if (due.length >= MAX_DUE)
      throw new Error("Limite de recuperação excedido");
    due.push({
      agendadaPara: new Date(cursor),
      competenciaLocal: format.format(cursor),
    });
    cursor = following(a, cursor);
  }
  const latest = due.pop()!;
  return {
    ignored: due,
    latest,
    next: cursor === null ? null : new Date(cursor),
  };
}
