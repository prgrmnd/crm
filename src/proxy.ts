import { NextRequest, NextResponse } from "next/server";
import { isCrossSiteMutation } from "@/lib/request-security.ts";

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (
    pathname.startsWith("/api/") &&
    !pathname.startsWith("/api/webhooks/") &&
    isCrossSiteMutation(request)
  ) {
    return NextResponse.json(
      { error: "Origem da requisição não autorizada." },
      { status: 403 },
    );
  }

  const response = NextResponse.next();
  if (pathname.startsWith("/api/auth/")) {
    response.headers.set("Cache-Control", "no-store");
  }
  return response;
}

export const config = {
  matcher: ["/api/:path*"],
};
