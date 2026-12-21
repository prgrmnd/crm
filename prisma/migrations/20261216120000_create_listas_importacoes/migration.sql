-- PB-062: listas de segmentação, vínculos lista-contato e lotes/linhas de
-- importação assíncrona (BD Suporte). Nomes de tabelas e colunas seguem os já
-- usados pelas issues #76/#77/#78, que passam a consumir esta estrutura.

-- ---------------------------------------------------------------------------
-- Listas: sem exclusão física; o fim de vida é o arquivamento (PB-022).
-- ---------------------------------------------------------------------------
CREATE TABLE listas_contatos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    nome VARCHAR(180) NOT NULL,
    categoria VARCHAR(100) NOT NULL DEFAULT 'Sem categoria',
    descricao VARCHAR(2000),
    criado_por_id UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    situacao VARCHAR(10) NOT NULL DEFAULT 'ativa',
    arquivada_em TIMESTAMPTZ(6),
    arquivada_por_id UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT listas_contatos_nome_nao_vazio CHECK (char_length(trim(nome)) > 0),
    CONSTRAINT listas_contatos_categoria_nao_vazia CHECK (char_length(trim(categoria)) > 0),
    CONSTRAINT listas_contatos_situacao_valida CHECK (situacao IN ('ativa', 'arquivada')),
    CONSTRAINT listas_contatos_arquivamento_consistente CHECK (
        (situacao = 'ativa' AND arquivada_em IS NULL AND arquivada_por_id IS NULL)
        OR (situacao = 'arquivada' AND arquivada_em IS NOT NULL)
    )
);

-- Duas listas ativas não podem ter o mesmo nome (sem diferenciar maiúsculas/espaços).
CREATE UNIQUE INDEX listas_contatos_nome_ativo_unico
    ON listas_contatos (lower(trim(nome)))
    WHERE situacao = 'ativa';
CREATE INDEX listas_contatos_criado_por_idx ON listas_contatos (criado_por_id);
CREATE INDEX listas_contatos_arquivada_por_idx ON listas_contatos (arquivada_por_id);
CREATE INDEX listas_contatos_situacao_categoria_idx ON listas_contatos (situacao, categoria);

CREATE TRIGGER listas_contatos_definir_atualizado_em
    BEFORE UPDATE ON listas_contatos
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER listas_contatos_sem_delete
    BEFORE DELETE ON listas_contatos
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER listas_contatos_sem_truncate
    BEFORE TRUNCATE ON listas_contatos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE listas_contatos IS
    'Listas de segmentação (PB-062/PB-022). Sem exclusão física: use situacao = ''arquivada''.';

-- ---------------------------------------------------------------------------
-- Vínculos lista-contato: desvincular encerra o vínculo (removido_em), sem
-- apagar a linha; só pode existir um vínculo vigente por lista e contato.
-- ---------------------------------------------------------------------------
CREATE TABLE listas_contatos_vinculos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID NOT NULL REFERENCES listas_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    contato_id UUID NOT NULL REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    adicionado_por_id UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    removido_em TIMESTAMPTZ(6),
    removido_por_id UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT listas_contatos_vinculos_remocao_consistente CHECK (
        (removido_em IS NULL AND removido_por_id IS NULL)
        OR (removido_em IS NOT NULL AND removido_em >= criado_em)
    )
);

CREATE UNIQUE INDEX listas_contatos_vinculos_vigente_unico
    ON listas_contatos_vinculos (lista_id, contato_id)
    WHERE removido_em IS NULL;
CREATE INDEX listas_contatos_vinculos_lista_idx
    ON listas_contatos_vinculos (lista_id) WHERE removido_em IS NULL;
CREATE INDEX listas_contatos_vinculos_contato_idx ON listas_contatos_vinculos (contato_id);
CREATE INDEX listas_contatos_vinculos_adicionado_por_idx ON listas_contatos_vinculos (adicionado_por_id);
CREATE INDEX listas_contatos_vinculos_removido_por_idx ON listas_contatos_vinculos (removido_por_id);

-- Somente o encerramento do vínculo é permitido; nada é apagado ou reaberto.
CREATE FUNCTION listas_contatos_vinculos_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Vínculos de lista não podem ser apagados; encerre o vínculo.'
            USING ERRCODE = '55000';
    END IF;
    IF OLD.removido_em IS NOT NULL THEN
        RAISE EXCEPTION 'Vínculo já encerrado não pode ser alterado.'
            USING ERRCODE = '55000';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.lista_id IS DISTINCT FROM OLD.lista_id
       OR NEW.contato_id IS DISTINCT FROM OLD.contato_id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.adicionado_por_id IS DISTINCT FROM OLD.adicionado_por_id THEN
        RAISE EXCEPTION 'Somente o encerramento do vínculo pode ser registrado.'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER listas_contatos_vinculos_controlar_mutacao
    BEFORE UPDATE OR DELETE ON listas_contatos_vinculos
    FOR EACH ROW EXECUTE FUNCTION listas_contatos_vinculos_validar_mutacao();
