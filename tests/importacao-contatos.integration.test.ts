import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.ts";
import { createLocalFileStorage } from "../src/lib/file-storage.ts";
import { withIdempotency } from "../src/lib/idempotency-service.ts";
import {
  claimNextPendingImport,
  createImportBatch,
  getImportBatch,
  listImportBatchLines,
  processNextPendingImport,
} from "../src/lib/import-service.ts";
import {
  buildMinimalXlsxBuffer,
  ImportError,
} from "../src/lib/import/index.ts";
import { getListDetail } from "../src/lib/list-service.ts";

const DATABASE_URL = process.env.DATABASE_URL_TEST;
const VALID_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c2FsdGV4YW1wbGUxMjM0$YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=";

describe(
  "Issue #77 [PB-025]: Integração PostgreSQL da importação assíncrona CSV/XLSX",
  { skip: !DATABASE_URL },
  () => {
    test("persiste válidos, isola duplicados/inválidos, bloqueia lista arquivada, protege idempotência e integra com PB-023", async (t) => {
      const adapter = new PrismaPg({ connectionString: DATABASE_URL! });
      const prisma = new PrismaClient({ adapter });
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "crm-import-test-"));
      const storage = createLocalFileStorage(tmpDir);

      const userEmail = `import-actor-${randomUUID()}@luz.example`;
      const existingContactEmail = `ja-existe-${randomUUID()}@luz.example`;
      const validCsvEmail = `novo-csv-${randomUUID()}@luz.example`;
      const validXlsxEmail = `novo-xlsx-${randomUUID()}@luz.example`;

      let userId = "";
      const createdListIds: string[] = [];
      const createdContactIds: string[] = [];

      // Cleanup determinístico compatível com triggers append-only (sem DELETE
      // em importacoes_contatos, importacao_linhas, listas_contatos ou vínculos).
      t.after(async () => {
        try {
          const now = new Date();
          if (createdListIds.length > 0) {
            await prisma.listaContatoVinculo.updateMany({
              where: { listaId: { in: createdListIds }, removidoEm: null },
              data: { removidoEm: now, removidoPorId: userId || null },
            });
            await prisma.listaContato.updateMany({
              where: { id: { in: createdListIds }, situacao: "ativa" },
              data: {
                situacao: "arquivada",
                arquivadaEm: now,
                arquivadaPorId: userId || null,
              },
            });
          }
          if (createdContactIds.length > 0) {
            await prisma.contato.updateMany({
              where: { id: { in: createdContactIds }, excluidoEm: null },
              data: { excluidoEm: now },
            });
          }
          if (userId) {
            await prisma.requisicaoIdempotente.deleteMany({
              where: { usuarioId: userId },
            });
            await prisma.sessao.deleteMany({
              where: { usuarioId: userId },
            });
            await prisma.usuario.updateMany({
              where: { id: userId },
              data: { ativo: false },
            });
          }
        } finally {
          await prisma.$disconnect();
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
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

      const preExisting = await prisma.contato.create({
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
      createdContactIds.push(preExisting.id);

      const list = await prisma.listaContato.create({
        data: {
          nome: `Lista Importação ${randomUUID().slice(0, 8)}`,
          categoria: "Testes",
          criadoPorId: userId,
        },
      });
      createdListIds.push(list.id);

      const secondList = await prisma.listaContato.create({
        data: {
          nome: `Lista Secundária ${randomUUID().slice(0, 8)}`,
          categoria: "Testes",
          criadoPorId: userId,
        },
      });
      createdListIds.push(secondList.id);

      const archivedList = await prisma.listaContato.create({
        data: {
          nome: `Lista Arquivada ${randomUUID().slice(0, 8)}`,
          categoria: "Testes",
          criadoPorId: userId,
          situacao: "arquivada",
          arquivadaEm: new Date(),
          arquivadaPorId: userId,
        },
      });
      createdListIds.push(archivedList.id);

      // 1. Bloqueio de lista arquivada (409 LIST_ARCHIVED)
      await assert.rejects(
        () =>
          createImportBatch(prisma, actor, {
            listId: archivedList.id,
            fileName: "bloqueado.csv",
            mimeType: "text/csv",
            content: Buffer.from("nome,email\nTeste,teste@luz.example\n", "utf8"),
            idempotencyKey: randomUUID(),
            correlationId: randomUUID(),
            storage,
          }),
        (err: unknown) =>
          err instanceof ImportError &&
          err.status === 409 &&
          err.code === "LIST_ARCHIVED",
      );

      // 2. Lote CSV com: 1 válido, 1 duplicado no banco, 1 duplicado no lote, 1 inválido (e linhas em branco)
      const csvText = [
        "nome;email;telefone;origem",
        `Maria Importada;${validCsvEmail};86999887766;Site`,
        "",
        `Duplicado Banco;${existingContactEmail};86988776655;Site`,
        `Duplicado Lote;${validCsvEmail};86977665544;Site`,
        `Linha Invalida;email-ruim;;Site`,
      ].join("\r\n");

      const sharedIdempotencyKey = randomUUID();
      const createdCsv = await createImportBatch(prisma, actor, {
        listId: list.id,
        fileName: "contatos-teste.csv",
        mimeType: "text/csv",
        content: Buffer.from(csvText, "utf8"),
        idempotencyKey: sharedIdempotencyKey,
        correlationId: randomUUID(),
        storage,
      });

      assert.equal(createdCsv.status, "pendente");
      assert.equal(createdCsv.totalLines, 4);

      // 3. Reuso da mesma Idempotency-Key em outra lista dentro de withIdempotency:
      // pré-checagem rejeita com 409 IDEMPOTENCY_KEY_REUSED sem P2002 / 25P02 / HTTP 500
      const reusedReq = new Request(
        `http://127.0.0.1:3000/api/lists/${secondList.id}/imports`,
        {
          method: "POST",
          headers: { "idempotency-key": sharedIdempotencyKey },
          body: "payload-outra-lista",
        },
      );
      await assert.rejects(
        () =>
          withIdempotency(
            reusedReq,
            { userId: actor.id, operation: `lists.import:${secondList.id}` },
            async (tx) => {
              await createImportBatch(tx ?? prisma, actor, {
                listId: secondList.id,
                fileName: "outro.csv",
                mimeType: "text/csv",
                content: Buffer.from(
                  "nome,email\nOutro,outro@luz.example\n",
                  "utf8",
                ),
                idempotencyKey: sharedIdempotencyKey,
                correlationId: randomUUID(),
                storage,
              });
              return new Response("ok");
            },
            prisma,
          ),
        (err: unknown) =>
          err instanceof ImportError &&
          err.status === 409 &&
          err.code === "IDEMPOTENCY_KEY_REUSED",
      );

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
      createdContactIds.push(linesReport.lines[0].contactId!);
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

      // 4. Integração com PB-023 (getListDetail): contactCount e lastImport atualizados
      const detailAfterCsv = await getListDetail(prisma, list.id);
      assert.equal(detailAfterCsv.list.contactCount, 1);
      assert.equal(detailAfterCsv.totalMembers, 1);
      assert.ok(detailAfterCsv.lastImport);
      assert.equal(detailAfterCsv.lastImport.id, createdCsv.id);
      assert.equal(detailAfterCsv.lastImport.status, "concluida");
      assert.equal(detailAfterCsv.lastImport.imported, 1);
      assert.equal(detailAfterCsv.lastImport.duplicates, 2);
      assert.equal(detailAfterCsv.lastImport.invalid, 1);
      assert.equal(detailAfterCsv.lastImport.discarded.length, 3);

      // 5. Lote XLSX nativo
      const xlsxBuf = buildMinimalXlsxBuffer([
        ["nome", "email", "telefone"],
        ["Carlos XLSX", validXlsxEmail, "86999112233"],
        ["Sem Canal XLSX", "", ""],
      ]);
      const createdXlsx = await createImportBatch(prisma, actor, {
        listId: list.id,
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

      const xlsxLines = await listImportBatchLines(prisma, createdXlsx.id, {
        status: "importado",
      });
      if (xlsxLines.lines[0]?.contactId) {
        createdContactIds.push(xlsxLines.lines[0].contactId);
      }

      const batchCheck = await getImportBatch(prisma, createdXlsx.id);
      assert.equal(batchCheck.status, "concluida");
      assert.equal(batchCheck.imported, 1);

      const detailAfterXlsx = await getListDetail(prisma, list.id);
      assert.equal(detailAfterXlsx.list.contactCount, 2);
      assert.equal(detailAfterXlsx.lastImport?.id, createdXlsx.id);
    });
  },
);
