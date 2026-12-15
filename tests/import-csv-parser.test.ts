import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsvBuffer } from "../src/lib/import/csv-parser.ts";

test("parseCsvBuffer parses a simple CSV with nome,email,telefone", () => {
  const csv = "nome,email,telefone\nJoão,joao@example.com,11999990000\nMaria,maria@example.com,";
  const result = parseCsvBuffer(Buffer.from(csv, "utf-8"));
  assert.equal(result.totalDataRows, 2);
  assert.equal(result.rows[0].nome, "João");
  assert.equal(result.rows[0].email, "joao@example.com");
  assert.equal(result.rows[1].nome, "Maria");
});

test("parseCsvBuffer throws when missing nome column", () => {
  const csv = "email,telefone\na@b.com,123";
  assert.throws(() => parseCsvBuffer(Buffer.from(csv, "utf-8")));
});