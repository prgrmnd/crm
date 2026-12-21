import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.ts";
import { createLocalFileStorage } from "../src/lib/file-storage.ts";
import {
  claimNextPendingImport,
  createImportBatch,
  getImportBatch,
  listImportBatchLines,
  processNextPendingImport,
} from "../src/lib/import-service.ts";
import { buildMinimalXlsxBuffer } from "../src/lib/import/index.ts";

const DATABASE_URL = process.env.DATABASE_URL_TEST;
const VALID_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c2FsdGV4YW1wbGUxMjM0$YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=";

describe(
  "Issue #77 [PB-025]: Integração PostgreSQL da importação assíncrona CSV/XLSX",
  { skip: !DATABASE_URL },
  () => {
    test("persiste contatos válidos, isola duplicados/inválidos e atualiza totalizadores com SKIP LOCKED", async (t) => {
      const adapter = new PrismaPg({ connectionString: DATABASE_URL! });
      const prisma = new PrismaClient({ adapter });
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "crm-import-test-"));
      const storage = createLocalFileStorage(tmpDir);

      const userEmail = `import-actor-${randomUUID()}@luz.example`;
      const existingContactEmail = `ja-existe-${randomUUID()}@luz.example`;
      const validCsvEmail = `novo-csv-${randomUUID()}@luz.example`;
      const validXlsxEmail = `novo-xlsx-${randomUUID()}@luz.example`;

      let userId = "";
      let listId = "";

      t.after(async () => {
        await prisma.$disconnect();
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      });

      const actorRow = await prisma.usuario.create({
        data: {
          nome: "Operador Importação",
          email: userEmail,
          senhaHash: VALID_HASH,
          perfil: "administrador",
          ativo: true,
        },
      });
      userId = actorRow.id;

      const actor = {
        id: userId,
        name: actorRow.nome,
        email: actorRow.email,
        profile: "administrador" as const,
      };

      const origin = await prisma.origem.findFirstOrThrow();
      const firstStage = await prisma.etapaCaptacao.findFirstOrThrow({
        orderBy: { ordem: "asc" },
      });

      await prisma.contato.create({
        data: {
          tipoPessoa: "PF",
          nome: "Contato Preexistente",
          email: existingContactEmail,
          origemId: origin.id,
          classificacao: "inbound",
          etapaCaptacaoId: firstStage.id,
          responsavelId: userId,
          criadoPorId: userId,
          dataCadastro: new Date(),
        },
      });

      const list = await prisma.listaContato.create({
        data: {
          nome: `Lista Importação ${randomUUID().slice(0, 8)}`,
          categoria: "Testes",
          criadoPorId: userId,
        },
      });
      listId = list.id;

      // 1. Lote CSV com: 1 válido, 1 duplicado no banco, 1 duplicado no lote, 1 inválido (e linhas em branco)
      const csvText = [
        "nome;email;telefone;origem",
        `Maria Importada;${validCsvEmail};86999887766;Site`,
        "",
        `Duplicado Banco;${existingContactEmail};86988776655;Site`,
        `Duplicado Lote;${validCsvEmail};86977665544;Site`,
        `Linha Invalida;email-ruim;;Site`,
      ].join("\r\n");

      const createdCsv = await createImportBatch(prisma, actor, {
        listId,
        fileName: "contatos-teste.csv",
        mimeType: "text/csv",
        content: Buffer.from(csvText, "utf8"),
        idempotencyKey: randomUUID(),
        correlationId: randomUUID(),
        storage,
      });

      assert.equal(createdCsv.status, "pendente");
      assert.equal(createdCsv.totalLines, 4);

      const processedCsv = await processNextPendingImport(prisma, {
        importId: createdCsv.id,
        storage,
      });

      assert.ok(processedCsv);
      assert.equal(processedCsv.status, "concluida");
      assert.equal(processedCsv.processed, 4);
      assert.equal(processedCsv.imported, 1);
      assert.equal(processedCsv.duplicates, 2);
      assert.equal(processedCsv.invalid, 1);

      // Segundo claim no mesmo lote já concluído retorna null (idempotência de fila)
      const secondClaim = await claimNextPendingImport(prisma, {
        importId: createdCsv.id,
      });
      assert.equal(secondClaim, null);

      const linesReport = await listImportBatchLines(prisma, createdCsv.id);
      assert.equal(linesReport.total, 4);
      assert.equal(linesReport.lines[0].lineNumber, 2);
      assert.equal(linesReport.lines[0].status, "importado");
      assert.ok(linesReport.lines[0].contactId);
      // Linha 3 estava em branco no arquivo; duplicado do banco está na linha 4
      assert.equal(linesReport.lines[1].lineNumber, 4);
      assert.equal(linesReport.lines[1].status, "duplicado");
      assert.equal(linesReport.lines[2].lineNumber, 5);
      assert.equal(linesReport.lines[2].status, "duplicado");
      assert.equal(linesReport.lines[3].lineNumber, 6);
      assert.equal(linesReport.lines[3].status, "invalido");

      const invalidOnly = await listImportBatchLines(prisma, createdCsv.id, {
        status: "invalido",
      });
      assert.equal(invalidOnly.total, 1);
      assert.equal(invalidOnly.lines[0].lineNumber, 6);

      // Contato válido foi vinculado à lista
      const link = await prisma.listaContatoVinculo.findFirst({
        where: {
          listaId: listId,
          contatoId: linesReport.lines[0].contactId!,
          removidoEm: null,
        },
      });
      assert.ok(link, "Contato importado deve estar vinculado à lista");

      // 2. Lote XLSX nativo
      const xlsxBuf = buildMinimalXlsxBuffer([
        ["nome", "email", "telefone"],
        ["Carlos XLSX", validXlsxEmail, "86999112233"],
        ["Sem Canal XLSX", "", ""],
      ]);
      const createdXlsx = await createImportBatch(prisma, actor, {
        listId,
        fileName: "contatos-teste.xlsx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        content: xlsxBuf,
        idempotencyKey: randomUUID(),
        correlationId: randomUUID(),
        storage,
      });

      const processedXlsx = await processNextPendingImport(prisma, {
        importId: createdXlsx.id,
        storage,
      });
      assert.ok(processedXlsx);
      assert.equal(processedXlsx.status, "concluida");
      assert.equal(processedXlsx.imported, 1);
      assert.equal(processedXlsx.invalid, 1);

      const batchCheck = await getImportBatch(prisma, createdXlsx.id);
      assert.equal(batchCheck.status, "concluida");
      assert.equal(batchCheck.imported, 1);
    });
  },
);
