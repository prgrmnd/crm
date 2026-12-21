import { createHash, randomUUID } from "node:crypto";
import type { Prisma, CampanhaAgenda } from "@/generated/prisma/client.ts";
import type { AuthenticatedUser } from "./auth-service.ts";
import { recordAuditEvent } from "./audit-service.ts";
import { isValidUuid } from "./contact-service.ts";
import { nextOccurrence, validateRecurrence } from "./recurrence-calendar.ts";
import D from "./domain.cjs";

type Tx = Prisma.TransactionClient;
type Input = Record<string, unknown>;
export class LifecycleError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}
function invalid(): never {
  throw new LifecycleError(
    "Confira o conteúdo, a lista e o calendário da campanha.",
    400,
  );
}
function instant(value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    !Number.isFinite(new Date(value).getTime())
  )
    invalid();
  return new Date(value);
}

function schedule(input: unknown, fusoHorario: string) {
  if (!input || typeof input !== "object") invalid();
  const s = input as Input;
  const inicioVigencia = s.startMs == null ? null : instant(s.startMs);
  const fimVigencia = s.endMs == null ? null : instant(s.endMs);
  if (inicioVigencia && fimVigencia && inicioVigencia > fimVigencia) invalid();
  const common = { inicioVigencia, fimVigencia, fusoHorario };
  if (s.frequency === "once")
    return { ...common, tipoAgenda: "unico", agendadoPara: instant(s.atMs) };
  const result = validateRecurrence({ ...s, timeZone: fusoHorario });
  if (!result.ok) invalid();
  const r = result.value;
  return {
    ...common,
    tipoAgenda: "recorrente",
    frequencia: r.frequency === "weekly" ? "semanal" : "mensal",
    diaSemana: r.weekday,
    horarioLocal: r.localTime,
    ordinalMensal:
      r.frequency === "monthly"
        ? r.ordinal === "last"
          ? "ultima"
          : String(r.ordinal)
        : null,
  };
}

