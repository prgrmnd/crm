import type { NextRequest } from "next/server";
import { configurationRequest } from "@/lib/post-registration-configuration-route.ts";
type Context = { params: Promise<{ id: string }> };
export async function GET(request: NextRequest, { params }: Context) {
  return configurationRequest(request, (await params).id);
}
export async function PATCH(request: NextRequest, { params }: Context) {
  return configurationRequest(request, (await params).id);
}
