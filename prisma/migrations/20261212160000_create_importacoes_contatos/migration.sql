-- PB-077: importação assíncrona de contatos (CSV/XLSX)

CREATE TABLE importacoes_contatos (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em          TIMESTAMPTZ NOT NULL DEFAULT now(),
    atualizado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
    lista_id           VARCHAR(255),
    arquivo_id         UUID NOT NULL,
    criado_por         UUID NOT NULL,
    status             VARCHAR(20) NOT NULL,
    total_linhas       INTEGER,
    processados        INTEGER NOT NULL DEFAULT 0,
    importados         INTEGER NOT NULL DEFAULT 0,
    duplicados         INTEGER NOT NULL DEFAULT 0,
    invalidos          INTEGER NOT NULL DEFAULT 0,
    tentativas         INTEGER NOT NULL DEFAULT 0,
    iniciado_em        TIMESTAMPTZ,
    concluido_em       TIMESTAMPTZ,
    ultimo_erro        TEXT,
    lease_ate          TIMESTAMPTZ,
    chave_idempotencia VARCHAR(255),
    CONSTRAINT importacoes_contatos_arquivo_id_fkey
        FOREIGN KEY (arquivo_id) REFERENCES arquivos_anexos (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT importacoes_contatos_criado_por_fkey
        FOREIGN KEY (criado_por) REFERENCES usuarios (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT importacoes_contatos_status_valido
        CHECK (status IN ('pendente', 'processando', 'concluida', 'falhou')),
    CONSTRAINT importacoes_contatos_contadores_nao_negativos
        CHECK (processados >= 0 AND importados >= 0 AND duplicados >= 0 AND invalidos >= 0 AND tentativas >= 0),
    CONSTRAINT importacoes_contatos_total_linhas_nao_negativo
        CHECK (total_linhas IS NULL OR total_linhas >= 0),
    CONSTRAINT importacoes_contatos_soma_nao_excede_total
        CHECK (total_linhas IS NULL OR (importados + duplicados + invalidos) <= total_linhas)
);

CREATE INDEX importacoes_contatos_status_idx ON importacoes_contatos (status);
CREATE INDEX importacoes_contatos_lista_criado_em_idx ON importacoes_contatos (lista_id, criado_em DESC);
CREATE INDEX importacoes_contatos_criado_por_idx ON importacoes_contatos (criado_por);
CREATE INDEX importacoes_contatos_chave_idempotencia_idx ON importacoes_contatos (chave_idempotencia);

CREATE TABLE importacao_linhas (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    importacao_id UUID NOT NULL,
    numero_linha  INTEGER NOT NULL,
    status        VARCHAR(20) NOT NULL,
    contato_id    UUID,
    dados_linha   JSONB,
    motivo        TEXT,
    criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT importacao_linhas_importacao_id_fkey
        FOREIGN KEY (importacao_id) REFERENCES importacoes_contatos (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT importacao_linhas_numero_positivo
        CHECK (numero_linha > 0),
    CONSTRAINT importacao_linhas_status_valido
        CHECK (status IN ('importado', 'duplicado', 'invalido')),
    CONSTRAINT importacao_linhas_importacao_numero_unico UNIQUE (importacao_id, numero_linha)
);

CREATE INDEX importacao_linhas_importacao_status_numero_idx
    ON importacao_linhas (importacao_id, status, numero_linha);
