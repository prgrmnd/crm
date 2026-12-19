import type { Prisma, PrismaClient, Envio } from "@/generated/prisma/client.ts";
import { planRecovery } from "./campaign-recovery.ts";

type Tx = Prisma.TransactionClient;
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;
const DELIVERY_TRANSACTION_MS = 15_000;
const TRANSPORT_TIMEOUT_MS = 8_000;
const RECORD_MARGIN_MS = 3_000;
const IN_FLIGHT = "PB031_AGUARDANDO_CONFIRMACAO";

// A chamada deve submeter imediatamente. Só a recusa comprovada admite retry.
export interface CampaignTransport {
  send(message: {
    to: string;
    subject: string;
    text: string;
    idempotencyKey: string;
    correlationId: string;
    signal?: AbortSignal;
  }): Promise<
    | {
        driver: string;
        providerMessageId: string;
        acceptedAt: string;
        simulated?: boolean;
      }
    | { rejected: true; transient: boolean }
  >;
}

async function sendWithTimeout(
  transport: CampaignTransport,
  message: Parameters<CampaignTransport["send"]>[0],
  timeoutMs: number,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // O prazo vence mesmo se o adaptador ignorar o sinal ou reportar recusa ao abortar.
      reject(new Error("Tempo de submissão excedido"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      transport.send({ ...message, signal: controller.signal }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function reserve(tx: Tx, reference: Date, agendaId?: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM campanhas c
    JOIN campanha_agendas a ON a.campanha_id=c.id
    JOIN campanha_versoes v ON v.id=a.versao_id AND v.campanha_id=c.id
    JOIN campanhas_previas p ON p.id=v.id AND p.consumida_em IS NOT NULL
      AND p.hash_conteudo=v.hash_conteudo AND p.hash_destinatarios=v.hash_destinatarios
      AND p.lista_id=v.lista_origem_id AND p.criada_por=v.congelada_por
    WHERE c.status='ativa' AND c.confirmada_em IS NOT NULL AND a.status='ativa'
      AND v.status='ativa' AND v.congelada_em IS NOT NULL
      AND a.proxima_execucao_em <= ${reference}
      AND (${agendaId ?? null}::uuid IS NULL OR a.id=${agendaId ?? null}::uuid)
      AND NOT EXISTS (SELECT 1 FROM campanha_ocorrencias o WHERE o.agenda_id=a.id
        AND o.status='processando' AND (o.lease_ate IS NULL OR o.lease_ate > clock_timestamp()))
    ORDER BY a.proxima_execucao_em,a.id LIMIT 1 FOR UPDATE OF c,a,v SKIP LOCKED`;
  if (!row) return null;
  const a = await tx.campanhaAgenda.findUniqueOrThrow({
    where: { id: row.id },
    include: { versao: true },
  });
  const plan = planRecovery(a, reference);
  if (!plan) return null;
  const { campanhaId, versaoId } = a;
  const base = { campanhaId, versaoId, agendaId: a.id };
  const open = await tx.campanhaOcorrencia.findMany({
    where: {
      agendaId: a.id,
      status: { in: ["agendada", "processando"] },
      agendadaPara: { lte: reference },
    },
  });
  // Nova leitura após o SKIP LOCKED evita retomar uma reserva confirmada
  // entre a criação do snapshot do SELECT e a aquisição dos locks.
  const [clock] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS now`;
  if (
    open.some(
      (o) =>
        o.status === "processando" && (!o.leaseAte || o.leaseAte > clock.now),
    )
  )
    return null;
  const existing = new Map(open.map((o) => [o.agendadaPara.getTime(), o]));
  const ignored = plan.ignored.map((slot) => ({
    ...base,
    ...slot,
    status: "ignorada_atraso",
    ignoradaMotivo: "Recuperada apenas a competência vencida mais recente",
  }));
  const missing = ignored.filter(
    (o) => !existing.has(o.agendadaPara.getTime()),
  );
  if (missing.length) await tx.campanhaOcorrencia.createMany({ data: missing });
  let interrupted = 0;
  for (const slot of ignored) {
    const old = existing.get(slot.agendadaPara.getTime());
    if (!old) continue;
    // Uma reserva interrompida pode ter submetido parte do público.
    if (old.status === "processando") {
      interrupted++;
      const pending = await tx.envio.findMany({
        where: { ocorrenciaId: old.id, estado: "pendente" },
      });
      for (const e of pending)
        await record(tx, e, {
          kind: "falha",
          reason:
            e.codigoErroProvedor === IN_FLIGHT
              ? "resultado_incerto"
              : "competencia_superada",
        });
      const failed = await tx.envio.count({
        where: { ocorrenciaId: old.id, estado: "falha" },
      });
      await tx.campanhaOcorrencia.update({
        where: { id: old.id },
        data: {
          status: failed ? "falhou" : "executada",
          executadaEm: new Date(),
          leaseAte: null,
        },
      });
    } else
      await tx.campanhaOcorrencia.update({
        where: { id: old.id },
        data: { status: slot.status, ignoradaMotivo: slot.ignoradaMotivo },
      });
  }
  const prior = existing.get(plan.latest.agendadaPara.getTime());
  const leaseAte = new Date(clock.now.getTime() + LEASE_MS);
  const occurrence = prior
    ? await tx.campanhaOcorrencia.update({
        where: { id: prior.id },
        data: { status: "processando", tentativas: { increment: 1 }, leaseAte },
      })
    : await tx.campanhaOcorrencia.create({
        data: {
          ...base,
          ...plan.latest,
          status: "processando",
          tentativas: 1,
          leaseAte,
        },
      });
  if (prior?.status !== "processando") {
    const recipients = await tx.campanhaDestinatario.findMany({
      where: { campanhaId, versaoId },
    });
    if (!recipients.length || recipients.length !== a.versao.totalDestinatarios)
      throw new Error("Público inconsistente");
    await tx.envio.createMany({
      data: recipients.map((d) => ({
        origemTipo: "campanha",
        campanhaId,
        versaoId,
        ocorrenciaId: occurrence.id,
        campanhaDestinatarioId: d.id,
        contatoId: d.contatoId,
        emailDestino: d.emailSnapshot,
        nomeDestino: d.nomeSnapshot,
        assunto: a.versao.assunto,
        hashConteudo: a.versao.hashConteudo,
        chaveIdempotencia: "campanha:" + occurrence.id + ":" + d.id,
      })),
    });
  }
  // O cursor não volta às competências já ignoradas se o processo cair.
  await tx.campanhaAgenda.update({
    where: { id: a.id },
    data: { proximaExecucaoEm: plan.latest.agendadaPara },
  });
  const pending = await tx.envio.findMany({
    where: { ocorrenciaId: occurrence.id, estado: "pendente" },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return {
    occurrence,
    pending,
    next: plan.next,
    ignored: ignored.length - interrupted,
  };
}

type Work = NonNullable<Awaited<ReturnType<typeof reserve>>>;

// Mesma ordem de exclusão da edição da PB-030. O contador impede um titular
// antigo de continuar depois que outra execução retomou o lease.
async function lock(tx: Tx, work: Work) {
  const o = work.occurrence;
  await tx.$queryRaw`SELECT id FROM campanhas WHERE id=${o.campanhaId}::uuid FOR UPDATE`;
  const [active] = await tx.$queryRaw<{ corpo: string }[]>`
    SELECT v.corpo FROM campanha_ocorrencias o
    JOIN campanha_agendas a ON a.id=o.agenda_id AND a.versao_id=o.versao_id
    JOIN campanhas c ON c.id=o.campanha_id
    JOIN campanha_versoes v ON v.id=o.versao_id
    WHERE o.id=${o.id}::uuid AND o.status='processando' AND o.tentativas=${o.tentativas}
      AND a.status='ativa' AND c.status='ativa' AND v.status='ativa' AND v.congelada_em IS NOT NULL
      AND a.proxima_execucao_em=o.agendada_para FOR UPDATE OF a,v,o`;
  if (!active) throw new Error("Reserva cancelada ou substituída");
  return active;
}

type Outcome =
  | { kind: "aceito"; provider: string; messageId: string; at: Date }
  | { kind: "bloqueado" | "falha" | "falha_transitoria"; reason: string };

async function record(tx: Tx, e: Envio, out: Outcome) {
  const now = new Date();
  const accepted = out.kind === "aceito";
  const code = accepted ? null : out.reason;
  const identity = accepted
    ? { provedor: out.provider, mensagemProvedorId: out.messageId }
    : {};
  await tx.envioTentativa.create({
    data: {
      envioId: e.id,
      numeroTentativa: e.totalTentativas + 1,
      resultado: out.kind,
      ...identity,
      codigoErro: code,
      detalhe: code,
    },
  });
  await tx.envio.update({
    where: { id: e.id },
    data: {
      ...identity,
      codigoErroProvedor: code,
      ...(accepted
        ? { estado: "aceito", aceitoEm: out.at }
        : out.kind === "bloqueado"
          ? { estado: "bloqueado", bloqueadoEm: now, motivoBloqueio: code }
          : out.kind === "falha"
            ? { estado: "falha", falhouEm: now, motivoFalha: code }
            : {}),
    },
  });
}

// Mesma ordem de locks do descadastro PB-058. Uma nova consulta após obter
// o lock enxerga inclusive o descadastro que estava em curso durante a espera.
async function blocked(tx: Tx, e: Envio) {
  const [contact] = await tx.$queryRaw<
    { email: string | null; excluido_em: Date | null }[]
  >`
    SELECT c.email,c.excluido_em FROM contatos c
    JOIN campanha_destinatarios d ON d.contato_id=c.id
    WHERE c.id=${e.contatoId}::uuid AND d.id=${e.campanhaDestinatarioId}::uuid
      AND d.versao_id=${e.versaoId}::uuid AND d.email_snapshot=${e.emailDestino}
    FOR SHARE OF c,d`;
  if (!contact || contact.excluido_em || contact.email !== e.emailDestino)
    return "contato_indisponivel";
  const d = await tx.campanhaDestinatario.findUniqueOrThrow({
    where: { id: e.campanhaDestinatarioId! },
  });
  if (d.status === "bloqueado_opt_out" || d.motivoBloqueio === "opt_out")
    return "opt_out";
  const [preference] = await tx.$queryRaw<{ situacao: string }[]>`
    SELECT situacao FROM preferencias_comunicacao
    WHERE contato_id=${e.contatoId}::uuid AND canal='email'
      AND vigente_desde<=clock_timestamp() AND (vigente_ate IS NULL OR vigente_ate>clock_timestamp())
    FOR SHARE`;
  if (preference?.situacao === "descadastrado") return "opt_out";
  return preference?.situacao === "permitido" ? null : "preferencia_ausente";
}

function retry(e: Envio, reason: string): Outcome {
  return {
    kind: e.totalTentativas + 1 < MAX_ATTEMPTS ? "falha_transitoria" : "falha",
    reason,
  };
}

async function deliver(
  db: PrismaClient,
  work: Work,
  id: string,
  transport: CampaignTransport,
) {
  // Confirmar o marcador ANTES de qualquer efeito externo. Após queda, uma
  // submissão sem confirmação exige reconciliação, nunca reenvio cego.
  const e = await db.$transaction(async (tx) => {
    await lock(tx, work);
    await tx.$executeRaw`UPDATE campanha_ocorrencias SET lease_ate=clock_timestamp()+${LEASE_MS} * interval '1 millisecond' WHERE id=${work.occurrence.id}::uuid`;
    const entry = await tx.envio.findUniqueOrThrow({ where: { id } });
    if (entry.estado !== "pendente") return null;
    if (entry.codigoErroProvedor === IN_FLIGHT) {
      await record(tx, entry, { kind: "falha", reason: "resultado_incerto" });
      return null;
    }
    return tx.envio.update({
      where: { id },
      data: { codigoErroProvedor: IN_FLIGHT },
    });
  });
  if (!e) return;
  let checking = false;
  try {
    await db.$transaction(
      async (tx) => {
        const sendDeadline =
          performance.now() + DELIVERY_TRANSACTION_MS - RECORD_MARGIN_MS;
        const version = await lock(tx, work);
        checking = true;
        const reason = await blocked(tx, e);
        checking = false;
        if (reason) return record(tx, e, { kind: "bloqueado", reason });
        const timeoutMs = Math.min(
          TRANSPORT_TIMEOUT_MS,
          sendDeadline - performance.now(),
        );
        if (timeoutMs <= 0)
          return record(tx, e, retry(e, "prazo_insuficiente_antes_do_envio"));
        let outcome: Outcome;
        try {
          const response = await sendWithTimeout(
            transport,
            {
              to: e.emailDestino,
              subject: e.assunto,
              text: version.corpo,
              idempotencyKey: e.chaveIdempotencia!,
              correlationId: e.id,
            },
            timeoutMs,
          );
          if ("rejected" in response && response.rejected) {
            outcome = response.transient
              ? retry(e, "recusa_transitoria")
              : { kind: "falha", reason: "recusa_definitiva" };
          } else if (
            "driver" in response &&
            !response.simulated &&
            response.driver.trim() &&
            response.providerMessageId.trim() &&
            Number.isFinite(Date.parse(response.acceptedAt))
          ) {
            outcome = {
              kind: "aceito",
              provider: response.driver,
              messageId: response.providerMessageId,
              at: new Date(response.acceptedAt),
            };
          } else outcome = { kind: "falha", reason: "aceite_nao_confirmado" };
        } catch {
          outcome = { kind: "falha", reason: "resultado_incerto" };
        }
        await record(tx, e, outcome);
      },
      { timeout: DELIVERY_TRANSACTION_MS },
    );
  } catch (error) {
    if (!checking) throw error;
    await db.$transaction(async (tx) => {
      await lock(tx, work);
      await record(tx, e, retry(e, "consulta_elegibilidade_falhou"));
    });
  }
}

/** Uma agenda por chamada do worker. Referência explícita para a seleção;
 * vigência da preferência e lease usam o relógio real do PostgreSQL. */
export async function executeDueCampaign(
  db: PrismaClient,
  transport: CampaignTransport,
  reference: Date,
  agendaId?: string,
) {
  if (!transport || typeof transport.send !== "function")
    throw new Error("Transporte obrigatório");
  if (!Number.isFinite(reference.getTime()))
    throw new Error("Referência inválida");
  const work = await db.$transaction((tx) => reserve(tx, reference, agendaId), {
    timeout: 15000,
  });
  if (!work) return null;
  for (const e of work.pending) await deliver(db, work, e.id, transport);
  return db.$transaction(async (tx) => {
    await lock(tx, work);
    const o = work.occurrence;
    const pending = await tx.envio.count({
      where: { ocorrenciaId: o.id, estado: "pendente" },
    });
    const failed = await tx.envio.count({
      where: { ocorrenciaId: o.id, estado: "falha" },
    });
    const status = pending ? "processando" : failed ? "falhou" : "executada";
    if (!pending) {
      await tx.campanhaOcorrencia.update({
        where: { id: o.id },
        data: { status, leaseAte: null, executadaEm: new Date() },
      });
      await tx.campanhaAgenda.update({
        where: { id: o.agendaId },
        data: {
          ultimaExecucaoEm: o.agendadaPara,
          proximaExecucaoEm: work.next,
          status: work.next ? "ativa" : "concluida",
        },
      });
    }
    return {
      agendaId: o.agendaId,
      occurrenceId: o.id,
      status,
      ignored: work.ignored,
      pending,
      failed,
    };
  });
}