CREATE TRIGGER listas_contatos_vinculos_sem_truncate
    BEFORE TRUNCATE ON listas_contatos_vinculos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE listas_contatos_vinculos IS
    'Vínculos N:N lista-contato (PB-062). Índice parcial garante um único vínculo vigente.';

-- ---------------------------------------------------------------------------
-- Lotes de importação assíncrona (PB-077) e log linha a linha.
-- ---------------------------------------------------------------------------
CREATE TABLE importacoes_contatos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID REFERENCES listas_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    arquivo_id UUID NOT NULL REFERENCES arquivos_anexos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    criado_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'pendente',
    total_linhas INTEGER,
    processados INTEGER NOT NULL DEFAULT 0,
    importados INTEGER NOT NULL DEFAULT 0,
    duplicados INTEGER NOT NULL DEFAULT 0,
    invalidos INTEGER NOT NULL DEFAULT 0,
    tentativas INTEGER NOT NULL DEFAULT 0,
    iniciado_em TIMESTAMPTZ(6),
    concluido_em TIMESTAMPTZ(6),
    ultimo_erro VARCHAR(2000),
    lease_ate TIMESTAMPTZ(6),
    chave_idempotencia VARCHAR(255),
    CONSTRAINT importacoes_contatos_status_valido
        CHECK (status IN ('pendente', 'processando', 'concluida', 'falhou')),
    CONSTRAINT importacoes_contatos_contadores_nao_negativos
        CHECK (processados >= 0 AND importados >= 0 AND duplicados >= 0 AND invalidos >= 0 AND tentativas >= 0),
    CONSTRAINT importacoes_contatos_total_linhas_nao_negativo
        CHECK (total_linhas IS NULL OR total_linhas >= 0),
    CONSTRAINT importacoes_contatos_classificados_igual_processados
        CHECK (importados + duplicados + invalidos = processados),
    CONSTRAINT importacoes_contatos_processados_ate_total
        CHECK (total_linhas IS NULL OR processados <= total_linhas),
    CONSTRAINT importacoes_contatos_conclusao_consistente
        CHECK ((status IN ('concluida', 'falhou')) = (concluido_em IS NOT NULL)),
    CONSTRAINT importacoes_contatos_chave_idempotencia_unica UNIQUE (criado_por, chave_idempotencia)
);

CREATE INDEX importacoes_contatos_fila_idx
    ON importacoes_contatos (criado_em) WHERE status IN ('pendente', 'processando');
CREATE INDEX importacoes_contatos_lista_criado_em_idx ON importacoes_contatos (lista_id, criado_em DESC);
CREATE INDEX importacoes_contatos_arquivo_idx ON importacoes_contatos (arquivo_id);
CREATE INDEX importacoes_contatos_criado_por_idx ON importacoes_contatos (criado_por);

CREATE TRIGGER importacoes_contatos_definir_atualizado_em
    BEFORE UPDATE ON importacoes_contatos
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER importacoes_contatos_sem_delete
    BEFORE DELETE ON importacoes_contatos
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER importacoes_contatos_sem_truncate
    BEFORE TRUNCATE ON importacoes_contatos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

CREATE TABLE importacao_linhas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    importacao_id UUID NOT NULL REFERENCES importacoes_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    numero_linha INTEGER NOT NULL,
    status VARCHAR(20) NOT NULL,
    contato_id UUID REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    dados_linha JSONB,
    motivo VARCHAR(1000),
    CONSTRAINT importacao_linhas_numero_positivo CHECK (numero_linha > 0),
    CONSTRAINT importacao_linhas_status_valido
        CHECK (status IN ('importado', 'duplicado', 'invalido')),
    -- Linha importada aponta o contato criado; inválida e duplicada explicam o motivo.
    CONSTRAINT importacao_linhas_importado_com_contato
        CHECK (status <> 'importado' OR contato_id IS NOT NULL),
    CONSTRAINT importacao_linhas_motivo_obrigatorio
        CHECK (status = 'importado' OR (motivo IS NOT NULL AND char_length(trim(motivo)) > 0)),
    CONSTRAINT importacao_linhas_dados_objeto
        CHECK (dados_linha IS NULL OR jsonb_typeof(dados_linha) = 'object'),
    CONSTRAINT importacao_linhas_importacao_numero_unico UNIQUE (importacao_id, numero_linha)
);

CREATE INDEX importacao_linhas_importacao_status_numero_idx
    ON importacao_linhas (importacao_id, status, numero_linha);
CREATE INDEX importacao_linhas_contato_idx ON importacao_linhas (contato_id);

-- O log de cada linha é histórico do lote: não é alterado nem apagado.
CREATE TRIGGER importacao_linhas_sem_update_delete
    BEFORE UPDATE OR DELETE ON importacao_linhas
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER importacao_linhas_sem_truncate
    BEFORE TRUNCATE ON importacao_linhas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE importacao_linhas IS
    'Log linha a linha da importação: importado, duplicado ou inválido (PB-062).';
