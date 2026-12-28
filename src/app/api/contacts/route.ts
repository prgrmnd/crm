import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client.ts";
import { getActiveSession, SESSION_COOKIE } from "@/lib/auth-service.ts";
import { getPrismaClient } from "@/lib/prisma.ts";
import { withIdempotency } from "@/lib/idempotency-service.ts";
import {
  databaseNotConfigured,
  requireSession,
} from "@/lib/list-route-helpers.ts";
import {
  ContactServiceError,
  createContactInDatabase,
  exportContactsToCSV,
  filterContactsList,
  paginateContacts,
  queryAllContactsFromDatabase,
  queryContactsFromDatabase,
  STRICT_UUID_REGEX,
  type ContactMutationInput,
  type ContactQueryParams,
} from "@/lib/contact-service.ts";
import { PostRegistrationTriageError } from "@/lib/post-registration-triage-service.ts";
import type { Contact, Payment } from "@/types/crm.ts";
import D from "@/lib/domain.cjs";
import seedFixture from "../../../../tests/fixtures/seed.cjs";

const MAX_CONTACTS_PAGE_SIZE = 1000;
const MAX_CONTACTS_IDS = 1000;

function positiveInt(value: string | null, fallback: number, max?: number) {
  const parsed = Number.parseInt(value || "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return typeof max === "number" ? Math.min(parsed, max) : parsed;
}

function parseOptionalBoolean(value: string | null): boolean | undefined {
  if (value === null || value === "") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "sim"].includes(normalized)) return true;
  if (["false", "0", "no", "nao", "não"].includes(normalized)) return false;
  return undefined;
}

function resolveCorrelationId(request: NextRequest): string {
  const requested = request.headers?.get?.("x-correlation-id");
  return requested && STRICT_UUID_REGEX.test(requested)
    ? requested
    : randomUUID();
}

function withCorrelationHeader(
  response: Response,
  correlationId: string,
): NextResponse {
  if (
    response instanceof NextResponse &&
    response.headers.get("x-correlation-id") === correlationId
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!headers.has("x-correlation-id")) {
    headers.set("x-correlation-id", correlationId);
  }
  return new NextResponse(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }) as unknown as NextResponse;
}

export async function GET(request: NextRequest) {
  let authenticatedUser;
  try {
    authenticatedUser = await getActiveSession(
      request.cookies.get(SESSION_COOKIE)?.value,
      true,
    );
  } catch (error) {
    console.error("Falha ao validar a sessão na listagem de contatos.", error);
    return NextResponse.json(
      { error: "Não foi possível validar sua sessão." },
      { status: 500 },
    );
  }

  if (!authenticatedUser) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente." },
      { status: 401 },
    );
  }

  const { searchParams } = new URL(request.url);
  const page = positiveInt(searchParams.get("page"), 1);
  const pageSize = positiveInt(
    searchParams.get("pageSize") || searchParams.get("limit"),
    10,
    MAX_CONTACTS_PAGE_SIZE,
  );
  const tab = searchParams.get("tab") || searchParams.get("category") || "all";
  const donorsOnly =
    parseOptionalBoolean(
      searchParams.get("donorsOnly") ?? searchParams.get("donor"),
    ) === true
      ? true
      : undefined;
  const enrolled = parseOptionalBoolean(
    searchParams.get("enrolled") ?? searchParams.get("socioInscrito"),
  );
  const mode = searchParams.get("mode") || searchParams.get("modalidade") || "";
  const q = searchParams.get("q") || "";
  const origin = searchParams.get("origin") || "";
  const owner = searchParams.get("owner") || "";
  const period = searchParams.get("period") || "";
  const funnel = searchParams.get("funnel") || "";
  const status = searchParams.get("status") || "";
  const stage = searchParams.get("stage") || "";
  const idsParam = searchParams.get("ids");
  const ids = idsParam
    ? idsParam.split(",").filter(Boolean).slice(0, MAX_CONTACTS_IDS)
    : undefined;
  const isExport =
    searchParams.get("export") === "csv" ||
    searchParams.get("export") === "true";

  const queryParams: ContactQueryParams = {
    page,
    pageSize,
    tab,
    donorsOnly,
    enrolled,
    mode,
    q,
    origin,
    owner,
    period,
    lossReason: searchParams.get("lossReason") || "",
    funnel,
    status,
    stage,
    ids,
  };

  // Quando DATABASE_URL está configurada, PostgreSQL é a única fonte de verdade
  // para contatos, potenciais e doadores (incluindo cálculo dinâmico de Sócio Inscrito).
  if (process.env.DATABASE_URL) {
    try {
      const prisma = getPrismaClient();
      if (isExport) {
        const contacts = await queryAllContactsFromDatabase(
          prisma,
          queryParams,
        );
        const csv = exportContactsToCSV(contacts);
        return new NextResponse(csv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition":
              'attachment; filename="relacionamentos-luz.csv"',
          },
        });
      }
      const result = await queryContactsFromDatabase(prisma, queryParams);
      return NextResponse.json(result);
    } catch (dbError) {
      console.error("Falha ao consultar contatos no PostgreSQL.", dbError);
      return NextResponse.json(
        { error: "Não foi possível carregar os contatos do servidor." },
        { status: 500 },
      );
    }
  }

  // Fallback para massa de demonstração (somente quando DATABASE_URL não está configurada)
  const seedState = (seedFixture as any).seed
    ? (seedFixture as any).seed()
    : (D as any).createEmptyState();
  const allContacts: Contact[] = seedState.contacts || [];
  const payments: Payment[] = seedState.payments || [];

  const filtered = filterContactsList(allContacts, queryParams, payments);

  if (isExport) {
    const csv = exportContactsToCSV(filtered, payments);
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="relacionamentos-luz.csv"',
      },
    });
  }

  const paginated = paginateContacts(filtered, page, pageSize);
  return NextResponse.json(paginated);
}

