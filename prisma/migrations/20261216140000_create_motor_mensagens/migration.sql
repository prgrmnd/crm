-- PB-063 (Issue #72): tabelas estruturais do motor central de mensagens e
-- campanhas recorrentes no PostgreSQL.
-- Depende de contatos (PB-057/#7), preferencias_comunicacao (PB-058/#8),
-- usuarios (PB-052/#4), listas_contatos (PB-062/#71) e das funções utilitárias
-- definir_atualizado_em() e historico_bloquear_mutacao().

-- ---------------------------------------------------------------------------
-- 1. Prévias de revisão de campanha (PB-026/#78, PB-028/#80):
--    vincula o conteúdo exibido ao conjunto de destinatários classificado no
--    momento da revisão. Só pode ser consumida uma vez.
-- ---------------------------------------------------------------------------
CREATE TABLE campanhas_previas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID NOT NULL REFERENCES listas_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    criada_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    hash_conteudo CHAR(64) NOT NULL,
    hash_destinatarios CHAR(64) NOT NULL,
    total_analisado INTEGER NOT NULL,
    total_elegiveis INTEGER NOT NULL,
    total_bloqueados INTEGER NOT NULL,
    bloqueados_por_motivo JSONB NOT NULL DEFAULT '{}'::jsonb,
    expira_em TIMESTAMPTZ(6) NOT NULL,
    consumida_em TIMESTAMPTZ(6),
    CONSTRAINT campanhas_previas_hash_conteudo_valido
        CHECK (hash_conteudo ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanhas_previas_hash_destinatarios_valido
        CHECK (hash_destinatarios ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanhas_previas_totais_nao_negativos
        CHECK (total_analisado >= 0 AND total_elegiveis >= 0 AND total_bloqueados >= 0),
    CONSTRAINT campanhas_previas_totais_consistentes
        CHECK (total_analisado = total_elegiveis + total_bloqueados),
    CONSTRAINT campanhas_previas_expiracao_valida
        CHECK (expira_em > criado_em),
    CONSTRAINT campanhas_previas_consumo_valido
        CHECK (consumida_em IS NULL OR consumida_em >= criado_em)
);

CREATE INDEX campanhas_previas_expira_em_idx ON campanhas_previas (expira_em);
CREATE INDEX campanhas_previas_lista_criado_em_idx ON campanhas_previas (lista_id, criado_em DESC);
CREATE INDEX campanhas_previas_criada_por_idx ON campanhas_previas (criada_por);

COMMENT ON TABLE campanhas_previas IS
    'Revisão imutável de conteúdo e destinatários usada para confirmar campanhas (PB-063/PB-026).';

-- ---------------------------------------------------------------------------
-- 2. Campanhas / mensagens (PB-063, PB-026, PB-027, PB-028, PB-030):
--    suporta tanto campanhas confirmadas por prévia quanto o ciclo completo
--    rascunho -> revisão -> ativação com versões congeladas e recorrência.
-- ---------------------------------------------------------------------------
CREATE TABLE campanhas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID REFERENCES listas_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    criada_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    previa_id UUID UNIQUE REFERENCES campanhas_previas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    tipo VARCHAR(15) NOT NULL DEFAULT 'unica',
    assunto VARCHAR(180) NOT NULL,
    corpo TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'rascunho',
    confirmada_em TIMESTAMPTZ(6),
    snapshot_hash CHAR(64),
    total_analisado INTEGER NOT NULL DEFAULT 0,
    total_elegiveis INTEGER NOT NULL DEFAULT 0,
    total_bloqueados INTEGER NOT NULL DEFAULT 0,
    bloqueados_por_motivo JSONB NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT campanhas_tipo_valido
        CHECK (tipo IN ('unica', 'recorrente')),
    CONSTRAINT campanhas_assunto_nao_vazio
        CHECK (char_length(trim(assunto)) > 0),
    CONSTRAINT campanhas_corpo_nao_vazio
        CHECK (char_length(trim(corpo)) > 0),
    CONSTRAINT campanhas_status_valido
        CHECK (status IN (
            'rascunho', 'em_revisao', 'ativa', 'pausada',
            'confirmada', 'processando', 'enviada', 'falha', 'cancelada'
        )),
    CONSTRAINT campanhas_snapshot_hash_valido
        CHECK (snapshot_hash IS NULL OR snapshot_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanhas_totais_nao_negativos
        CHECK (total_analisado >= 0 AND total_elegiveis >= 0 AND total_bloqueados >= 0),
    CONSTRAINT campanhas_totais_consistentes
        CHECK (total_analisado = total_elegiveis + total_bloqueados),
    CONSTRAINT campanhas_confirmacao_valida
        CHECK (confirmada_em IS NULL OR confirmada_em >= criado_em),
    CONSTRAINT campanhas_previa_confirmacao_consistente
        CHECK (
            previa_id IS NULL
            OR (confirmada_em IS NOT NULL AND snapshot_hash IS NOT NULL AND total_elegiveis > 0)
        )
);

CREATE INDEX campanhas_lista_criado_em_idx ON campanhas (lista_id, criado_em DESC);
CREATE INDEX campanhas_criada_por_idx ON campanhas (criada_por);
CREATE INDEX campanhas_status_criado_em_idx ON campanhas (status, criado_em DESC);
CREATE INDEX campanhas_tipo_status_idx ON campanhas (tipo, status);

COMMENT ON TABLE campanhas IS
    'Campanhas e mensagens únicas ou recorrentes do motor de mensageria (PB-063).';

-- Validação do resumo JSONB bloqueados_por_motivo nas prévias e nas campanhas.
CREATE FUNCTION campanhas_validar_bloqueados_por_motivo()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    motivo RECORD;
    total INTEGER;
BEGIN
    IF jsonb_typeof(NEW.bloqueados_por_motivo) <> 'object' THEN
        RAISE EXCEPTION 'O resumo de bloqueios por motivo deve ser um objeto JSON.'
            USING ERRCODE = '23514', CONSTRAINT = 'campanhas_bloqueados_por_motivo_objeto';
    END IF;

    FOR motivo IN
        SELECT key, value FROM jsonb_each(NEW.bloqueados_por_motivo)
    LOOP
        IF motivo.key NOT IN (
            'opt_out', 'email_ausente', 'email_invalido',
            'contato_indisponivel', 'preferencia_ausente'
        ) THEN
            RAISE EXCEPTION 'Motivo de bloqueio desconhecido no resumo: %.', motivo.key
                USING ERRCODE = '23514', CONSTRAINT = 'campanhas_bloqueados_por_motivo_valido';
        END IF;
        IF jsonb_typeof(motivo.value) <> 'number'
           OR (motivo.value #>> '{}') !~ '^[0-9]+$' THEN
            RAISE EXCEPTION 'Contagens por motivo devem ser inteiros não negativos.'
                USING ERRCODE = '23514', CONSTRAINT = 'campanhas_bloqueados_por_motivo_inteiro';
        END IF;
    END LOOP;

    SELECT COALESCE(SUM((value #>> '{}')::INTEGER), 0)
      INTO total
      FROM jsonb_each(NEW.bloqueados_por_motivo);

    IF total <> NEW.total_bloqueados THEN
        RAISE EXCEPTION 'A soma do resumo por motivo (%) divergiu de total_bloqueados (%).',
            total, NEW.total_bloqueados
            USING ERRCODE = '23514', CONSTRAINT = 'campanhas_bloqueados_por_motivo_consistente';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanhas_previas_validar_bloqueados_por_motivo
    BEFORE INSERT OR UPDATE ON campanhas_previas
    FOR EACH ROW EXECUTE FUNCTION campanhas_validar_bloqueados_por_motivo();
CREATE TRIGGER campanhas_validar_bloqueados_por_motivo
    BEFORE INSERT OR UPDATE ON campanhas
    FOR EACH ROW EXECUTE FUNCTION campanhas_validar_bloqueados_por_motivo();

CREATE FUNCTION campanhas_previas_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Prévias de campanha não podem ser excluídas.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.consumida_em IS NOT NULL
       OR NEW.consumida_em IS NULL
       OR (to_jsonb(NEW) - 'consumida_em') IS DISTINCT FROM (to_jsonb(OLD) - 'consumida_em') THEN
        RAISE EXCEPTION 'Somente consumir uma prévia ainda não utilizada é permitido.'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanhas_previas_somente_consumir
    BEFORE UPDATE OR DELETE ON campanhas_previas
    FOR EACH ROW EXECUTE FUNCTION campanhas_previas_validar_mutacao();
CREATE TRIGGER campanhas_previas_sem_truncate
    BEFORE TRUNCATE ON campanhas_previas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

CREATE FUNCTION campanhas_proteger_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Campanhas não podem ser excluídas fisicamente.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.criada_por IS DISTINCT FROM OLD.criada_por THEN
        RAISE EXCEPTION 'Identidade e autoria da campanha são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.confirmada_em IS NOT NULL
       AND (to_jsonb(NEW) - 'status' - 'atualizado_em')
           IS DISTINCT FROM
           (to_jsonb(OLD) - 'status' - 'atualizado_em') THEN
        RAISE EXCEPTION 'Conteúdo e totais da campanha confirmada são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanhas_definir_atualizado_em
    BEFORE UPDATE ON campanhas
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER campanhas_proteger_snapshot
    BEFORE UPDATE OR DELETE ON campanhas
    FOR EACH ROW EXECUTE FUNCTION campanhas_proteger_snapshot();
CREATE TRIGGER campanhas_sem_truncate
    BEFORE TRUNCATE ON campanhas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

-- ---------------------------------------------------------------------------
-- 3. Versões congeladas da campanha (PB-063, PB-028/#80, PB-030/#82):
--    mantém rascunhos inativos até a ativação explícita; após congelada,
--    nenhum conteúdo, hash ou contagem de destinatários pode sofrer mutação
--    retroativa. No máximo 1 versão ativa por campanha.
-- ---------------------------------------------------------------------------
CREATE TABLE campanha_versoes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    campanha_id UUID NOT NULL REFERENCES campanhas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    numero_versao INTEGER NOT NULL,
    assunto VARCHAR(180) NOT NULL,
    corpo TEXT NOT NULL,
    lista_origem_id UUID REFERENCES listas_contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    status VARCHAR(15) NOT NULL DEFAULT 'rascunho',
    congelada_em TIMESTAMPTZ(6),
    congelada_por UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    hash_conteudo CHAR(64) NOT NULL,
    hash_destinatarios CHAR(64),
    total_destinatarios INTEGER NOT NULL DEFAULT 0,
    criada_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanha_versoes_campanha_numero_unico
        UNIQUE (campanha_id, numero_versao),
    CONSTRAINT campanha_versoes_numero_positivo
        CHECK (numero_versao > 0),
    CONSTRAINT campanha_versoes_assunto_nao_vazio
        CHECK (char_length(trim(assunto)) > 0),
    CONSTRAINT campanha_versoes_corpo_nao_vazio
        CHECK (char_length(trim(corpo)) > 0),
    CONSTRAINT campanha_versoes_status_valido
        CHECK (status IN ('rascunho', 'em_revisao', 'ativa', 'substituida', 'cancelada')),
    CONSTRAINT campanha_versoes_hash_conteudo_valido
        CHECK (hash_conteudo ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanha_versoes_hash_destinatarios_valido
        CHECK (hash_destinatarios IS NULL OR hash_destinatarios ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanha_versoes_total_destinatarios_nao_negativo
        CHECK (total_destinatarios >= 0),
    CONSTRAINT campanha_versoes_congelamento_consistente
        CHECK (
            (status IN ('rascunho', 'em_revisao') AND congelada_em IS NULL AND congelada_por IS NULL)
            OR (status IN ('ativa', 'substituida') AND congelada_em IS NOT NULL AND hash_destinatarios IS NOT NULL AND total_destinatarios > 0)
            OR (status = 'cancelada' AND (congelada_por IS NULL OR congelada_em IS NOT NULL))
        ),
    CONSTRAINT campanha_versoes_congelamento_temporal
        CHECK (congelada_em IS NULL OR congelada_em >= criado_em)
);

CREATE UNIQUE INDEX campanha_versoes_ativa_unica
    ON campanha_versoes (campanha_id)
    WHERE status = 'ativa';
CREATE INDEX campanha_versoes_campanha_versao_idx
    ON campanha_versoes (campanha_id, numero_versao DESC);
CREATE INDEX campanha_versoes_lista_origem_idx ON campanha_versoes (lista_origem_id);
CREATE INDEX campanha_versoes_criada_por_idx ON campanha_versoes (criada_por);
CREATE INDEX campanha_versoes_congelada_por_idx ON campanha_versoes (congelada_por);

CREATE FUNCTION campanha_versoes_proteger_congelamento()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Versões de campanha não podem ser excluídas.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.campanha_id IS DISTINCT FROM OLD.campanha_id
       OR NEW.numero_versao IS DISTINCT FROM OLD.numero_versao
       OR NEW.criada_por IS DISTINCT FROM OLD.criada_por THEN
        RAISE EXCEPTION 'Identidade, campanha, número e autoria da versão são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.status IN ('substituida', 'cancelada') THEN
        RAISE EXCEPTION 'Versão encerrada não pode ser alterada ou reaberta.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.congelada_em IS NOT NULL THEN
        IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
            RAISE EXCEPTION 'Versão congelada não pode sofrer mutação retroativa de conteúdo ou público.'
                USING ERRCODE = '55000';
        END IF;
        IF OLD.status = 'ativa'
           AND NEW.status NOT IN ('ativa', 'substituida', 'cancelada') THEN
            RAISE EXCEPTION 'Versão ativa congelada só pode avançar para substituida ou cancelada.'
                USING ERRCODE = '55000';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanha_versoes_proteger_congelamento
    BEFORE UPDATE OR DELETE ON campanha_versoes
    FOR EACH ROW EXECUTE FUNCTION campanha_versoes_proteger_congelamento();
CREATE TRIGGER campanha_versoes_sem_truncate
    BEFORE TRUNCATE ON campanha_versoes
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE campanha_versoes IS
    'Versões de conteúdo e público das campanhas; imutáveis após congelada_em (PB-063/PB-028/PB-030).';

-- ---------------------------------------------------------------------------
-- 4. Relação nominal de destinatários congelados (PB-063, PB-026/#78, PB-028/#80):
--    endereço e nome ficam fixados no snapshot; novas alterações na lista não
--    alteram uma versão já congelada.
-- ---------------------------------------------------------------------------
CREATE TABLE campanha_destinatarios (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    campanha_id UUID NOT NULL REFERENCES campanhas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    versao_id UUID REFERENCES campanha_versoes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    contato_id UUID NOT NULL REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    email_snapshot VARCHAR(254) NOT NULL,
    nome_snapshot VARCHAR(180) NOT NULL,
    status VARCHAR(25) NOT NULL DEFAULT 'pendente',
    motivo_bloqueio VARCHAR(40),
    CONSTRAINT campanha_destinatarios_nome_nao_vazio
        CHECK (char_length(trim(nome_snapshot)) > 0),
    CONSTRAINT campanha_destinatarios_email_valido
        CHECK (email_snapshot ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    CONSTRAINT campanha_destinatarios_status_valido
        CHECK (status IN ('pendente', 'enviado', 'bloqueado_opt_out', 'falha')),
    CONSTRAINT campanha_destinatarios_opt_out_explicito
        CHECK (status <> 'bloqueado_opt_out' OR motivo_bloqueio = 'opt_out')
);

CREATE UNIQUE INDEX campanha_destinatarios_campanha_contato_unico
    ON campanha_destinatarios (campanha_id, contato_id)
    WHERE versao_id IS NULL;
CREATE UNIQUE INDEX campanha_destinatarios_versao_contato_unico
    ON campanha_destinatarios (versao_id, contato_id)
    WHERE versao_id IS NOT NULL;
CREATE INDEX campanha_destinatarios_campanha_status_idx
    ON campanha_destinatarios (campanha_id, status);
CREATE INDEX campanha_destinatarios_versao_status_idx
    ON campanha_destinatarios (versao_id, status)
    WHERE versao_id IS NOT NULL;
CREATE INDEX campanha_destinatarios_contato_idx ON campanha_destinatarios (contato_id);

CREATE FUNCTION campanha_destinatarios_validar_insercao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_campanha_id UUID;
    v_congelada_em TIMESTAMPTZ(6);
BEGIN
    IF NEW.versao_id IS NOT NULL THEN
        SELECT campanha_id, congelada_em
          INTO v_campanha_id, v_congelada_em
          FROM campanha_versoes
         WHERE id = NEW.versao_id;

        IF FOUND THEN
            IF v_campanha_id IS DISTINCT FROM NEW.campanha_id THEN
                RAISE EXCEPTION 'A versão informada não pertence à campanha do destinatário.'
                    USING ERRCODE = '23514', CONSTRAINT = 'campanha_destinatarios_versao_campanha_compativel';
            END IF;

            IF v_congelada_em IS NOT NULL THEN
                RAISE EXCEPTION 'Não é permitido adicionar destinatários a uma versão já congelada.'
                    USING ERRCODE = '55000';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION campanha_destinatarios_proteger_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Destinatários do snapshot não podem ser excluídos.'
            USING ERRCODE = '55000';
    END IF;

    IF (to_jsonb(NEW) - 'status' - 'motivo_bloqueio' - 'atualizado_em')
       IS DISTINCT FROM
       (to_jsonb(OLD) - 'status' - 'motivo_bloqueio' - 'atualizado_em') THEN
        RAISE EXCEPTION 'Contato, versão, e-mail e nome do snapshot são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.status IN ('enviado', 'bloqueado_opt_out')
       AND (
           NEW.status IS DISTINCT FROM OLD.status
           OR NEW.motivo_bloqueio IS DISTINCT FROM OLD.motivo_bloqueio
       ) THEN
        RAISE EXCEPTION 'Status final do destinatário não pode regredir ou ser alterado.'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanha_destinatarios_validar_insercao
    BEFORE INSERT ON campanha_destinatarios
    FOR EACH ROW EXECUTE FUNCTION campanha_destinatarios_validar_insercao();
CREATE TRIGGER campanha_destinatarios_definir_atualizado_em
    BEFORE UPDATE ON campanha_destinatarios
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER campanha_destinatarios_proteger_snapshot
    BEFORE UPDATE OR DELETE ON campanha_destinatarios
    FOR EACH ROW EXECUTE FUNCTION campanha_destinatarios_proteger_snapshot();
CREATE TRIGGER campanha_destinatarios_sem_truncate
    BEFORE TRUNCATE ON campanha_destinatarios
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE campanha_destinatarios IS
    'Relação nominal congelada dos destinatários da campanha/versão; não recalculada dinamicamente da lista (PB-063).';

-- ---------------------------------------------------------------------------
-- 5. Agendas e calendário recorrente com fuso IANA (PB-063, PB-027, PB-029, PB-030):
--    persiste explicitamente fuso_horario IANA (padrão America/Sao_Paulo),
--    regras semanais ou mensais por ordinal (1ª–5ª e última) e estado ativo/pausado.
-- ---------------------------------------------------------------------------
CREATE TABLE campanha_agendas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    campanha_id UUID NOT NULL REFERENCES campanhas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    versao_id UUID NOT NULL REFERENCES campanha_versoes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    tipo_agenda VARCHAR(15) NOT NULL,
    fuso_horario VARCHAR(80) NOT NULL DEFAULT 'America/Sao_Paulo',
    agendado_para TIMESTAMPTZ(6),
    frequencia VARCHAR(10),
    dia_semana SMALLINT,
    ordinal_mensal VARCHAR(10),
    horario_local VARCHAR(5),
    inicio_vigencia TIMESTAMPTZ(6),
    fim_vigencia TIMESTAMPTZ(6),
    status VARCHAR(15) NOT NULL DEFAULT 'inativa',
    proxima_execucao_em TIMESTAMPTZ(6),
    ultima_execucao_em TIMESTAMPTZ(6),
    pausada_em TIMESTAMPTZ(6),
    cancelada_em TIMESTAMPTZ(6),
    motivo_cancelamento VARCHAR(500),
    criada_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanha_agendas_tipo_agenda_valido
        CHECK (tipo_agenda IN ('unico', 'recorrente')),
    CONSTRAINT campanha_agendas_fuso_iana_valido
        CHECK (
            fuso_horario = 'UTC'
            OR (
                fuso_horario ~ '^[A-Za-z]+(/[A-Za-z0-9_-]+)+$'
                AND fuso_horario !~* '^Etc/GMT[+-]?[0-9]+$'
            )
        ),
    CONSTRAINT campanha_agendas_frequencia_valida
        CHECK (frequencia IS NULL OR frequencia IN ('semanal', 'mensal')),
    CONSTRAINT campanha_agendas_dia_semana_valido
        CHECK (dia_semana IS NULL OR (dia_semana >= 0 AND dia_semana <= 6)),
    CONSTRAINT campanha_agendas_ordinal_mensal_valido
        CHECK (ordinal_mensal IS NULL OR ordinal_mensal IN ('1', '2', '3', '4', '5', 'ultima')),
    CONSTRAINT campanha_agendas_horario_local_valido
        CHECK (horario_local IS NULL OR horario_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    CONSTRAINT campanha_agendas_calendario_consistente
        CHECK (
            (
                tipo_agenda = 'unico'
                AND agendado_para IS NOT NULL
                AND frequencia IS NULL
                AND dia_semana IS NULL
                AND ordinal_mensal IS NULL
                AND horario_local IS NULL
            )
            OR (
                tipo_agenda = 'recorrente'
                AND agendado_para IS NULL
                AND frequencia IS NOT NULL
                AND dia_semana IS NOT NULL
                AND horario_local IS NOT NULL
                AND (
                    (frequencia = 'semanal' AND ordinal_mensal IS NULL)
                    OR (frequencia = 'mensal' AND ordinal_mensal IS NOT NULL)
                )
            )
        ),
    CONSTRAINT campanha_agendas_vigencia_consistente
        CHECK (fim_vigencia IS NULL OR inicio_vigencia IS NULL OR fim_vigencia >= inicio_vigencia),
    CONSTRAINT campanha_agendas_status_valido
        CHECK (status IN ('inativa', 'ativa', 'pausada', 'concluida', 'cancelada')),
    CONSTRAINT campanha_agendas_estado_consistente
        CHECK (
            (status = 'inativa' AND pausada_em IS NULL AND cancelada_em IS NULL)
            OR (status = 'ativa' AND proxima_execucao_em IS NOT NULL AND pausada_em IS NULL AND cancelada_em IS NULL)
            OR (status = 'pausada' AND pausada_em IS NOT NULL AND cancelada_em IS NULL)
            OR (status = 'concluida' AND cancelada_em IS NULL)
            OR (status = 'cancelada' AND cancelada_em IS NOT NULL)
        )
);

-- No máximo 1 agenda vigente (ativa ou pausada) por campanha, garantindo o
-- cancelamento da agenda anterior ao ativar nova revisão (PB-030/#82).
CREATE UNIQUE INDEX campanha_agendas_vigente_unica
    ON campanha_agendas (campanha_id)
    WHERE status IN ('ativa', 'pausada');
CREATE INDEX campanha_agendas_coleta_idx
    ON campanha_agendas (proxima_execucao_em)
    WHERE status = 'ativa';
CREATE INDEX campanha_agendas_campanha_criado_em_idx
    ON campanha_agendas (campanha_id, criado_em DESC);
CREATE INDEX campanha_agendas_versao_idx ON campanha_agendas (versao_id);
CREATE INDEX campanha_agendas_criada_por_idx ON campanha_agendas (criada_por);

CREATE FUNCTION campanha_agendas_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_campanha_id UUID;
    v_congelada_em TIMESTAMPTZ(6);
    v_status VARCHAR(15);
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Agendas de campanha não podem ser excluídas fisicamente.'
            USING ERRCODE = '55000';
    END IF;

    SELECT campanha_id, congelada_em, status
      INTO v_campanha_id, v_congelada_em, v_status
      FROM campanha_versoes
     WHERE id = NEW.versao_id;

    IF FOUND THEN
        IF v_campanha_id IS DISTINCT FROM NEW.campanha_id THEN
            RAISE EXCEPTION 'A versão vinculada à agenda não pertence à campanha informada.'
                USING ERRCODE = '23514', CONSTRAINT = 'campanha_agendas_versao_campanha_compativel';
        END IF;

        IF NEW.status = 'ativa' AND (v_congelada_em IS NULL OR v_status <> 'ativa') THEN
            RAISE EXCEPTION 'Agenda só pode ser ativada para uma versão congelada e ativa.'
                USING ERRCODE = '55000';
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.status IN ('cancelada', 'concluida') THEN
            RAISE EXCEPTION 'Agenda encerrada não pode ser alterada ou reaberta.'
                USING ERRCODE = '55000';
        END IF;

        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.campanha_id IS DISTINCT FROM OLD.campanha_id
           OR NEW.versao_id IS DISTINCT FROM OLD.versao_id
           OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
           OR NEW.criada_por IS DISTINCT FROM OLD.criada_por THEN
            RAISE EXCEPTION 'Campanha, versão e autoria da agenda são imutáveis.'
                USING ERRCODE = '55000';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION campanha_agendas_validar_fuso_catalogo()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.fuso_horario IS DISTINCT FROM OLD.fuso_horario THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_timezone_names WHERE name = NEW.fuso_horario
        ) THEN
            RAISE EXCEPTION 'Fuso horário IANA inválido: %', NEW.fuso_horario
                USING ERRCODE = '22023';
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE TRIGGER campanha_agendas_definir_atualizado_em
    BEFORE UPDATE ON campanha_agendas
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER campanha_agendas_validar_mutacao
    BEFORE INSERT OR UPDATE OR DELETE ON campanha_agendas
    FOR EACH ROW EXECUTE FUNCTION campanha_agendas_validar_mutacao();
CREATE TRIGGER campanha_agendas_validar_fuso_catalogo
    AFTER INSERT OR UPDATE ON campanha_agendas
    FOR EACH ROW EXECUTE FUNCTION campanha_agendas_validar_fuso_catalogo();
CREATE TRIGGER campanha_agendas_sem_truncate
    BEFORE TRUNCATE ON campanha_agendas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE campanha_agendas IS
    'Agendas de envio único e calendário recorrente com fuso horário IANA (PB-063/PB-027/PB-029/PB-030).';

-- ---------------------------------------------------------------------------
-- 6. Ocorrências programadas de envio (PB-063, PB-031/#83, PB-065/#73):
--    garante deduplicação por (agenda_id, agendada_para), suporte a fila
--    SKIP LOCKED e registro formal de saltos por atraso (ignorada_atraso).
-- ---------------------------------------------------------------------------
CREATE TABLE campanha_ocorrencias (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    agenda_id UUID NOT NULL REFERENCES campanha_agendas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    campanha_id UUID NOT NULL REFERENCES campanhas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    versao_id UUID NOT NULL REFERENCES campanha_versoes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    competencia_local VARCHAR(16) NOT NULL,
    agendada_para TIMESTAMPTZ(6) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'agendada',
    executada_em TIMESTAMPTZ(6),
    ignorada_motivo VARCHAR(500),
    lease_ate TIMESTAMPTZ(6),
    tentativas INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT campanha_ocorrencias_agenda_instante_unico
        UNIQUE (agenda_id, agendada_para),
    CONSTRAINT campanha_ocorrencias_competencia_local_valida
        CHECK (competencia_local ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} ([01][0-9]|2[0-3]):[0-5][0-9]$'),
    CONSTRAINT campanha_ocorrencias_status_valido
        CHECK (status IN (
            'agendada', 'processando', 'executada',
            'ignorada_atraso', 'cancelada', 'falhou'
        )),
    CONSTRAINT campanha_ocorrencias_tentativas_nao_negativas
        CHECK (tentativas >= 0),
    CONSTRAINT campanha_ocorrencias_execucao_consistente
        CHECK (status <> 'executada' OR executada_em IS NOT NULL),
    CONSTRAINT campanha_ocorrencias_atraso_motivo_obrigatorio
        CHECK (status <> 'ignorada_atraso' OR (ignorada_motivo IS NOT NULL AND char_length(trim(ignorada_motivo)) > 0))
);

CREATE INDEX campanha_ocorrencias_fila_idx
    ON campanha_ocorrencias (agendada_para)
    WHERE status IN ('agendada', 'processando');
CREATE INDEX campanha_ocorrencias_campanha_agendada_idx
    ON campanha_ocorrencias (campanha_id, agendada_para DESC);
CREATE INDEX campanha_ocorrencias_versao_idx ON campanha_ocorrencias (versao_id);

CREATE FUNCTION campanha_ocorrencias_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    a_campanha_id UUID;
    a_versao_id UUID;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Ocorrências de campanha não podem ser excluídas fisicamente.'
            USING ERRCODE = '55000';
    END IF;

    IF TG_OP = 'INSERT' THEN
        SELECT campanha_id, versao_id
          INTO a_campanha_id, a_versao_id
          FROM campanha_agendas
         WHERE id = NEW.agenda_id;

        IF FOUND AND (
            a_campanha_id IS DISTINCT FROM NEW.campanha_id
            OR a_versao_id IS DISTINCT FROM NEW.versao_id
        ) THEN
            RAISE EXCEPTION 'A ocorrência deve corresponder à mesma campanha e versão da agenda.'
                USING ERRCODE = '23514', CONSTRAINT = 'campanha_ocorrencias_agenda_coerente';
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.status IN ('executada', 'ignorada_atraso', 'cancelada') THEN
            RAISE EXCEPTION 'Ocorrência já finalizada não pode ser alterada.'
                USING ERRCODE = '55000';
        END IF;

        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.agenda_id IS DISTINCT FROM OLD.agenda_id
           OR NEW.campanha_id IS DISTINCT FROM OLD.campanha_id
           OR NEW.versao_id IS DISTINCT FROM OLD.versao_id
           OR NEW.competencia_local IS DISTINCT FROM OLD.competencia_local
           OR NEW.agendada_para IS DISTINCT FROM OLD.agendada_para
           OR NEW.criado_em IS DISTINCT FROM OLD.criado_em THEN
            RAISE EXCEPTION 'Identidade, agenda, versão e horário da ocorrência são imutáveis.'
                USING ERRCODE = '55000';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanha_ocorrencias_definir_atualizado_em
    BEFORE UPDATE ON campanha_ocorrencias
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER campanha_ocorrencias_validar_mutacao
    BEFORE INSERT OR UPDATE OR DELETE ON campanha_ocorrencias
    FOR EACH ROW EXECUTE FUNCTION campanha_ocorrencias_validar_mutacao();
CREATE TRIGGER campanha_ocorrencias_sem_truncate
    BEFORE TRUNCATE ON campanha_ocorrencias
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE campanha_ocorrencias IS
    'Ocorrências programadas de disparo com deduplicação e marcação de saltos por atraso (PB-063/PB-031).';
