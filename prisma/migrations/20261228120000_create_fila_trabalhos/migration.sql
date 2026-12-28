-- PB-069 (Issue #92): Fila durável de trabalhos transacionais no PostgreSQL
-- com reserva concorrente via FOR UPDATE SKIP LOCKED e recuperação automática
-- de falhas por lease com controle de tentativas e backoff.
-- Depende de eventos_dominio (PB-068) e das funções utilitárias de sanitização
-- (PB-070) e bloqueio de TRUNCATE (PB-058).

CREATE TABLE fila_trabalhos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Tipo no padrão <contexto>.<acao>, ex.: automacao.disparar, importacao.processar.
    tipo VARCHAR(100) NOT NULL,
    -- Fila lógica para roteamento e isolamento entre consumidores (ex.: padrao, outbox, automacoes).
    fila VARCHAR(60) NOT NULL DEFAULT 'padrao',
    -- Prioridade numérica: quanto menor o valor, maior a prioridade (0..1000).
    prioridade SMALLINT NOT NULL DEFAULT 100,
    -- Ciclo de vida: pendente -> processando -> concluido | pendente | falhou | cancelado.
    situacao VARCHAR(20) NOT NULL DEFAULT 'pendente',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Chave natural opcional de deduplicação para enfileiramento idempotente.
    chave_deduplicacao VARCHAR(200),
    -- Vínculo opcional com o evento de domínio (PB-068) que originou o trabalho.
    evento_dominio_id UUID,
    correlacao_id UUID NOT NULL,
    tentativas INTEGER NOT NULL DEFAULT 0,
    max_tentativas INTEGER NOT NULL DEFAULT 5,
    backoff_base_segundos INTEGER NOT NULL DEFAULT 30,
    -- Próximo instante em que o trabalho fica elegível para coleta (agendamento ou backoff).
    disponivel_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Metadados de concessão ativa (lease) e token de fencing contra workers zumbis.
    reservado_por VARCHAR(120),
    reservado_em TIMESTAMPTZ(6),
    lease_ate TIMESTAMPTZ(6),
    lease_token UUID,
    concluido_em TIMESTAMPTZ(6),
    falhou_em TIMESTAMPTZ(6),
    cancelado_em TIMESTAMPTZ(6),
    ultimo_erro VARCHAR(2000),
    resultado JSONB,
    CONSTRAINT fila_trabalhos_evento_dominio_id_fkey
        FOREIGN KEY (evento_dominio_id) REFERENCES eventos_dominio (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fila_trabalhos_tipo_formato
        CHECK (tipo ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    CONSTRAINT fila_trabalhos_fila_formato
        CHECK (fila ~ '^[a-z][a-z0-9_-]*$'),
    CONSTRAINT fila_trabalhos_prioridade_valida
        CHECK (prioridade BETWEEN 0 AND 1000),
    CONSTRAINT fila_trabalhos_situacao_valida
        CHECK (situacao IN ('pendente', 'processando', 'concluido', 'falhou', 'cancelado')),
    CONSTRAINT fila_trabalhos_payload_objeto
        CHECK (jsonb_typeof(payload) = 'object'),
    -- Reutiliza a sanitização recursiva da PB-070: segredos e credenciais nunca entram na fila.
    CONSTRAINT fila_trabalhos_payload_sanitizado
        CHECK (NOT eventos_auditoria_contem_dado_sensivel(payload)),
    CONSTRAINT fila_trabalhos_resultado_valido
        CHECK (
            resultado IS NULL
            OR (
                situacao = 'concluido'
                AND jsonb_typeof(resultado) = 'object'
                AND NOT eventos_auditoria_contem_dado_sensivel(resultado)
            )
        ),
    CONSTRAINT fila_trabalhos_chave_deduplicacao_nao_vazia
        CHECK (chave_deduplicacao IS NULL OR length(trim(chave_deduplicacao)) > 0),
    CONSTRAINT fila_trabalhos_chave_deduplicacao_unica
        UNIQUE (chave_deduplicacao),
    CONSTRAINT fila_trabalhos_max_tentativas_validas
        CHECK (max_tentativas BETWEEN 1 AND 100),
    CONSTRAINT fila_trabalhos_tentativas_validas
        CHECK (tentativas >= 0 AND tentativas <= max_tentativas),
    CONSTRAINT fila_trabalhos_pendente_com_tentativas_restantes
        CHECK (situacao <> 'pendente' OR tentativas < max_tentativas),
    CONSTRAINT fila_trabalhos_backoff_base_valido
        CHECK (backoff_base_segundos BETWEEN 1 AND 86400),
    CONSTRAINT fila_trabalhos_lease_consistente
        CHECK (
            (
                situacao = 'processando'
                AND reservado_por IS NOT NULL
                AND length(trim(reservado_por)) > 0
                AND reservado_em IS NOT NULL
                AND lease_ate IS NOT NULL
                AND lease_ate > reservado_em
                AND lease_token IS NOT NULL
                AND tentativas >= 1
            )
            OR (
                situacao <> 'processando'
                AND reservado_por IS NULL
                AND reservado_em IS NULL
                AND lease_ate IS NULL
                AND lease_token IS NULL
            )
        ),
    CONSTRAINT fila_trabalhos_conclusao_consistente
        CHECK ((situacao = 'concluido') = (concluido_em IS NOT NULL)),
    CONSTRAINT fila_trabalhos_falha_consistente
        CHECK ((situacao = 'falhou') = (falhou_em IS NOT NULL)),
    CONSTRAINT fila_trabalhos_cancelamento_consistente
        CHECK ((situacao = 'cancelado') = (cancelado_em IS NOT NULL))
);

-- Índice parcial de elegibilidade por fila para reserva concorrente via FOR UPDATE SKIP LOCKED.
CREATE INDEX fila_trabalhos_elegiveis_fila_idx
    ON fila_trabalhos (fila, prioridade ASC, disponivel_em ASC, criado_em ASC, id ASC)
    WHERE situacao = 'pendente';

-- Índice parcial de elegibilidade global para workers que consomem múltiplas filas.
CREATE INDEX fila_trabalhos_elegiveis_global_idx
    ON fila_trabalhos (disponivel_em ASC, prioridade ASC, criado_em ASC, id ASC)
    WHERE situacao = 'pendente';

-- Índice parcial de lease ativo para detecção e recuperação rápida de jobs expirados.
CREATE INDEX fila_trabalhos_lease_ativo_idx
    ON fila_trabalhos (lease_ate ASC, fila)
    WHERE situacao = 'processando';

-- Índices auxiliares de observabilidade, rastreamento e integridade referencial.
CREATE INDEX fila_trabalhos_tipo_situacao_idx
    ON fila_trabalhos (tipo, situacao, criado_em DESC);
CREATE INDEX fila_trabalhos_evento_dominio_idx
    ON fila_trabalhos (evento_dominio_id)
    WHERE evento_dominio_id IS NOT NULL;
CREATE INDEX fila_trabalhos_correlacao_idx
    ON fila_trabalhos (correlacao_id);

-- Controle de ciclo de vida e imutabilidade dos atributos de identidade do trabalho.
CREATE FUNCTION fila_trabalhos_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.situacao NOT IN ('concluido', 'falhou', 'cancelado') THEN
            RAISE EXCEPTION 'Somente trabalhos finalizados (concluido, falhou ou cancelado) podem ser removidos da fila.'
                USING ERRCODE = '55000';
        END IF;
        RETURN OLD;
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.tipo IS DISTINCT FROM OLD.tipo
       OR NEW.fila IS DISTINCT FROM OLD.fila
       OR NEW.payload IS DISTINCT FROM OLD.payload
       OR NEW.chave_deduplicacao IS DISTINCT FROM OLD.chave_deduplicacao
       OR NEW.evento_dominio_id IS DISTINCT FROM OLD.evento_dominio_id
       OR NEW.correlacao_id IS DISTINCT FROM OLD.correlacao_id THEN
        RAISE EXCEPTION 'Os metadados de identidade e payload do trabalho são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.situacao IN ('concluido', 'falhou', 'cancelado') THEN
        RAISE EXCEPTION 'Trabalho em estado terminal (%) não pode ser alterado.', OLD.situacao
            USING ERRCODE = '55000';
    END IF;

    IF OLD.situacao = 'pendente' AND NEW.situacao = 'concluido' THEN
        RAISE EXCEPTION 'Um trabalho pendente precisa ser reservado (processando) antes de ser concluído.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.situacao = 'pendente' AND NEW.situacao = 'processando' AND NEW.tentativas <> OLD.tentativas + 1 THEN
        RAISE EXCEPTION 'A reserva de um trabalho deve incrementar o contador de tentativas em exatamente 1.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.tentativas < OLD.tentativas THEN
        RAISE EXCEPTION 'O contador de tentativas do trabalho não pode ser reduzido.'
            USING ERRCODE = '55000';
    END IF;

    NEW.atualizado_em := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER fila_trabalhos_controlar_mutacao
    BEFORE UPDATE OR DELETE ON fila_trabalhos
    FOR EACH ROW EXECUTE FUNCTION fila_trabalhos_validar_mutacao();

-- TRUNCATE descartaria trabalhos pendentes/em execução sem passar pela regra de ciclo de vida.
CREATE TRIGGER fila_trabalhos_sem_truncate
    BEFORE TRUNCATE ON fila_trabalhos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE fila_trabalhos IS
    'Fila durável de jobs transacionais no PostgreSQL com reserva concorrente via FOR UPDATE SKIP LOCKED e recuperação por lease (PB-069).';
COMMENT ON COLUMN fila_trabalhos.tipo IS
    'Tipo do trabalho no padrão <contexto>.<acao> (ex.: automacao.disparar, importacao.processar).';
COMMENT ON COLUMN fila_trabalhos.fila IS
    'Fila lógica de roteamento para isolamento entre workers (padrão: padrao).';
COMMENT ON COLUMN fila_trabalhos.prioridade IS
    'Prioridade numérica de 0 (mais urgente) a 1000 (menos urgente), padrão 100.';
COMMENT ON COLUMN fila_trabalhos.chave_deduplicacao IS
    'Chave natural opcional e única para enfileiramento idempotente.';
COMMENT ON COLUMN fila_trabalhos.evento_dominio_id IS
    'Vínculo opcional com o evento de domínio (PB-068) que originou o trabalho.';
COMMENT ON COLUMN fila_trabalhos.lease_ate IS
    'Instante de expiração do lease ativo; vencido, o trabalho torna-se elegível à recuperação automática com backoff.';
COMMENT ON COLUMN fila_trabalhos.lease_token IS
    'Token de fencing gerado a cada reserva para impedir que um worker atrasado sobrescreva uma execução retomada por outro worker.';