export async function POST(request: NextRequest) {
  const correlationId = resolveCorrelationId(request);

  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    return NextResponse.json(
      { error: "Sua sessão expirou. Entre novamente.", correlationId },
      { status: 401, headers: { "x-correlation-id": correlationId } },
    );
  }

  if (!process.env.DATABASE_URL) {
    const response = databaseNotConfigured();
    response.headers.set("x-correlation-id", correlationId);
    return response;
  }

  const authenticatedUser = await requireSession(request);
  if (authenticatedUser instanceof NextResponse) {
    return withCorrelationHeader(authenticatedUser, correlationId);
  }

  let body: ContactMutationInput;
  try {
    body = (await request.clone().json()) as ContactMutationInput;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { error: "Requisição inválida.", correlationId },
        { status: 400, headers: { "x-correlation-id": correlationId } },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "Requisição inválida.", correlationId },
      { status: 400, headers: { "x-correlation-id": correlationId } },
    );
  }

  const prisma = getPrismaClient();

  // Erros de domínio/triagem são propagados para fora de withIdempotency para
  // garantir rollback integral da transação de idempotência (sem contato parcial
  // nem resposta 4xx cacheada como concluída).
  try {
    const response = await withIdempotency(
      request,
      {
        userId: authenticatedUser.id,
        operation: "POST:/api/contacts",
      },
      async (transaction) => {
        const execute = (tx: Prisma.TransactionClient) =>
          createContactInDatabase(tx, authenticatedUser, body, correlationId);
        const contact = transaction
          ? await execute(transaction)
          : await prisma.$transaction(execute);

        return NextResponse.json(
          { contact, correlationId },
          {
            status: 201,
            headers: { "x-correlation-id": correlationId },
          },
        );
      },
      prisma,
    );
    return withCorrelationHeader(response, correlationId);
  } catch (error) {
    if (
      error instanceof ContactServiceError ||
      error instanceof PostRegistrationTriageError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code, correlationId },
        {
          status: error.status,
          headers: { "x-correlation-id": correlationId },
        },
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        {
          error: "Já existe um contato com este e-mail ou CPF/CNPJ.",
          correlationId,
        },
        { status: 409, headers: { "x-correlation-id": correlationId } },
      );
    }
    console.error("Falha ao cadastrar contato no PostgreSQL.", error);
    return NextResponse.json(
      { error: "Não foi possível salvar o contato.", correlationId },
      { status: 500, headers: { "x-correlation-id": correlationId } },
    );
  }
}
