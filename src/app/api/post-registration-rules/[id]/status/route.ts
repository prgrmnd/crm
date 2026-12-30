import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  requireSession,
  readJsonObject,
  resolveCorrelationId,
  databaseNotConfigured,
} from "@/lib/list-route-helpers.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import {
  canManage,
  RuleError,
  setRuleStatus,
} from "@/lib/post-registration-rule-service.ts";

function withSecurityHeaders(
  response: Response,
  correlationId: string,
): NextResponse {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  if (!headers.has("x-correlation-id")) {
    headers.set("x-correlation-id", correlationId);
  }
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const correlationId = resolveCorrelationId(request);
  const headers = {
    "cache-control": "no-store",
    "x-correlation-id": correlationId,
  };
  const fail = (status: number, error: string) =>
    NextResponse.json({ error, correlationId }, { status, headers });

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return fail(401, "Sua sessão expirou. Entre novamente.");
  }

  if (!process.env.DATABASE_URL) {
    return withSecurityHeaders(databaseNotConfigured(), correlationId);
  }

  const user = await requireSession(request);
  if (user instanceof NextResponse) {
    return withSecurityHeaders(user, correlationId);
  }

  if (!canManage(user)) return fail(403, "Acesso negado.");
  const id = (await params).id.toLowerCase();
  if (!STRICT_UUID_REGEX.test(id)) return fail(400, "Identificador inválido.");
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return fail(415, "Envie application/json.");
  if (!request.headers.get("idempotency-key"))
    return fail(400, "Informe Idempotency-Key.");
  const body = await readJsonObject(request);
  if (body instanceof NextResponse) {
    return withSecurityHeaders(body, correlationId);
  }
  const { active, expectedVersion, replaceActive } = body;
  const replacement = replaceActive as
    { id: string; expectedVersion: number } | undefined;
  if (
    Object.keys(body).some(
      (k) => !["active", "expectedVersion", "replaceActive"].includes(k),
    ) ||
    (replaceActive !== undefined &&
      (!active ||
        !replacement ||
        typeof replacement !== "object" ||
        Array.isArray(replacement) ||
        Object.keys(replacement).some(
          (k) => !["id", "expectedVersion"].includes(k),
        ) ||
        typeof replacement.id !== "string" ||
        !STRICT_UUID_REGEX.test(replacement.id) ||
        !Number.isInteger(replacement.expectedVersion) ||
        replacement.expectedVersion < 1 ||
        replacement.expectedVersion > 2147483647)) ||
    typeof active !== "boolean" ||
    typeof expectedVersion !== "number" ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion > 2147483647
  )
    return fail(400, "Informe active, expectedVersion e substituição válidos.");
  try {
    const response = await withIdempotency(
      request,
      {
        userId: user.id,
        operation: "PATCH:/api/post-registration-rules/" + id + "/status",
      },
      async (tx) => {
        if (!tx) throw new Error("Transação obrigatória.");
        return NextResponse.json(
          await setRuleStatus(
            tx,
            user,
            id,
            active,
            expectedVersion,
            correlationId,
            replacement
              ? { ...replacement, id: replacement.id.toLowerCase() }
              : undefined,
          ),
          { headers },
        );
      },
    );
    return withSecurityHeaders(response, correlationId);
  } catch (error) {
    if (error instanceof RuleError) return fail(error.status, error.message);
    return fail(500, "Não foi possível alterar o estado da regra.");
  }
}
