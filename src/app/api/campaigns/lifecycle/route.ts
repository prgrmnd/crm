import { NextRequest, NextResponse } from "next/server";
import {
  requireSession,
  readJsonObject,
  resolveCorrelationId,
} from "@/lib/list-route-helpers.ts";
import { changeCampaign, LifecycleError } from "@/lib/campaign-lifecycle.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";

export async function POST(request: NextRequest) {
  try {
    const actor = await requireSession(request);
    if (actor instanceof NextResponse) return actor;
    const correlationId = resolveCorrelationId(request);
    if (!request.headers.get("idempotency-key"))
      throw new LifecycleError("Informe Idempotency-Key.", 400);
    const input = await readJsonObject(request);
    if (input instanceof NextResponse) return input;
    return await withIdempotency(
      request,
      { userId: actor.id, operation: "campaign.lifecycle" },
      async (tx) => {
        if (!tx) throw new Error("Transação indisponível.");
        return NextResponse.json(
          await changeCampaign(tx, actor, input, correlationId),
        );
      },
    );
  } catch (error) {
    if (error instanceof LifecycleError)
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["P2002", "P2034"].includes(String(error.code))
    )
      return NextResponse.json(
        { error: "Conflito de atualização. Recarregue a campanha." },
        { status: 409 },
      );
    return NextResponse.json(
      { error: "Não foi possível atualizar a campanha." },
      { status: 500 },
    );
  }
}
