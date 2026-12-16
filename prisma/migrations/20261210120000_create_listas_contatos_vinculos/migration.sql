-- Issue #76: listas de contatos e vínculos em lote (idempotentes).

CREATE TABLE listas_contatos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    nome VARCHAR(180) NOT NULL,
    categoria VARCHAR(100) NOT NULL DEFAULT 'Sem categoria',
    descricao VARCHAR(2000),
    criado_por_id UUID,

    CONSTRAINT listas_contatos_nome_nao_vazio CHECK (char_length(trim(nome)) > 0),
    CONSTRAINT listas_contatos_criado_por_id_fkey
        FOREIGN KEY (criado_por_id) REFERENCES usuarios(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX listas_contatos_criado_por_idx ON listas_contatos (criado_por_id);

CREATE TRIGGER listas_contatos_definir_atualizado_em
    BEFORE UPDATE ON listas_contatos
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

COMMENT ON TABLE listas_contatos IS 'Listas de contatos para segmentação e comunicação (PB-022/#76).';
COMMENT ON COLUMN listas_contatos.criado_por_id IS 'Usuário que criou a lista; nulo para listas legadas/importadas.';

CREATE TABLE listas_contatos_vinculos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID NOT NULL,
    contato_id UUID NOT NULL,
    adicionado_por_id UUID,

    CONSTRAINT listas_contatos_vinculos_lista_contato_unico UNIQUE (lista_id, contato_id),
    CONSTRAINT listas_contatos_vinculos_lista_id_fkey
        FOREIGN KEY (lista_id) REFERENCES listas_contatos(id)
        ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT listas_contatos_vinculos_contato_id_fkey
        FOREIGN KEY (contato_id) REFERENCES contatos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT listas_contatos_vinculos_adicionado_por_id_fkey
        FOREIGN KEY (adicionado_por_id) REFERENCES usuarios(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX listas_contatos_vinculos_contato_idx ON listas_contatos_vinculos (contato_id);
CREATE INDEX listas_contatos_vinculos_lista_idx ON listas_contatos_vinculos (lista_id);
CREATE INDEX listas_contatos_vinculos_adicionado_por_idx ON listas_contatos_vinculos (adicionado_por_id);

COMMENT ON TABLE listas_contatos_vinculos IS 'Vínculo N:N entre listas e contatos; UNIQUE impede duplicidade em concorrência (#76).';
COMMENT ON COLUMN listas_contatos_vinculos.adicionado_por_id IS 'Usuário que realizou a inclusão; nulo quando não aplicável.';
