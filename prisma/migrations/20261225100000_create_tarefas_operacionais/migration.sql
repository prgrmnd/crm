-- PB-067 (Issue #91): tabela consolidada de tarefas operacionais geradas no
-- pós-cadastro, na cobrança e no reengajamento. Depende de usuarios (PB-052) e
-- contatos (PB-057). A chave_origem identifica a pendência na origem e impede
-- que a mesma tarefa seja gerada duas vezes.

CREATE TABLE tarefas_operacionais (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    chave_origem VARCHAR(200) NOT NULL,
    -- pos_cadastro | cobranca | reengajamento
    tipo VARCHAR(30) NOT NULL,
    titulo VARCHAR(180) NOT NULL,
    descricao VARCHAR(1000),
    responsavel_id UUID NOT NULL,
    -- Vínculo opcional: nem toda pendência operacional possui contato associado.
    contato_id UUID,
    prazo_em TIMESTAMPTZ(6),
    -- pendente | em_andamento | concluida | cancelada
    status VARCHAR(20) NOT NULL DEFAULT 'pendente',
    concluida_em TIMESTAMPTZ(6),
    CONSTRAINT tarefas_operacionais_chave_origem_unico
        UNIQUE (chave_origem),
    CONSTRAINT tarefas_operacionais_chave_origem_nao_vazia
        CHECK (char_length(trim(chave_origem)) > 0),
    CONSTRAINT tarefas_operacionais_tipo_valido
        CHECK (tipo IN ('pos_cadastro', 'cobranca', 'reengajamento')),
    CONSTRAINT tarefas_operacionais_titulo_nao_vazio
        CHECK (char_length(trim(titulo)) > 0),
    CONSTRAINT tarefas_operacionais_status_valido
        CHECK (status IN ('pendente', 'em_andamento', 'concluida', 'cancelada')),
    CONSTRAINT tarefas_operacionais_conclusao_consistente
        CHECK (
            (status = 'concluida' AND concluida_em IS NOT NULL)
            OR (status <> 'concluida' AND concluida_em IS NULL)
        ),
    CONSTRAINT tarefas_operacionais_responsavel_id_fkey
        FOREIGN KEY (responsavel_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT tarefas_operacionais_contato_id_fkey
        FOREIGN KEY (contato_id) REFERENCES contatos (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX tarefas_operacionais_responsavel_status_prazo_em_idx
    ON tarefas_operacionais (responsavel_id, status, prazo_em);
CREATE INDEX tarefas_operacionais_contato_id_idx
    ON tarefas_operacionais (contato_id);

CREATE TRIGGER tarefas_operacionais_definir_atualizado_em
    BEFORE UPDATE ON tarefas_operacionais
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

COMMENT ON TABLE tarefas_operacionais IS
    'Tarefas operacionais consolidadas do pós-cadastro, cobrança e reengajamento, com deduplicação por chave_origem (PB-067).';
COMMENT ON COLUMN tarefas_operacionais.chave_origem IS
    'Identificador estável e único da pendência na origem (<tipo-origem>:<identificador>).';
COMMENT ON COLUMN tarefas_operacionais.tipo IS
    'Categoria operacional: pos_cadastro, cobranca ou reengajamento.';
COMMENT ON COLUMN tarefas_operacionais.descricao IS
    'Contexto adicional opcional da pendência.';
COMMENT ON COLUMN tarefas_operacionais.responsavel_id IS
    'Usuário responsável pela execução da tarefa.';
COMMENT ON COLUMN tarefas_operacionais.contato_id IS
    'Contato relacionado, quando aplicável.';
COMMENT ON COLUMN tarefas_operacionais.prazo_em IS
    'Prazo opcional para atendimento da tarefa.';
COMMENT ON COLUMN tarefas_operacionais.status IS
    'Estado atual: pendente, em_andamento, concluida ou cancelada.';
COMMENT ON COLUMN tarefas_operacionais.concluida_em IS
    'Instante de conclusão; obrigatório somente quando status = concluida.';
