import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { getPrismaClient } from "@/lib/prisma.ts";
import {
  JANELA_RATE_LIMIT_MS,
  LIMITE_TENTATIVAS,
  verificarTentativaRecuperacao,
} from "@/lib/rate-limit.ts";
import { recordAuditEvent } from "@/lib/audit-service.ts";
import { dispatchPasswordRecoveryEmail } from "@/lib/email-provider.ts";
import { getTrustedClientIp } from "@/lib/request-security.ts";

const MENSAGEM_NEUTRA = "Se o e-mail estiver cadastrado, você receberá as instruções.";
const EMAIL_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TTL_TOKEN_MS = 15 * 60 * 1000;

function obterIp(request: NextRequest): string {
  return getTrustedClientIp(request.headers) ?? "127.0.0.1";
}

export async function POST(request: NextRequest) {
  // 1. Valida o payload ANTES de gastar cota do rate limit
  let corpo: unknown;
  try {
    corpo = await request.json();
  } catch {
    return NextResponse.json({ error: "Requisição inválida" }, { status: 400 });
  }

  const emailBruto = (corpo as { email?: unknown } | null)?.email;
  if (typeof emailBruto !== "string") {
    return NextResponse.json({ error: "E-mail obrigatório" }, { status: 400 });
  }

  const email = emailBruto.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_VALIDO.test(email)) {
    return NextResponse.json({ error: "E-mail inválido" }, { status: 400 });
  }

  // 2. Rate limit por IP confiável e por e-mail normalizado
  const rateCheck = verificarTentativaRecuperacao(obterIp(request), email);
  if (!rateCheck.permitido) {
    return NextResponse.json(
      { error: "Muitas tentativas. Aguarde." },
      {
        status: 429,
        headers: {
          "retry-after": String(rateCheck.retryAfterSeconds),
        },
      },
    );
  }

  try {
    const prisma = getPrismaClient();

    // Trabalho criptográfico uniforme independentemente da existência da conta
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    // 3. Apenas usuários ativos recebem token
    const usuario = await prisma.usuario.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        ativo: true,
      },
    });

    if (usuario) {
      const agora = new Date();
      const inicioJanela = new Date(agora.getTime() - JANELA_RATE_LIMIT_MS);
      const expiracao = new Date(agora.getTime() + TTL_TOKEN_MS);

      // 4. Proteção persistente no PostgreSQL contra abuso entre instâncias serverless:
      // se o usuário já atingiu o limite de emissões na janela, suprime nova emissão
      // preservando a mesma resposta neutra anti-enumeração.
      const recentes = await prisma.tokenRecuperacao.count({
        where: {
          usuarioId: usuario.id,
          criadoEm: { gte: inicioJanela },
        },
      });

      if (recentes < LIMITE_TENTATIVAS) {
        const correlationId = crypto.randomUUID();
        await prisma.$transaction(async (tx) => {
          await tx.tokenRecuperacao.updateMany({
            where: {
              usuarioId: usuario.id,
              consumidoEm: null,
              invalidadoEm: null,
            },
            data: { invalidadoEm: agora },
          });
          await tx.tokenRecuperacao.create({
            data: {
              usuarioId: usuario.id,
              tokenHash,
              criadoEm: agora,
              expiraEm: expiracao,
            },
          });
          await recordAuditEvent(
            {
              actorType: "sistema",
              action: "Recuperação de senha solicitada",
              entityType: "Autenticação",
              entityId: usuario.id,
              correlationId,
              after: { resultado: "token_emitido" },
            },
            tx,
          );
        });

        // Envio real via adaptador configurável (INFRA-01) com trilha
        // sanitizada no Hub Central de Envios (PB-065). Falhas do provedor
        // não podem vazar HTTP 500 diferenciável nem expor token/link em logs.
        await dispatchPasswordRecoveryEmail({
          recipientEmail: email,
          recipientName: usuario.nome,
          token,
          ttlMinutes: Math.round(TTL_TOKEN_MS / 60_000),
          correlationId,
          requestUrl: request.url,
          db: prisma,
        });
      }
    }

    // 5. Resposta idêntica e neutra para qualquer e-mail (existente ou não)
    return NextResponse.json({ message: MENSAGEM_NEUTRA }, { status: 200 });
  } catch (error) {
    console.error("Erro na recuperação de senha:", error);
    return NextResponse.json({ error: "Erro interno no servidor" }, { status: 500 });
  }
}