// A primeira execução admite igualdade (firstMailingAt). O avanço é da PB-031.
function firstRun(a: CampanhaAgenda, now: Date) {
  const start = Math.max(
    now.getTime(),
    a.inicioVigencia?.getTime() ?? -Infinity,
  );
  const end = a.fimVigencia?.getTime() ?? Infinity;
  if (a.agendadoPara) {
    const at = a.agendadoPara.getTime();
    if (at >= start && at <= end) return a.agendadoPara;
  } else if (start <= end) {
    const result = nextOccurrence(
      {
        frequency: a.frequencia === "semanal" ? "weekly" : "monthly",
        weekday: a.diaSemana,
        localTime: a.horarioLocal,
        timeZone: a.fusoHorario,
        ordinal:
          a.ordinalMensal === null
            ? undefined
            : a.ordinalMensal === "ultima"
              ? "last"
              : Number(a.ordinalMensal),
      },
      start,
      {
        boundary: "inclusive",
        horizonMs: Math.min(end, start + 366 * 86400000),
      },
    );
    if (!result.ok)
      throw new LifecycleError("Calendário inválido: " + result.code, 422);
    if (result.value) return new Date(result.value.instantMs);
  }
  throw new LifecycleError("Sem execução disponível na vigência.", 422);
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const contentHash = (subject: string, body: string) =>
  digest(subject + "\0" + body);

async function audience(tx: Tx, listaId: string, now: Date) {
  const members = await tx.listaContatoVinculo.findMany({
    where: { listaId, removidoEm: null },
    select: {
      contato: {
        select: {
          id: true,
          nome: true,
          email: true,
          excluidoEm: true,
          preferenciasComunicacao: {
            where: {
              canal: "email",
              vigenteDesde: { lte: now },
              OR: [{ vigenteAte: null }, { vigenteAte: { gt: now } }],
            },
            select: { situacao: true },
          },
        },
      },
    },
  });
  const eligible: {
    contatoId: string;
    nomeSnapshot: string;
    emailSnapshot: string;
  }[] = [];
  const bloqueadosPorMotivo: Record<string, number> = {};
  const lines = members.map(({ contato: c }) => {
    const email = c.email?.trim().toLowerCase() ?? "";
    const pref = c.preferenciasComunicacao[0]?.situacao;
    let reason = "";
    if (c.excluidoEm) reason = "contato_indisponivel";
    else if (pref === "descadastrado") reason = "opt_out";
    else if (!email) reason = "email_ausente";
    else if (email.length > 254 || !D.emailValid(email))
      reason = "email_invalido";
    else if (pref !== "permitido") reason = "preferencia_ausente";
    if (reason)
      bloqueadosPorMotivo[reason] = (bloqueadosPorMotivo[reason] ?? 0) + 1;
    else
      eligible.push({
        contatoId: c.id,
        nomeSnapshot: c.nome,
        emailSnapshot: email,
      });
    return [
      c.id,
      c.nome,
      email,
      reason ? "bloqueado:" + reason : "elegivel",
    ].join("\0");
  });
  if (!eligible.length)
    throw new LifecycleError("Não há destinatários elegíveis.", 422);
  return {
    eligible,
    summary: {
      hashDestinatarios: digest(lines.sort().join("\n")),
      totalAnalisado: members.length,
      totalElegiveis: eligible.length,
      totalBloqueados: members.length - eligible.length,
      bloqueadosPorMotivo,
    },
  };
}

async function current(tx: Tx, actor: AuthenticatedUser, input: Input) {
  const { campaignId, versionId } = input;
  if (
    !isValidUuid(campaignId) ||
    campaignId !== campaignId.trim() ||
    !isValidUuid(versionId)
  )
    invalid();
  // Serializa todas as transições antes de reler a versão esperada.
  await tx.$queryRaw`SELECT id FROM campanhas WHERE id=${campaignId}::uuid FOR UPDATE`;
  const c = await tx.campanha.findUnique({
    where: { id: campaignId },
    include: {
      versoes: {
        orderBy: { numeroVersao: "desc" },
        take: 1,
        include: { agendas: true },
      },
    },
  });
  if (!c) throw new LifecycleError("Campanha não encontrada.", 404);
  if (c.criadaPorId !== actor.id && actor.profile !== "administrador")
    throw new LifecycleError("Acesso negado.", 403);
  const v = c.versoes[0],
    a = v?.agendas[0];
  if (
    !v ||
    v.id !== versionId ||
    v.agendas.length !== 1 ||
    !v.listaOrigemId ||
    !["rascunho", "em_revisao", "ativa", "pausada"].includes(c.status) ||
    v.status !== (c.status === "pausada" ? "ativa" : c.status) ||
    a.status !== (v.status === "ativa" ? c.status : "inativa")
  )
    throw new LifecycleError("Versão desatualizada. Recarregue a campanha.");
  return { c, v, a, listaId: v.listaOrigemId };
}

async function save(tx: Tx, actor: AuthenticatedUser, input: Input) {
  const { listId, subject, body } = input;
  if (
    !isValidUuid(listId) ||
    listId !== listId.trim() ||
    typeof subject !== "string" ||
    typeof body !== "string" ||
    !subject.trim() ||
    !body.trim() ||
    subject.length > 180 ||
    body.length > 10000 ||
    /\0/.test(subject + body)
  )
    invalid();
  const previous =
    input.campaignId === undefined && input.versionId === undefined
      ? null
      : await current(tx, actor, input);
  if (
    !(await tx.listaContato.findFirst({
      where: { id: listId, situacao: "ativa" },
    }))
  )
    invalid();
  const institution = await tx.instituicao.findFirst({
    orderBy: { criadoEm: "asc" },
  });
  const calendar = schedule(
    input.schedule,
    institution?.fusoHorario ?? "America/Sao_Paulo",
  );
  const data = {
    assunto: subject.trim(),
    corpo: body.trim(),
    listaId: listId,
    status: "rascunho",
    tipo: calendar.tipoAgenda === "unico" ? "unica" : "recorrente",
  };
  const criadaPorId = actor.id;
  if (previous) {
    const { a, v } = previous;
    const pending = { agendaId: a.id, status: "agendada" };
    await tx.campanhaAgenda.update({
      where: { id: a.id },
      data: {
        status: "cancelada",
        canceladaEm: new Date(),
        atualizadoEm: new Date(),
        motivoCancelamento: "Nova revisão",
        proximaExecucaoEm: null,
        pausadaEm: null,
      },
    });
    await tx.campanhaOcorrencia.updateMany({
      where: pending,
      data: { status: "cancelada" },
    });
    if (
      await tx.campanhaOcorrencia.count({
        where: { agendaId: a.id, status: "processando" },
      })
    )
      throw new LifecycleError("Há uma execução em andamento.");
    await tx.campanhaVersao.update({
      where: { id: v.id },
      data: { status: v.status === "ativa" ? "substituida" : "cancelada" },
    });
  }
  // A confirmação inicial torna o cabeçalho imutável, exceto estado e data.
  const campaign = previous
    ? await tx.campanha.update({
        where: { id: previous.c.id },
        data: {
          ...(previous.c.confirmadaEm ? { status: data.status } : data),
          atualizadoEm: new Date(),
        },
      })
    : await tx.campanha.create({ data: { ...data, criadaPorId } });
  const campanhaId = campaign.id;
  const version = await tx.campanhaVersao.create({
    data: {
      campanhaId,
      criadaPorId,
      listaOrigemId: listId,
      numeroVersao: (previous?.v.numeroVersao ?? 0) + 1,
      assunto: data.assunto,
      corpo: data.corpo,
      hashConteudo: contentHash(data.assunto, data.corpo),
    },
  });
  const agenda = await tx.campanhaAgenda.create({
    data: { ...calendar, campanhaId, versaoId: version.id, criadaPorId },
  });
  return {
    campaignId: campanhaId,
    versionId: version.id,
    status: version.status,
    agenda,
  };
}

async function transition(tx: Tx, actor: AuthenticatedUser, input: Input) {
  const { c, v, a, listaId } = await current(tx, actor, input);
  const review = input.action === "review";
  if (
    v.status !== (review ? "rascunho" : "em_revisao") ||
    v.hashConteudo !== contentHash(v.assunto, v.corpo)
  )
    throw new LifecycleError(
      "Confira a etapa de revisão e a versão da campanha.",
    );
  if (
    !(await tx.listaContato.findFirst({
      where: { id: listaId, situacao: "ativa" },
    }))
  )
    throw new LifecycleError("Lista indisponível.");
  const now = new Date();
  const { eligible, summary } = await audience(tx, listaId, now);
  const ids = { campaignId: c.id, versionId: v.id };
  // A prévia usa o UUID da versão. Uma edição sempre gera outro UUID.
  if (review) {
    const status = "em_revisao";
    const preview = await tx.campanhaPrevia.create({
      data: {
        id: v.id,
        listaId,
        criadaPorId: actor.id,
        hashConteudo: v.hashConteudo,
        ...summary,
        expiraEm: new Date(now.getTime() + 30 * 60000),
      },
    });
    await tx.campanhaVersao.update({ where: { id: v.id }, data: { status } });
    await tx.campanha.update({
      where: { id: c.id },
      data: { status, atualizadoEm: now },
    });
    return {
      ...ids,
      status,
      agenda: a,
      subject: v.assunto,
      body: v.corpo,
      listId: listaId,
      expiresAt: preview.expiraEm,
      eligibleCount: summary.totalElegiveis,
      blocked: summary.bloqueadosPorMotivo,
    };
  }

  const proximaExecucaoEm = firstRun(a, now);
  const consumed = await tx.campanhaPrevia.updateMany({
    where: {
      id: v.id,
      listaId,
      criadaPorId: actor.id,
      consumidaEm: null,
      expiraEm: { gt: now },
      hashConteudo: v.hashConteudo,
      hashDestinatarios: summary.hashDestinatarios,
    },
    data: { consumidaEm: now },
  });
  if (consumed.count !== 1)
    throw new LifecycleError(
      "Prévia expirada, alterada ou de outro usuário. Salve e revise novamente.",
    );
  // A PB-063 impede novos destinatários após congelar e exige congelamento antes de ativar a agenda.
  await tx.campanhaDestinatario.createMany({
    data: eligible.map((row) => ({ ...row, campanhaId: c.id, versaoId: v.id })),
  });
  const status = "ativa";
  await tx.campanhaVersao.update({
    where: { id: v.id },
    data: {
      status,
      congeladaEm: now,
      congeladaPorId: actor.id,
      hashDestinatarios: summary.hashDestinatarios,
      totalDestinatarios: eligible.length,
    },
  });
  const { hashDestinatarios, ...totals } = summary;
  await tx.campanha.update({
    where: { id: c.id },
    data: {
      status,
      atualizadoEm: now,
      ...(!c.confirmadaEm
        ? {
            ...totals,
            previaId: v.id,
            confirmadaEm: now,
            snapshotHash: digest(v.hashConteudo + ":" + hashDestinatarios),
          }
        : {}),
    },
  });
  const agenda = await tx.campanhaAgenda.update({
    where: { id: a.id },
    data: { status, proximaExecucaoEm, atualizadoEm: now },
  });
  return { ...ids, status, agenda };
}

/** Executar dentro da transação do withIdempotency. Falhas devem escapar para rollback. */
export async function changeCampaign(
  tx: Tx,
  actor: AuthenticatedUser,
  input: Input,
  correlationId: string = randomUUID(),
) {
  if (
    !input ||
    typeof input.action !== "string" ||
    !["save", "review", "activate"].includes(input.action)
  )
    invalid();
  const result =
    input.action === "save"
      ? await save(tx, actor, input)
      : await transition(tx, actor, input);
  await recordAuditEvent(
    {
      actorType: "usuario",
      actorId: actor.id,
      action: "Campanha: " + result.status,
      entityType: "campanha",
      entityId: result.campaignId,
      correlationId,
      after: {
        versionId: result.versionId,
        agendaId: result.agenda.id,
        status: result.status,
      },
    },
    tx,
  );
  return result;
}
