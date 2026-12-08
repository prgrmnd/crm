-- PB-021 / Issue #48: competências recorrentes agendadas e apoio à inativação por suspensão.
-- Depende de planos_adesao e suspensoes_plano (PB-060).

CREATE TABLE competencias_recorrentes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    plano_adesao_id UUID NOT NULL REFERENCES planos_adesao(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Primeiro dia do mês da competência (YYYY-MM-01).
    competencia DATE NOT NULL,
    vencimento_em DATE NOT NULL,
    valor NUMERIC(14,2) NOT NULL CHECK (valor > 0),
    -- agendada: prevista/aguardando cobrança; inativada_suspensao: desativada por suspensão temporal.
    -- paga/parcialmente_paga/cancelada preservam histórico financeiro.
    situacao VARCHAR(24) NOT NULL CHECK (
        situacao IN ('agendada', 'paga', 'parcialmente_paga', 'cancelada', 'inativada_suspensao')
    ),
    suspensao_plano_id UUID REFERENCES suspensoes_plano(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    inativada_em TIMESTAMPTZ(6),
    CONSTRAINT competencias_recorrentes_competencia_mes CHECK (EXTRACT(DAY FROM competencia) = 1),
    CONSTRAINT competencias_recorrentes_vencimento_no_mes CHECK (
        date_trunc('month', vencimento_em)::date = competencia
    ),
    CONSTRAINT competencias_recorrentes_inativacao_coerente CHECK (
        (situacao = 'inativada_suspensao' AND suspensao_plano_id IS NOT NULL AND inativada_em IS NOT NULL)
        OR (situacao <> 'inativada_suspensao' AND suspensao_plano_id IS NULL AND inativada_em IS NULL)
    ),
    CONSTRAINT competencias_recorrentes_plano_competencia_unica UNIQUE (plano_adesao_id, competencia)
);

CREATE INDEX competencias_recorrentes_plano_situacao_vencimento_idx
    ON competencias_recorrentes (plano_adesao_id, situacao, vencimento_em);

CREATE INDEX competencias_recorrentes_suspensao_idx
    ON competencias_recorrentes (suspensao_plano_id);

CREATE FUNCTION competencias_recorrentes_atualizar_timestamp() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    NEW.atualizado_em := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER competencias_recorrentes_atualizado_em
    BEFORE UPDATE ON competencias_recorrentes
    FOR EACH ROW EXECUTE FUNCTION competencias_recorrentes_atualizar_timestamp();

-- Preserva histórico financeiro: competências pagas/parciais não podem ser inativadas por suspensão.
CREATE FUNCTION competencias_recorrentes_proteger_historico() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    -- Competência paga é histórica: nenhuma transição de situação é permitida.
    IF OLD.situacao = 'paga' AND NEW.situacao <> OLD.situacao THEN
        RAISE EXCEPTION 'Competência paga não pode ter a situação alterada.'
            USING ERRCODE = '23514', CONSTRAINT = 'competencias_recorrentes_historico_preservado';
    END IF;
    -- Competência parcial só pode evoluir para paga (quitação legítima).
    -- Suspensão, cancelamento e regressão para agendada continuam bloqueados.
    IF OLD.situacao = 'parcialmente_paga'
        AND NEW.situacao NOT IN ('parcialmente_paga', 'paga') THEN
        RAISE EXCEPTION 'Competência parcial só pode ser alterada para paga.'
            USING ERRCODE = '23514', CONSTRAINT = 'competencias_recorrentes_historico_preservado';
    END IF;
    IF OLD.situacao IN ('paga', 'parcialmente_paga')
        AND (NEW.valor <> OLD.valor OR NEW.competencia <> OLD.competencia OR NEW.vencimento_em <> OLD.vencimento_em OR NEW.plano_adesao_id <> OLD.plano_adesao_id) THEN
        RAISE EXCEPTION 'Competência paga/parcial não pode ter dados financeiros alterados.'
            USING ERRCODE = '23514', CONSTRAINT = 'competencias_recorrentes_historico_preservado';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER competencias_recorrentes_proteger_historico
    BEFORE UPDATE ON competencias_recorrentes
    FOR EACH ROW EXECUTE FUNCTION competencias_recorrentes_proteger_historico();

COMMENT ON TABLE competencias_recorrentes IS
    'Competências/cobranças recorrentes por adesão. A inativação por suspensão afeta apenas linhas agendadas contidas no período.';
COMMENT ON COLUMN competencias_recorrentes.situacao IS
    'agendada|paga|parcialmente_paga|cancelada|inativada_suspensao. Apenas agendada é inativada por suspensão temporal.';
