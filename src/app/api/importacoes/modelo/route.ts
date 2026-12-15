import { NextResponse } from "next/server";

export async function GET() {
  const csv =
    "\uFEFF" +
    [
      "nome,email,telefone,documento",
      "Exemplo Silva,exemplo@email.com,11999999999,00000000000",
    ].join("\r\n");
  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="modelo-importacao-contatos.csv"',
    },
  });
}