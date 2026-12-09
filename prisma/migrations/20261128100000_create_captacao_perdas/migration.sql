-- PB-059: histórico de etapas de captação e episódios de perda.
-- Depende de contatos (PB-057), etapas_captacao/etapas_perda/motivos_perda (PB-055) e usuarios (PB-052).

-- ---------------------------------------------------------------------------
-- Histórico de movimentações de etapa de captação (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE contatos_etapas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    contato_id UUID NOT NULL REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- NULL apenas no primeiro registro do contato.
    etapa_anterior_id UUID REFERENCES etapas_captacao(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    etapa_id UUID NOT NULL REFERENCES etapas_captacao(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    usuario_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    anotacoes VARCHAR(1500),
    data_movimentacao TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT contatos_etapas_anotacoes_nao_vazias
        CHECK (anotacoes IS NULL OR length(trim(anotacoes)) > 0),
    CONSTRAINT contatos_etapas_etapa_muda
        CHECK (etapa_anterior_id IS NULL OR etapa_anterior_id <> etapa_id)
);

CREATE INDEX contatos_etapas_contato_movimentacao_idx
    ON contatos_etapas (contato_id, data_movimentacao);
CREATE INDEX contatos_etapas_etapa_idx
    ON contatos_etapas (etapa_id);
CREATE INDEX contatos_etapas_etapa_anterior_idx
    ON contatos_etapas (etapa_anterior_id);
CREATE INDEX contatos_etapas_usuario_idx
    ON contatos_etapas (usuario_id);

COMMENT ON TABLE contatos_etapas IS
    'Histórico imutável de etapas de captação. A etapa atual continua em contatos.etapa_captacao_id.';

-- Reaproveita a função de imutabilidade criada na PB-058.
CREATE TRIGGER contatos_etapas_sem_update_delete
    BEFORE UPDATE OR DELETE ON contatos_etapas
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER contatos_etapas_sem_truncate
    BEFORE TRUNCATE ON contatos_etapas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

-- ---------------------------------------------------------------------------
-- Episódios de perda (um contato pode ter vários, mas só um aberto por vez)
-- ---------------------------------------------------------------------------
CREATE TABLE episodios_perda (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    contato_id UUID NOT NULL REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    motivo_perda_id UUID NOT NULL REFERENCES motivos_perda(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Etapa de perda atual (pode evoluir enquanto o episódio estiver aberto).
    etapa_perda_id UUID NOT NULL REFERENCES etapas_perda(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Última etapa de captação antes da saída; preservada para o funil de perdas.
    etapa_captacao_saida_id UUID NOT NULL REFERENCES etapas_captacao(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    usuario_registro_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    data_saida DATE NOT NULL,
    data_retomada DATE,
    observacao VARCHAR(2000),
    -- Preenchido quando o contato retorna à cadência. NULL = episódio aberto.
    encerrado_em TIMESTAMPTZ(6),
    CONSTRAINT episodios_perda_retomada_valida
        CHECK (data_retomada IS NULL OR data_retomada >= data_saida),
    CONSTRAINT episodios_perda_observacao_nao_vazia
        CHECK (observacao IS NULL OR length(trim(observacao)) > 0),
    CONSTRAINT episodios_perda_encerramento_valido
        CHECK (encerrado_em IS NULL OR encerrado_em >= criado_em)
);

-- No máximo um episódio aberto por contato (inclusive em transações concorrentes).
CREATE UNIQUE INDEX episodios_perda_um_aberto_por_contato
    ON episodios_perda (contato_id)
    WHERE encerrado_em IS NULL;

CREATE INDEX episodios_perda_contato_criado_em_idx
    ON episodios_perda (contato_id, criado_em);
CREATE INDEX episodios_perda_motivo_idx
    ON episodios_perda (motivo_perda_id);
CREATE INDEX episodios_perda_etapa_perda_idx
    ON episodios_perda (etapa_perda_id);
CREATE INDEX episodios_perda_etapa_captacao_saida_idx
    ON episodios_perda (etapa_captacao_saida_id);
CREATE INDEX episodios_perda_usuario_registro_idx
    ON episodios_perda (usuario_registro_id);

COMMENT ON TABLE episodios_perda IS
    'Episódios de saída da cadência. Após encerrado, o registro é imutável.';

-- Regras que dependem de outras tabelas (CHECK não pode referenciá-las).
CREATE FUNCTION episodios_perda_validar()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    exige_observacao BOOLEAN;
    exige_agendamento BOOLEAN;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.encerrado_em IS NOT NULL THEN
            RAISE EXCEPTION 'Um episódio de perda nasce aberto.'
                USING ERRCODE = '23514', CONSTRAINT = 'episodios_perda_nasce_aberto';
        END IF;
        IF NEW.data_saida > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date THEN
            RAISE EXCEPTION 'A data de saída não pode ser futura.'
                USING ERRCODE = '23514', CONSTRAINT = 'episodios_perda_data_saida_nao_futura';
        END IF;
    ELSE
        IF OLD.encerrado_em IS NOT NULL THEN
            RAISE EXCEPTION 'Episódio de perda encerrado não pode ser alterado.'
                USING ERRCODE = '55000';
        END IF;
        IF (NEW.contato_id, NEW.motivo_perda_id, NEW.etapa_captacao_saida_id,
            NEW.usuario_registro_id, NEW.data_saida, NEW.criado_em)
           IS DISTINCT FROM
           (OLD.contato_id, OLD.motivo_perda_id, OLD.etapa_captacao_saida_id,
            OLD.usuario_registro_id, OLD.data_saida, OLD.criado_em) THEN
            RAISE EXCEPTION 'Contato, motivo, etapa de saída, autor e data de saída são imutáveis.'
                USING ERRCODE = '55000';
        END IF;
        NEW.atualizado_em := CURRENT_TIMESTAMP;
    END IF;

    SELECT m.exige_observacao INTO exige_observacao
        FROM motivos_perda m WHERE m.id = NEW.motivo_perda_id;
    IF exige_observacao AND NEW.observacao IS NULL THEN
        RAISE EXCEPTION 'O motivo exige observação.'
            USING ERRCODE = '23514', CONSTRAINT = 'episodios_perda_observacao_obrigatoria';
    END IF;

    SELECT e.exige_agendamento INTO exige_agendamento
        FROM etapas_perda e WHERE e.id = NEW.etapa_perda_id;
    IF exige_agendamento AND NEW.data_retomada IS NULL THEN
        RAISE EXCEPTION 'A etapa de retomada agendada exige data de retomada.'
            USING ERRCODE = '23514', CONSTRAINT = 'episodios_perda_agendamento_obrigatorio';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER episodios_perda_validar
    BEFORE INSERT OR UPDATE ON episodios_perda
    FOR EACH ROW EXECUTE FUNCTION episodios_perda_validar();

-- Histórico: nenhum episódio é apagado, e TRUNCATE é bloqueado.
CREATE TRIGGER episodios_perda_sem_delete
    BEFORE DELETE ON episodios_perda
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER episodios_perda_sem_truncate
    BEFORE TRUNCATE ON episodios_perda
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();