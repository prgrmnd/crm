import { NextRequest, NextResponse } from "next/server";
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

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await requireSession(request);
  if (user instanceof NextResponse) return user;
  if (!process.env.DATABASE_URL) return databaseNotConfigured();
  const correlationId = resolveCorrelationId(request);
  const headers = { "x-correlation-id": correlationId };
  const fail = (status: number, error: string) =>
    NextResponse.json({ error, correlationId }, { status, headers });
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
  if (body instanceof NextResponse) return body;
  const { active, expectedVersion } = body;
  if (
    Object.keys(body).length !== 2 ||
    typeof active !== "boolean" ||
    typeof expectedVersion !== "number" ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion > 2147483647
  )
    return fail(400, "Informe apenas active e expectedVersion válidos.");
  try {
    return await withIdempotency(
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
          ),
          { headers },
        );
      },
    );
  } catch (error) {
    if (error instanceof RuleError) return fail(error.status, error.message);
    return fail(500, "Não foi possível alterar o estado da regra.");
  }
}
