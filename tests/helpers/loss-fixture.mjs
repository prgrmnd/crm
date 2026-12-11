import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

export async function createLossFixture(t) {
  const connectionString = process.env.DATABASE_URL_TEST;
  const url = new URL(connectionString);
  assert.match(url.pathname, /(?:[\/_-])test(?:$|[_-])/i);
  const pool = new pg.Pool({ connectionString });
  const userId = randomUUID();
  const contactId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const contactName = `Contato perdas ${contactId}`;
  const query = pool.query.bind(pool);
  t.after(async () => {
    try {
      await query("UPDATE contatos SET excluido_em = now() WHERE id = $1", [
        contactId,
      ]);
      await query("DELETE FROM sessoes WHERE usuario_id = $1", [userId]);
      await query("UPDATE usuarios SET ativo = false WHERE id = $1", [userId]);
    } finally {
      await pool.end();
    }
  });
  await query(
    `INSERT INTO usuarios (id, nome, email, senha_hash, perfil)
    VALUES ($1, 'Operador perdas', $2, $3, 'operador_captacao')`,
    [
      userId,
      `${userId}@luz.example`,
      "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObGfvJpYxMzKn0",
    ],
  );
  await query(
    `INSERT INTO sessoes (usuario_id, token_hash, expira_em)
    VALUES ($1, $2, now() + interval '30 minutes')`,
    [userId, createHash("sha256").update(token).digest("hex")],
  );
  await query(
    `INSERT INTO contatos (id, tipo_pessoa, nome, email, origem_id,
    classificacao, etapa_captacao_id, responsavel_id, data_cadastro, criado_por)
    VALUES ($1, 'PF', $2, $3, (SELECT id FROM origens WHERE codigo = 'site'),
      'inbound', (SELECT id FROM etapas_captacao WHERE ordem = 2), $4,
      '2025-01-01T12:00:00Z', $4)`,
    [contactId, contactName, `${contactId}@luz.example`, userId],
  );
  await query(
    `INSERT INTO contatos_etapas (contato_id, etapa_id, usuario_id, anotacoes)
    SELECT etapa.id, catalogo.id, $2, 'Histórico anterior'
    FROM contatos etapa CROSS JOIN etapas_captacao catalogo
    WHERE etapa.id = $1 AND catalogo.ordem = 2`,
    [contactId, userId],
  );
  const history = () =>
    query(
      "SELECT * FROM contatos_etapas WHERE contato_id = $1 ORDER BY data_movimentacao",
      [contactId],
    ).then(({ rows }) => rows);
  const episodes = () =>
    query(
      "SELECT * FROM episodios_perda WHERE contato_id = $1 ORDER BY criado_em",
      [contactId],
    ).then(({ rows }) => rows);
  const audits = () =>
    query(
      "SELECT acao FROM eventos_auditoria WHERE contato_id = $1 ORDER BY criado_em",
      [contactId],
    ).then(({ rows }) => rows.map(({ acao }) => acao));
  return {
    query,
    userId,
    contactId,
    contactName,
    token,
    history,
    episodes,
    audits,
  };
}
