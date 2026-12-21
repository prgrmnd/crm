-- PB-067 (Issue #91): tabela consolidada de tarefas operacionais geradas no
-- pós-cadastro e na cobrança/reengajamento. Depende de usuarios (PB-052/#4)
-- e de contatos (PB-057/#7). A chave_origem identifica a pendência na origem
-- e impede que a mesma tarefa seja gerada duas vezes.

CREATE TABLE tarefas_operacionais (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    chave_origem VARCHAR(200) NOT NULL,
    -- pos_cadastro | cobranca | reengajamento
    tipo VARCHAR(20) NOT NULL,
    titulo VARCHAR(180) NOT NULL,
    responsavel_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Vínculo opcional: tarefas sem contato também alimentam a central do sino.
    contato_id UUID REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    prazo DATE NOT NULL,
    -- pendente | concluida | cancelada
    status VARCHAR(20) NOT NULL DEFAULT 'pendente',
    concluido_em TIMESTAMPTZ(6),
    CONSTRAINT tarefas_operacionais_chave_origem_unico UNIQUE (chave_origem),
    CONSTRAINT tarefas_operacionais_chave_origem_nao_vazia
        CHECK (char_length(trim(chave_origem)) > 0),
    CONSTRAINT tarefas_operacionais_tipo_valido
        CHECK (tipo IN ('pos_cadastro', 'cobranca', 'reengajamento')),
    CONSTRAINT tarefas_operacionais_titulo_nao_vazio
        CHECK (char_length(trim(titulo)) > 0),
    CONSTRAINT tarefas_operacionais_status_valido
        CHECK (status IN ('pendente', 'concluida', 'cancelada')),
    CONSTRAINT tarefas_operacionais_conclusao_consistente
        CHECK (
            (status = 'concluida' AND concluido_em IS NOT NULL)
            OR (status IN ('pendente', 'cancelada') AND concluido_em IS NULL)
        )
);

-- Um mesmo identificador de origem nunca gera duas pendências, mesmo com
-- variação de caixa ou espaços (normalizados pelo trigger abaixo).
-- Índice parcial de pendências fica apenas na migration: Prisma não modela
-- índices com WHERE.
CREATE INDEX tarefas_operacionais_responsavel_status_prazo_idx
    ON tarefas_operacionais (responsavel_id, status, prazo);
CREATE INDEX tarefas_operacionais_pendentes_idx
    ON tarefas_operacionais (responsavel_id, prazo)
    WHERE status = 'pendente';
CREATE INDEX tarefas_operacionais_contato_criado_em_idx
    ON tarefas_operacionais (contato_id, criado_em DESC);
CREATE INDEX tarefas_operacionais_tipo_status_idx
    ON tarefas_operacionais (tipo, status);

CREATE FUNCTION tarefas_operacionais_preparar_gravacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.chave_origem := lower(trim(NEW.chave_origem));
    NEW.tipo := lower(trim(NEW.tipo));
    NEW.titulo := trim(NEW.titulo);
    NEW.status := lower(trim(NEW.status));

    IF NEW.status = 'concluida' AND NEW.concluido_em IS NULL THEN
        NEW.concluido_em := CURRENT_TIMESTAMP;
    ELSIF NEW.status <> 'concluida' THEN
        NEW.concluido_em := NULL;
    END IF;

    RETURN NEW;
END;
$$;

-- A chave que deduplica a pendência não pode ser trocada depois da criação.
CREATE FUNCTION tarefas_operacionais_chave_origem_imutavel()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.chave_origem IS DISTINCT FROM OLD.chave_origem THEN
        RAISE EXCEPTION 'A chave de origem da tarefa operacional é imutável.'
            USING ERRCODE = '55000', CONSTRAINT = 'tarefas_operacionais_chave_origem_imutavel';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER tarefas_operacionais_definir_atualizado_em
    BEFORE UPDATE ON tarefas_operacionais
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER tarefas_operacionais_preparar_gravacao
    BEFORE INSERT OR UPDATE ON tarefas_operacionais
    FOR EACH ROW EXECUTE FUNCTION tarefas_operacionais_preparar_gravacao();
CREATE TRIGGER tarefas_operacionais_chave_origem_imutavel
    BEFORE UPDATE ON tarefas_operacionais
    FOR EACH ROW EXECUTE FUNCTION tarefas_operacionais_chave_origem_imutavel();

COMMENT ON TABLE tarefas_operacionais IS
    'Tarefas operacionais consolidadas do pós-cadastro e da cobrança/reengajamento, com deduplicação por chave de origem (PB-067).';
