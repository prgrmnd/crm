import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-service.ts";
import {
  requireSession,
  databaseNotConfigured,
} from "@/lib/list-route-helpers.ts";

export function ruleResponse(
  response: Response,
  correlationId: string,
): NextResponse {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  if (!headers.has("x-correlation-id"))
    headers.set("x-correlation-id", correlationId);
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export async function configurationSession(
  request: NextRequest,
  correlationId: string,
) {
  if (!request.cookies.get(SESSION_COOKIE)?.value)
    return ruleResponse(
      NextResponse.json(
        { error: "Sua sessão expirou. Entre novamente." },
        { status: 401 },
      ),
      correlationId,
    );
  if (!process.env.DATABASE_URL)
    return ruleResponse(databaseNotConfigured(), correlationId);
  const user = await requireSession(request);
  return user instanceof NextResponse
    ? ruleResponse(user, correlationId)
    : user;
}
