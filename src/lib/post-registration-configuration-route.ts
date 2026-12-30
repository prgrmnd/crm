import {
  configurationSession,
  ruleResponse,
} from "@/lib/post-registration-http.ts";
import { NextRequest, NextResponse } from "next/server";
import {
  readJsonObject,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import { STRICT_UUID_REGEX } from "@/lib/contact-service.ts";
import {
  ConfigurationError,
  requireConfigurationAdmin,
  getConfiguration,
  saveConfiguration,
} from "@/lib/post-registration-configuration-service.ts";

export async function configurationRequest(request: NextRequest, id?: string) {
  const correlationId = resolveCorrelationId(request);
  const user = await configurationSession(request, correlationId);
  if (user instanceof NextResponse) return user;
  const headers = {
    "x-correlation-id": correlationId,
    "cache-control": "private, no-store",
  };
  const fail = (status: number, error: string) =>
    NextResponse.json({ error, correlationId }, { status, headers });
  try {
    requireConfigurationAdmin(user);
    if (id !== undefined && !STRICT_UUID_REGEX.test(id))
      return fail(400, "Identificador inválido.");
    id = id?.toLowerCase();
    const db = getPrismaClient();
    if (request.method === "GET")
      return NextResponse.json(
        { rule: await getConfiguration(db, user, id!) },
        { headers },
      );
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() !== "application/json"
    )
      return fail(415, "Envie application/json.");
    const key = request.headers.get("idempotency-key");
    if (!key || !STRICT_UUID_REGEX.test(key))
      return fail(400, "Idempotency-Key deve ser UUID válido.");
    const body = await readJsonObject(request);
    if (body instanceof NextResponse) return ruleResponse(body, correlationId);
    const response = await withIdempotency(
      request,
      {
        userId: user.id,
        operation:
          request.method +
          ":/api/post-registration-rules" +
          (id ? "/" + id : ""),
      },
      async (tx) => {
        if (!tx) throw new Error("Transação obrigatória.");
        const result = await saveConfiguration(
          tx,
          user,
          body,
          correlationId,
          id,
        );
        return NextResponse.json(result, { status: id ? 200 : 201, headers });
      },
      db,
    );
    return ruleResponse(response, correlationId);
  } catch (error) {
    if (error instanceof ConfigurationError)
      return fail(error.status, error.message);
    return fail(500, "Não foi possível processar a configuração.");
  }
}
