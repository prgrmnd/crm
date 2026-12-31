-- PB-064 (Issue #89): DDL das tabelas de automação de e-mails por evento,
-- execuções com unicidade absoluta (regra_id, evento_id, contato_id) e trilha
-- append-only de transições de estado com suporte a cancelamento de pendentes.
-- Depende de origens, etapas_captacao, usuarios, contatos (PB-057/#7),
-- eventos_dominio (PB-068/#36), envios (PB-065/#73) e das funções utilitárias
-- definir_atualizado_em() e historico_bloquear_mutacao().

-- ---------------------------------------------------------------------------
-- 1. Regras de automação de e-mails por evento de domínio (PB-064 / WBS 8.1-8.4)
-- ---------------------------------------------------------------------------
CREATE TABLE regras_automacao (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    nome VARCHAR(180) NOT NULL,
    -- cadastro | entrada_etapa | contribuicao
    tipo_evento VARCHAR(30) NOT NULL,
    origem_id UUID,
    -- inbound | outbound (nulo = ambas)
    classificacao VARCHAR(10),
    etapa_captacao_id UUID,
    atraso_minutos INTEGER NOT NULL DEFAULT 0,
    assunto VARCHAR(180) NOT NULL,
    corpo TEXT NOT NULL,
    -- rascunho | ativa | pausada
    status VARCHAR(15) NOT NULL DEFAULT 'rascunho',
    ativada_em TIMESTAMPTZ(6),
    pausada_em TIMESTAMPTZ(6),
    versao INTEGER NOT NULL DEFAULT 1,
    criado_por_id UUID,
    atualizado_por_id UUID,
    ativada_por_id UUID,
    CONSTRAINT regras_automacao_nome_nao_vazio
        CHECK (char_length(trim(nome)) > 0),
    CONSTRAINT regras_automacao_tipo_evento_valido
        CHECK (tipo_evento IN ('cadastro', 'entrada_etapa', 'contribuicao')),
    CONSTRAINT regras_automacao_classificacao_valida
        CHECK (classificacao IS NULL OR classificacao IN ('inbound', 'outbound')),
    CONSTRAINT regras_automacao_atraso_valido
        CHECK (atraso_minutos >= 0 AND atraso_minutos <= 525600),
    CONSTRAINT regras_automacao_assunto_nao_vazio
        CHECK (char_length(trim(assunto)) > 0),
    CONSTRAINT regras_automacao_corpo_valido
        CHECK (char_length(trim(corpo)) > 0 AND char_length(corpo) <= 20000),
    CONSTRAINT regras_automacao_status_valido
        CHECK (status IN ('rascunho', 'ativa', 'pausada')),
    CONSTRAINT regras_automacao_status_consistente
        CHECK (
            (status = 'rascunho' AND ativada_em IS NULL AND pausada_em IS NULL)
            OR (status = 'ativa' AND ativada_em IS NOT NULL AND pausada_em IS NULL)
            OR (status = 'pausada' AND pausada_em IS NOT NULL)
        ),
    CONSTRAINT regras_automacao_versao_valida
        CHECK (versao > 0),
    CONSTRAINT regras_automacao_origem_id_fkey
        FOREIGN KEY (origem_id) REFERENCES origens (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_automacao_etapa_captacao_id_fkey
        FOREIGN KEY (etapa_captacao_id) REFERENCES etapas_captacao (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_automacao_criado_por_id_fkey
        FOREIGN KEY (criado_por_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_automacao_atualizado_por_id_fkey
        FOREIGN KEY (atualizado_por_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT regras_automacao_ativada_por_id_fkey
        FOREIGN KEY (ativada_por_id) REFERENCES usuarios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX regras_automacao_evento_status_idx
    ON regras_automacao (tipo_evento, status);
CREATE INDEX regras_automacao_ativas_evento_idx
    ON regras_automacao (tipo_evento, origem_id, etapa_captacao_id)
    WHERE status = 'ativa';
CREATE INDEX regras_automacao_origem_idx
    ON regras_automacao (origem_id);
CREATE INDEX regras_automacao_etapa_captacao_idx
    ON regras_automacao (etapa_captacao_id);
CREATE INDEX regras_automacao_criado_por_idx
    ON regras_automacao (criado_por_id);
CREATE INDEX regras_automacao_atualizado_por_idx
    ON regras_automacao (atualizado_por_id);
CREATE INDEX regras_automacao_ativada_por_idx
    ON regras_automacao (ativada_por_id);

CREATE TRIGGER regras_automacao_definir_atualizado_em
    BEFORE UPDATE ON regras_automacao
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

-- Origens com classificação fixa (ex.: Site/Instagram = inbound) não aceitam
-- classificação divergente na regra de automação.
CREATE FUNCTION validar_regra_automacao_origem()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_classificacao_fixa VARCHAR(10);
BEGIN
    IF NEW.origem_id IS NOT NULL AND NEW.classificacao IS NOT NULL THEN
        SELECT classificacao_fixa
          INTO v_classificacao_fixa
          FROM origens
         WHERE id = NEW.origem_id;

        IF v_classificacao_fixa IS NOT NULL
           AND NEW.classificacao <> v_classificacao_fixa THEN
            RAISE EXCEPTION
                'A classificação da regra de automação deve respeitar a classificação fixa da origem.'
                USING ERRCODE = '23514', CONSTRAINT = 'regras_automacao_classificacao_origem_compativel';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER regras_automacao_validar_origem
    BEFORE INSERT OR UPDATE OF origem_id, classificacao ON regras_automacao
    FOR EACH ROW
    EXECUTE FUNCTION validar_regra_automacao_origem();

COMMENT ON TABLE regras_automacao IS
    'Regras de automação de e-mail por evento de domínio (cadastro, entrada_etapa, contribuicao), com ativação não retroativa via ativada_em (PB-064 / Issue #89).';
COMMENT ON COLUMN regras_automacao.ativada_em IS
    'Instante da ativação vigente; eventos anteriores não devem gerar disparo retroativo (PB-036).';

-- ---------------------------------------------------------------------------
-- 2. Execuções de automação com unicidade absoluta (regra_id, evento_id, contato_id)
-- ---------------------------------------------------------------------------
CREATE TABLE automacao_execucoes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    regra_id UUID NOT NULL,
    versao_regra INTEGER NOT NULL,
    evento_id UUID NOT NULL,
    contato_id UUID NOT NULL,
    envio_id UUID,
    correlacao_id UUID NOT NULL,
    agendado_para TIMESTAMPTZ(6) NOT NULL,
    -- agendada | processando | enviada | bloqueada | cancelada | falha
    status VARCHAR(20) NOT NULL DEFAULT 'agendada',
    motivo_status VARCHAR(500),
    executada_em TIMESTAMPTZ(6),
    bloqueada_em TIMESTAMPTZ(6),
    cancelada_em TIMESTAMPTZ(6),
    falhou_em TIMESTAMPTZ(6),
    cancelada_por_evento_id UUID,
    CONSTRAINT automacao_execucoes_regra_evento_contato_unico
        UNIQUE (regra_id, evento_id, contato_id),
    CONSTRAINT automacao_execucoes_envio_unico
        UNIQUE (envio_id),
    CONSTRAINT automacao_execucoes_versao_regra_valida
        CHECK (versao_regra > 0),
    CONSTRAINT automacao_execucoes_status_valido
        CHECK (status IN ('agendada', 'processando', 'enviada', 'bloqueada', 'cancelada', 'falha')),
    CONSTRAINT automacao_execucoes_motivo_nao_vazio
        CHECK (motivo_status IS NULL OR char_length(trim(motivo_status)) > 0),
    CONSTRAINT automacao_execucoes_cancelada_por_evento_consistente
        CHECK (cancelada_por_evento_id IS NULL OR status = 'cancelada'),
    CONSTRAINT automacao_execucoes_estado_consistente
        CHECK (
            (
                status = 'agendada'
                AND executada_em IS NULL
                AND bloqueada_em IS NULL
                AND cancelada_em IS NULL
                AND falhou_em IS NULL
                AND envio_id IS NULL
            )
            OR (
                status = 'processando'
                AND executada_em IS NULL
                AND bloqueada_em IS NULL
                AND cancelada_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                status = 'enviada'
                AND executada_em IS NOT NULL
                AND envio_id IS NOT NULL
                AND bloqueada_em IS NULL
                AND cancelada_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                status = 'bloqueada'
                AND bloqueada_em IS NOT NULL
                AND motivo_status IS NOT NULL
                AND char_length(trim(motivo_status)) > 0
                AND executada_em IS NULL
                AND cancelada_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                status = 'cancelada'
                AND cancelada_em IS NOT NULL
                AND motivo_status IS NOT NULL
                AND char_length(trim(motivo_status)) > 0
                AND executada_em IS NULL
                AND bloqueada_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                status = 'falha'
                AND falhou_em IS NOT NULL
                AND motivo_status IS NOT NULL
                AND char_length(trim(motivo_status)) > 0
                AND executada_em IS NULL
                AND bloqueada_em IS NULL
                AND cancelada_em IS NULL
            )
        ),
    CONSTRAINT automacao_execucoes_regra_id_fkey
        FOREIGN KEY (regra_id) REFERENCES regras_automacao (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT automacao_execucoes_evento_id_fkey
        FOREIGN KEY (evento_id) REFERENCES eventos_dominio (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT automacao_execucoes_contato_id_fkey
        FOREIGN KEY (contato_id) REFERENCES contatos (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT automacao_execucoes_envio_id_fkey
        FOREIGN KEY (envio_id) REFERENCES envios (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT automacao_execucoes_cancelada_por_evento_id_fkey
        FOREIGN KEY (cancelada_por_evento_id) REFERENCES eventos_dominio (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- Índices parciais para coleta pelo worker e cancelamento em massa de pendentes
-- na saída da cadência (PB-015), opt-out (PB-011) ou edição/pausa da regra.
CREATE INDEX automacao_execucoes_pendentes_agendadas_idx
    ON automacao_execucoes (agendado_para ASC, id ASC)
    WHERE status = 'agendada';
CREATE INDEX automacao_execucoes_contato_pendentes_idx
    ON automacao_execucoes (contato_id, agendado_para ASC)
    WHERE status = 'agendada';
CREATE INDEX automacao_execucoes_regra_pendentes_idx
    ON automacao_execucoes (regra_id, agendado_para ASC)
    WHERE status = 'agendada';

CREATE INDEX automacao_execucoes_regra_criado_em_idx
    ON automacao_execucoes (regra_id, criado_em DESC);
CREATE INDEX automacao_execucoes_contato_criado_em_idx
    ON automacao_execucoes (contato_id, criado_em DESC);
CREATE INDEX automacao_execucoes_evento_idx
    ON automacao_execucoes (evento_id);
CREATE INDEX automacao_execucoes_correlacao_idx
    ON automacao_execucoes (correlacao_id);
CREATE INDEX automacao_execucoes_cancelada_por_evento_idx
    ON automacao_execucoes (cancelada_por_evento_id);

CREATE TRIGGER automacao_execucoes_definir_atualizado_em
    BEFORE UPDATE ON automacao_execucoes
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

-- Protege integridade de envio vinculado, imutabilidade de identidade,
-- bloqueio de DELETE/TRUNCATE e imutabilidade de estados terminais (SQLSTATE 55000).
CREATE FUNCTION proteger_automacao_execucao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_envio_origem VARCHAR(30);
    v_envio_contato UUID;
BEGIN
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
        RAISE EXCEPTION
            'automacao_execucoes preserva histórico; operação % proibida.', TG_OP
            USING ERRCODE = '55000';
    END IF;

    NEW.motivo_status := nullif(trim(NEW.motivo_status), '');

    IF NEW.envio_id IS NOT NULL THEN
        SELECT origem_tipo, contato_id
          INTO v_envio_origem, v_envio_contato
          FROM envios
         WHERE id = NEW.envio_id;

        IF FOUND AND (
            v_envio_origem <> 'automacao'
            OR (v_envio_contato IS NOT NULL AND v_envio_contato IS DISTINCT FROM NEW.contato_id)
        ) THEN
            RAISE EXCEPTION
                'O envio vinculado à execução de automação deve ser do tipo automacao e compatível com o contato.'
                USING ERRCODE = '23514', CONSTRAINT = 'automacao_execucoes_envio_compativel';
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.status IN ('enviada', 'bloqueada', 'cancelada', 'falha') THEN
            RAISE EXCEPTION
                'Execução de automação em estado terminal (%) não pode ser alterada.', OLD.status
                USING ERRCODE = '55000';
        END IF;

        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
           OR NEW.regra_id IS DISTINCT FROM OLD.regra_id
           OR NEW.versao_regra IS DISTINCT FROM OLD.versao_regra
           OR NEW.evento_id IS DISTINCT FROM OLD.evento_id
           OR NEW.contato_id IS DISTINCT FROM OLD.contato_id
           OR NEW.correlacao_id IS DISTINCT FROM OLD.correlacao_id THEN
            RAISE EXCEPTION
                'Campos de identidade de automacao_execucoes são imutáveis.'
                USING ERRCODE = '55000';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER automacao_execucoes_proteger_mutacao
    BEFORE INSERT OR UPDATE OR DELETE ON automacao_execucoes
    FOR EACH ROW
    EXECUTE FUNCTION proteger_automacao_execucao();

CREATE TRIGGER automacao_execucoes_sem_truncate
    BEFORE TRUNCATE ON automacao_execucoes
    FOR EACH STATEMENT
    EXECUTE FUNCTION proteger_automacao_execucao();

COMMENT ON TABLE automacao_execucoes IS
    'Execuções de regras de automação por evento e contato, com unicidade absoluta (regra_id, evento_id, contato_id) e suporte a cancelamento de pendentes (PB-064 / Issue #89).';

-- ---------------------------------------------------------------------------
-- 3. Trilha append-only de transições de estado das execuções (PB-064)
-- ---------------------------------------------------------------------------
CREATE TABLE automacao_execucao_transicoes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    execucao_id UUID NOT NULL,
    status_anterior VARCHAR(20),
    status_novo VARCHAR(20) NOT NULL,
    motivo VARCHAR(500),
    evento_gatilho_id UUID,
    correlacao_id UUID NOT NULL,
    CONSTRAINT automacao_execucao_transicoes_status_anterior_valido
        CHECK (
            status_anterior IS NULL
            OR status_anterior IN ('agendada', 'processando', 'enviada', 'bloqueada', 'cancelada', 'falha')
        ),
    CONSTRAINT automacao_execucao_transicoes_status_novo_valido
        CHECK (status_novo IN ('agendada', 'processando', 'enviada', 'bloqueada', 'cancelada', 'falha')),
    CONSTRAINT automacao_execucao_transicoes_mudanca_efetiva
        CHECK (status_anterior IS NULL OR status_anterior <> status_novo),
    CONSTRAINT automacao_execucao_transicoes_motivo_nao_vazio
        CHECK (motivo IS NULL OR char_length(trim(motivo)) > 0),
    CONSTRAINT automacao_execucao_transicoes_execucao_id_fkey
        FOREIGN KEY (execucao_id) REFERENCES automacao_execucoes (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT automacao_execucao_transicoes_evento_gatilho_id_fkey
        FOREIGN KEY (evento_gatilho_id) REFERENCES eventos_dominio (id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX automacao_execucao_transicoes_execucao_timeline_idx
    ON automacao_execucao_transicoes (execucao_id, criado_em ASC, id ASC);
CREATE INDEX automacao_execucao_transicoes_evento_gatilho_idx
    ON automacao_execucao_transicoes (evento_gatilho_id);
CREATE INDEX automacao_execucao_transicoes_correlacao_idx
    ON automacao_execucao_transicoes (correlacao_id);

-- Trilha estritamente append-only (reutiliza historico_bloquear_mutacao -> SQLSTATE 55000).
CREATE TRIGGER automacao_execucao_transicoes_sem_update_delete
    BEFORE UPDATE OR DELETE ON automacao_execucao_transicoes
    FOR EACH ROW
    EXECUTE FUNCTION historico_bloquear_mutacao();

CREATE TRIGGER automacao_execucao_transicoes_sem_truncate
    BEFORE TRUNCATE ON automacao_execucao_transicoes
    FOR EACH STATEMENT
    EXECUTE FUNCTION historico_bloquear_mutacao();

-- Registra automaticamente a entrada inicial e toda mudança de status na trilha.
CREATE FUNCTION registrar_automacao_execucao_transicao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO automacao_execucao_transicoes (
            execucao_id,
            status_anterior,
            status_novo,
            motivo,
            evento_gatilho_id,
            correlacao_id
        )
        VALUES (
            NEW.id,
            NULL,
            NEW.status,
            NEW.motivo_status,
            COALESCE(NEW.cancelada_por_evento_id, NEW.evento_id),
            NEW.correlacao_id
        );
    ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        INSERT INTO automacao_execucao_transicoes (
            execucao_id,
            status_anterior,
            status_novo,
            motivo,
            evento_gatilho_id,
            correlacao_id
        )
        VALUES (
            NEW.id,
            OLD.status,
            NEW.status,
            NEW.motivo_status,
            NEW.cancelada_por_evento_id,
            NEW.correlacao_id
        );
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER automacao_execucoes_registrar_transicao
    AFTER INSERT OR UPDATE OF status ON automacao_execucoes
    FOR EACH ROW
    EXECUTE FUNCTION registrar_automacao_execucao_transicao();

COMMENT ON TABLE automacao_execucao_transicoes IS
    'Trilha append-only das transições de estado de automacao_execucoes, populada automaticamente por trigger (PB-064 / Issue #89).';
