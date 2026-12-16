-- Issue #78: criação de campanhas a partir de listas, revisão de destinatários
-- e congelamento do conteúdo/envio em snapshot imutável.
-- Depende de listas_contatos/listas_contatos_vinculos (PB-062/#71), contatos e
-- preferencias_comunicacao (PB-058/#8), usuarios e eventos_auditoria.

-- ---------------------------------------------------------------------------
-- Prévia revisada: vincula o conteúdo exibido ao conjunto de destinatários
-- classificado no momento da revisão. Só pode ser consumida uma vez.
-- ---------------------------------------------------------------------------
CREATE TABLE campanhas_previas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID NOT NULL,
    criada_por UUID NOT NULL,
    hash_conteudo CHAR(64) NOT NULL,
    hash_destinatarios CHAR(64) NOT NULL,
    total_analisado INTEGER NOT NULL,
    total_elegiveis INTEGER NOT NULL,
    total_bloqueados INTEGER NOT NULL,
    -- Congelamento do resumo de bloqueios por motivo apurado na prévia.
    bloqueados_por_motivo JSONB NOT NULL DEFAULT '{}'::jsonb,
    expira_em TIMESTAMPTZ(6) NOT NULL,
    consumida_em TIMESTAMPTZ(6),

    CONSTRAINT campanhas_previas_lista_id_fkey
        FOREIGN KEY (lista_id) REFERENCES listas_contatos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanhas_previas_criada_por_fkey
        FOREIGN KEY (criada_por) REFERENCES usuarios(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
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
CREATE INDEX campanhas_previas_lista_criado_em_idx
    ON campanhas_previas (lista_id, criado_em DESC);
CREATE INDEX campanhas_previas_criada_por_idx ON campanhas_previas (criada_por);

COMMENT ON TABLE campanhas_previas IS
    'Revisão imutável de conteúdo e destinatários usada para confirmar campanhas (issue #78).';
COMMENT ON COLUMN campanhas_previas.hash_destinatarios IS
    'SHA-256 do conjunto integral classificado (contato, nome, e-mail e situação de elegibilidade).';
COMMENT ON COLUMN campanhas_previas.bloqueados_por_motivo IS
    'Resumo imutável de bloqueios por motivo apurado na prévia; a soma equivale a total_bloqueados.';

-- ---------------------------------------------------------------------------
-- Campanha confirmada: conteúdo congelado e vínculo à lista de origem.
-- ---------------------------------------------------------------------------
CREATE TABLE campanhas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lista_id UUID NOT NULL,
    criada_por UUID NOT NULL,
    previa_id UUID NOT NULL,
    assunto VARCHAR(180) NOT NULL,
    corpo TEXT NOT NULL,
    status VARCHAR(15) NOT NULL DEFAULT 'confirmada',
    confirmada_em TIMESTAMPTZ(6) NOT NULL,
    snapshot_hash CHAR(64) NOT NULL,
    total_analisado INTEGER NOT NULL,
    total_elegiveis INTEGER NOT NULL,
    total_bloqueados INTEGER NOT NULL,
    -- Mesmo resumo da prévia, congelado junto com o restante do snapshot.
    bloqueados_por_motivo JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT campanhas_previa_unica UNIQUE (previa_id),
    CONSTRAINT campanhas_lista_id_fkey
        FOREIGN KEY (lista_id) REFERENCES listas_contatos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanhas_criada_por_fkey
        FOREIGN KEY (criada_por) REFERENCES usuarios(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanhas_previa_id_fkey
        FOREIGN KEY (previa_id) REFERENCES campanhas_previas(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanhas_assunto_nao_vazio
        CHECK (length(trim(assunto)) > 0),
    CONSTRAINT campanhas_corpo_nao_vazio
        CHECK (length(trim(corpo)) > 0),
    CONSTRAINT campanhas_status_valido
        CHECK (status IN ('confirmada', 'processando', 'enviada', 'falha', 'cancelada')),
    CONSTRAINT campanhas_snapshot_hash_valido
        CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT campanhas_totais_nao_negativos
        CHECK (total_analisado >= 0 AND total_elegiveis >= 0 AND total_bloqueados >= 0),
    CONSTRAINT campanhas_totais_consistentes
        CHECK (total_analisado = total_elegiveis + total_bloqueados),
    CONSTRAINT campanhas_possui_destinatarios
        CHECK (total_elegiveis > 0),
    CONSTRAINT campanhas_confirmacao_valida
        CHECK (confirmada_em >= criado_em)
);

CREATE INDEX campanhas_lista_criado_em_idx ON campanhas (lista_id, criado_em DESC);
CREATE INDEX campanhas_criada_por_idx ON campanhas (criada_por);
CREATE INDEX campanhas_status_criado_em_idx ON campanhas (status, criado_em DESC);

COMMENT ON TABLE campanhas IS
    'Campanha confirmada com conteúdo e conjunto de destinatários congelados (issue #78).';
COMMENT ON COLUMN campanhas.snapshot_hash IS
    'SHA-256 combinado do conteúdo e do conjunto integral classificado no momento da confirmação.';
COMMENT ON COLUMN campanhas.bloqueados_por_motivo IS
    'Resumo por motivo congelado no snapshot; a soma equivale a total_bloqueados.';

-- ---------------------------------------------------------------------------
-- Snapshot de destinatários elegíveis. Endereço e nome usados no envio ficam
-- congelados; apenas status/motivo operacionais podem mudar depois.
-- ---------------------------------------------------------------------------
CREATE TABLE campanha_destinatarios (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    campanha_id UUID NOT NULL,
    contato_id UUID NOT NULL,
    email_snapshot VARCHAR(254) NOT NULL,
    nome_snapshot VARCHAR(180) NOT NULL,
    status VARCHAR(25) NOT NULL DEFAULT 'pendente',
    motivo_bloqueio VARCHAR(40),

    CONSTRAINT campanha_destinatarios_campanha_contato_unico
        UNIQUE (campanha_id, contato_id),
    CONSTRAINT campanha_destinatarios_campanha_id_fkey
        FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanha_destinatarios_contato_id_fkey
        FOREIGN KEY (contato_id) REFERENCES contatos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT campanha_destinatarios_nome_nao_vazio
        CHECK (length(trim(nome_snapshot)) > 0),
    CONSTRAINT campanha_destinatarios_email_valido
        CHECK (email_snapshot ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    CONSTRAINT campanha_destinatarios_status_valido
        CHECK (status IN ('pendente', 'enviado', 'bloqueado_opt_out', 'falha')),
    CONSTRAINT campanha_destinatarios_opt_out_explicito
        CHECK (status <> 'bloqueado_opt_out' OR motivo_bloqueio = 'opt_out')
);

CREATE INDEX campanha_destinatarios_campanha_status_idx
    ON campanha_destinatarios (campanha_id, status);
CREATE INDEX campanha_destinatarios_contato_idx
    ON campanha_destinatarios (contato_id);

CREATE TRIGGER campanha_destinatarios_definir_atualizado_em
    BEFORE UPDATE ON campanha_destinatarios
    FOR EACH ROW
    EXECUTE FUNCTION definir_atualizado_em();

COMMENT ON TABLE campanha_destinatarios IS
    'Snapshot imutável dos destinatários elegíveis confirmados; endereço e nome não são recalculados da lista.';
COMMENT ON COLUMN campanha_destinatarios.status IS
    'Estado operacional: pendente, enviado, bloqueado_opt_out (supressão final) ou falha.';

-- ---------------------------------------------------------------------------
-- Resumo de bloqueios por motivo: objeto JSONB de inteiros não negativos cuja
-- soma deve ser igual a total_bloqueados nas prévias e nas campanhas.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- Imutabilidade
-- ---------------------------------------------------------------------------
-- A prévia só pode ser consumida uma vez; conteúdo/hashes/totais não mudam.
CREATE FUNCTION campanhas_previas_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Prévias de campanha não podem ser excluídas.' USING ERRCODE = '55000';
    END IF;

    IF OLD.consumida_em IS NOT NULL
       OR NEW.consumida_em IS NULL
       OR (to_jsonb(NEW) - 'consumida_em') IS DISTINCT FROM (to_jsonb(OLD) - 'consumida_em') THEN
        RAISE EXCEPTION 'Somente consumir uma prévia ainda não utilizada é permitido.' USING ERRCODE = '55000';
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

-- Conteúdo, origem, autores, hashes e totais são congelados; só o status
-- operacional pode avançar após a confirmação.
CREATE FUNCTION campanhas_proteger_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Campanhas confirmadas não podem ser excluídas.' USING ERRCODE = '55000';
    END IF;

    IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
        RAISE EXCEPTION 'Conteúdo e totais da campanha confirmada são imutáveis.' USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanhas_proteger_snapshot
    BEFORE UPDATE OR DELETE ON campanhas
    FOR EACH ROW EXECUTE FUNCTION campanhas_proteger_snapshot();
CREATE TRIGGER campanhas_sem_truncate
    BEFORE TRUNCATE ON campanhas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

-- O snapshot de destinatários não pode ser removido nem ter contato/e-mail/nome
-- alterados. Somente status, motivo e atualizado_em são operacionais.
CREATE FUNCTION campanha_destinatarios_proteger_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Destinatários do snapshot não podem ser excluídos.' USING ERRCODE = '55000';
    END IF;

    IF (to_jsonb(NEW) - 'status' - 'motivo_bloqueio' - 'atualizado_em')
       IS DISTINCT FROM
       (to_jsonb(OLD) - 'status' - 'motivo_bloqueio' - 'atualizado_em') THEN
        RAISE EXCEPTION 'Contato, e-mail e nome do snapshot são imutáveis.' USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER campanha_destinatarios_proteger_snapshot
    BEFORE UPDATE OR DELETE ON campanha_destinatarios
    FOR EACH ROW EXECUTE FUNCTION campanha_destinatarios_proteger_snapshot();
CREATE TRIGGER campanha_destinatarios_sem_truncate
    BEFORE TRUNCATE ON campanha_destinatarios
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();
