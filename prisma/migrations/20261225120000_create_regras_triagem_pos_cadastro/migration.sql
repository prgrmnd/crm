-- Issue #99: triagem automática pós-cadastro.
-- Persiste a configuração das regras operacionais por origem/classificação e a
-- execução única de triagem por contato, com versão da regra e correlação.

CREATE TABLE regras_pos_cadastro (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    nome VARCHAR(180) NOT NULL,
    origem_id UUID NOT NULL,
    -- inbound | outbound
    classificacao VARCHAR(10) NOT NULL,
    etapa_inicial_id UUID,
    responsavel_id UUID,
    lista_id UUID,
    tarefa_texto VARCHAR(1000),
    tarefa_prazo_dias SMALLINT,
    ativa BOOLEAN NOT NULL DEFAULT FALSE,
    versao INTEGER NOT NULL DEFAULT 1,
    criado_por_id UUID,
    atualizado_por_id UUID,
    CONSTRAINT regras_pos_cadastro_nome_nao_vazio
        CHECK (char_length(trim(nome)) > 0),
    CONSTRAINT regras_pos_cadastro_classificacao_valida
        CHECK (classificacao IN ('inbound', 'outbound')),
    CONSTRAINT regras_pos_cadastro_versao_valida
        CHECK (versao > 0),
    CONSTRAINT regras_pos_cadastro_tarefa_consistente
        CHECK (
            (tarefa_texto IS NULL AND tarefa_prazo_dias IS NULL)
            OR (
                tarefa_texto IS NOT NULL
                AND char_length(trim(tarefa_texto)) > 0
                AND tarefa_prazo_dias IS NOT NULL
                AND tarefa_prazo_dias BETWEEN 0 AND 365
            )
        ),
    CONSTRAINT regras_pos_cadastro_origem_id_fkey
        FOREIGN KEY (origem_id) REFERENCES origens (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_pos_cadastro_etapa_inicial_id_fkey
        FOREIGN KEY (etapa_inicial_id) REFERENCES etapas_captacao (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_pos_cadastro_responsavel_id_fkey
        FOREIGN KEY (responsavel_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_pos_cadastro_lista_id_fkey
        FOREIGN KEY (lista_id) REFERENCES listas_contatos (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_pos_cadastro_criado_por_id_fkey
        FOREIGN KEY (criado_por_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_pos_cadastro_atualizado_por_id_fkey
        FOREIGN KEY (atualizado_por_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- No máximo uma regra ativa para cada origem/classificação.
CREATE UNIQUE INDEX regras_pos_cadastro_ativa_unica
    ON regras_pos_cadastro (origem_id, classificacao)
    WHERE ativa;
CREATE INDEX regras_pos_cadastro_origem_classificacao_ativa_idx
    ON regras_pos_cadastro (origem_id, classificacao, ativa);
CREATE INDEX regras_pos_cadastro_etapa_inicial_idx
    ON regras_pos_cadastro (etapa_inicial_id);
CREATE INDEX regras_pos_cadastro_responsavel_idx
    ON regras_pos_cadastro (responsavel_id);
CREATE INDEX regras_pos_cadastro_lista_idx
    ON regras_pos_cadastro (lista_id);
CREATE INDEX regras_pos_cadastro_criado_por_idx
    ON regras_pos_cadastro (criado_por_id);
CREATE INDEX regras_pos_cadastro_atualizado_por_idx
    ON regras_pos_cadastro (atualizado_por_id);

CREATE TRIGGER regras_pos_cadastro_definir_atualizado_em
    BEFORE UPDATE ON regras_pos_cadastro
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

-- Origens com classificação fixa (ex.: Instagram/Site = inbound) só podem ser
-- configuradas com a mesma classificação na regra.
CREATE FUNCTION validar_regra_pos_cadastro_origem()
RETURNS TRIGGER AS $$
DECLARE
    classificacao_fixa_origem VARCHAR(10);
BEGIN
    SELECT classificacao_fixa
      INTO classificacao_fixa_origem
      FROM origens
     WHERE id = NEW.origem_id;

    IF classificacao_fixa_origem IS NOT NULL
       AND NEW.classificacao <> classificacao_fixa_origem THEN
        RAISE EXCEPTION
            'A classificação da regra de pós-cadastro deve respeitar a classificação fixa da origem.'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER regras_pos_cadastro_validar_origem
    BEFORE INSERT OR UPDATE OF origem_id, classificacao ON regras_pos_cadastro
    FOR EACH ROW
    EXECUTE FUNCTION validar_regra_pos_cadastro_origem();

COMMENT ON TABLE regras_pos_cadastro IS
    'Regras de triagem automática pós-cadastro por origem e classificação (Issue #99).';
COMMENT ON COLUMN regras_pos_cadastro.tarefa_prazo_dias IS
    'Prazo em dias corridos a partir da data de cadastro do contato.';

CREATE TABLE execucoes_pos_cadastro (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contato_id UUID NOT NULL,
    regra_id UUID,
    versao_regra INTEGER,
    -- concluida | sem_regra
    situacao VARCHAR(20) NOT NULL,
    correlacao_id UUID NOT NULL,
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    concluido_em TIMESTAMPTZ(6),
    CONSTRAINT execucoes_pos_cadastro_contato_unico UNIQUE (contato_id),
    CONSTRAINT execucoes_pos_cadastro_situacao_valida
        CHECK (situacao IN ('concluida', 'sem_regra')),
    CONSTRAINT execucoes_pos_cadastro_regra_consistente
        CHECK (
            (situacao = 'sem_regra' AND regra_id IS NULL AND versao_regra IS NULL)
            OR (
                situacao = 'concluida'
                AND regra_id IS NOT NULL
                AND versao_regra IS NOT NULL
                AND versao_regra > 0
            )
        ),
    CONSTRAINT execucoes_pos_cadastro_contato_id_fkey
        FOREIGN KEY (contato_id) REFERENCES contatos (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT execucoes_pos_cadastro_regra_id_fkey
        FOREIGN KEY (regra_id) REFERENCES regras_pos_cadastro (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX execucoes_pos_cadastro_regra_idx
    ON execucoes_pos_cadastro (regra_id);
CREATE INDEX execucoes_pos_cadastro_correlacao_idx
    ON execucoes_pos_cadastro (correlacao_id);

-- Proteção append-only de execucoes_pos_cadastro: proíbe DELETE/TRUNCATE e
-- qualquer alteração após a conclusão (concluido_em IS NOT NULL) ou em campos
-- de identidade/auditoria da execução.
CREATE FUNCTION proteger_execucao_pos_cadastro()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION
            'execucoes_pos_cadastro é append-only; DELETE e TRUNCATE são proibidos.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.concluido_em IS NOT NULL THEN
        RAISE EXCEPTION
            'Execução de pós-cadastro já concluída não pode ser alterada.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.contato_id IS DISTINCT FROM OLD.contato_id
       OR NEW.regra_id IS DISTINCT FROM OLD.regra_id
       OR NEW.versao_regra IS DISTINCT FROM OLD.versao_regra
       OR NEW.situacao IS DISTINCT FROM OLD.situacao
       OR NEW.correlacao_id IS DISTINCT FROM OLD.correlacao_id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em THEN
        RAISE EXCEPTION
            'Identidade, regra, situação e correlação de execucoes_pos_cadastro são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.concluido_em IS NULL THEN
        RAISE EXCEPTION
            'Atualização de execucoes_pos_cadastro deve registrar concluido_em.'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER execucoes_pos_cadastro_sem_update_delete
    BEFORE UPDATE OR DELETE ON execucoes_pos_cadastro
    FOR EACH ROW
    EXECUTE FUNCTION proteger_execucao_pos_cadastro();

CREATE TRIGGER execucoes_pos_cadastro_sem_truncate
    BEFORE TRUNCATE ON execucoes_pos_cadastro
    FOR EACH STATEMENT
    EXECUTE FUNCTION proteger_execucao_pos_cadastro();

COMMENT ON TABLE execucoes_pos_cadastro IS
    'Execução única e append-only da triagem pós-cadastro por contato, com regra/versão e correlação (Issue #99).';
