export const LIMITE_TENTATIVAS = 5;
export const LIMITE_TENTATIVAS_REDEFINICAO = 20;
export const JANELA_RATE_LIMIT_MS = 15 * 60 * 1000;
const MAX_CHAVES = 10000;

type Contador = { total: number; expiraEm: number };

const contadores = new Map<string, Contador>();

function limparExpirados(agora: number) {
  for (const [chave, contador] of contadores) {
    if (contador.expiraEm <= agora) contadores.delete(chave);
  }
}

export function permitirTentativaPorChave(
  chave: string,
  limite = LIMITE_TENTATIVAS,
  janelaMs = JANELA_RATE_LIMIT_MS,
  agora = Date.now(),
): { permitido: boolean; retryAfterSeconds: number } {
  if (contadores.size > MAX_CHAVES) limparExpirados(agora);

  const atual = contadores.get(chave);
  if (!atual || atual.expiraEm <= agora) {
    contadores.set(chave, { total: 1, expiraEm: agora + janelaMs });
    return { permitido: true, retryAfterSeconds: 0 };
  }

  atual.total += 1;
  if (atual.total <= limite) {
    return { permitido: true, retryAfterSeconds: 0 };
  }

  return {
    permitido: false,
    retryAfterSeconds: Math.max(1, Math.ceil((atual.expiraEm - agora) / 1000)),
  };
}

export function verificarTentativaRecuperacao(
  ip: string,
  email: string,
  agora = Date.now(),
): { permitido: boolean; retryAfterSeconds: number } {
  const porIp = permitirTentativaPorChave(
    `ip:${ip}`,
    LIMITE_TENTATIVAS,
    JANELA_RATE_LIMIT_MS,
    agora,
  );
  const porEmail = permitirTentativaPorChave(
    `email:${email}`,
    LIMITE_TENTATIVAS,
    JANELA_RATE_LIMIT_MS,
    agora,
  );
  const permitido = porIp.permitido && porEmail.permitido;
  return {
    permitido,
    retryAfterSeconds: permitido
      ? 0
      : Math.max(porIp.retryAfterSeconds, porEmail.retryAfterSeconds, 1),
  };
}

export function permitirTentativa(ip: string, email: string, agora = Date.now()): boolean {
  return verificarTentativaRecuperacao(ip, email, agora).permitido;
}

export function limparRateLimit() {
  contadores.clear();
}
