-- PB-065 (Issue #73): Hub Central de Envios, trilha de tentativas e webhooks idempotentes.
-- Depende de contatos (PB-057/#7), preferencias_comunicacao (PB-058/#8),
-- eventos_auditoria (PB-070), eventos_dominio (PB-068), recibos (PB-061),
-- campanhas / campanha_versoes / campanha_destinatarios / campanha_ocorrencias (PB-063/#72)
-- e das funções utilitárias definir_atualizado_em(), historico_bloquear_mutacao()
-- e eventos_auditoria_contem_dado_sensivel().

-- ---------------------------------------------------------------------------
-- 1. Tabela unificada de envios (PB-065):
--    consolida envios de campanhas, automações, recibos, transacionais e
--    manuais, com máquina de estados protegida e índices de auditoria.
-- ---------------------------------------------------------------------------
CREATE TABLE envios (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    origem_tipo VARCHAR(30) NOT NULL,
    canal VARCHAR(15) NOT NULL DEFAULT 'email',
    contato_id UUID REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    campanha_id UUID REFERENCES campanhas(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    versao_id UUID REFERENCES campanha_versoes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    ocorrencia_id UUID REFERENCES campanha_ocorrencias(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    campanha_destinatario_id UUID REFERENCES campanha_destinatarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    recibo_id UUID REFERENCES recibos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    evento_dominio_id UUID REFERENCES eventos_dominio(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    solicitado_por UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    email_destino VARCHAR(254) NOT NULL,
    nome_destino VARCHAR(180),
    assunto VARCHAR(180) NOT NULL,
    hash_conteudo CHAR(64),
    estado VARCHAR(20) NOT NULL DEFAULT 'pendente',
    provedor VARCHAR(40),
    mensagem_provedor_id VARCHAR(255),
    chave_idempotencia VARCHAR(200),
    motivo_bloqueio VARCHAR(60),
    motivo_falha VARCHAR(1000),
    codigo_erro_provedor VARCHAR(80),
    total_tentativas INTEGER NOT NULL DEFAULT 0,
    aceito_em TIMESTAMPTZ(6),
    entregue_em TIMESTAMPTZ(6),
    bloqueado_em TIMESTAMPTZ(6),
    falhou_em TIMESTAMPTZ(6),
    ultima_tentativa_em TIMESTAMPTZ(6),
    CONSTRAINT envios_origem_tipo_valido
        CHECK (origem_tipo IN ('campanha', 'automacao', 'recibo', 'transacional', 'manual')),
    CONSTRAINT envios_canal_valido
        CHECK (canal IN ('email')),
    CONSTRAINT envios_email_destino_valido
        CHECK (email_destino ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    CONSTRAINT envios_nome_destino_nao_vazio
        CHECK (nome_destino IS NULL OR char_length(trim(nome_destino)) > 0),
    CONSTRAINT envios_assunto_nao_vazio
        CHECK (char_length(trim(assunto)) > 0),
    CONSTRAINT envios_hash_conteudo_valido
        CHECK (hash_conteudo IS NULL OR hash_conteudo ~ '^[0-9a-f]{64}$'),
    CONSTRAINT envios_estado_valido
        CHECK (estado IN ('pendente', 'aceito', 'entregue', 'bloqueado', 'falha')),
    CONSTRAINT envios_provedor_nao_vazio
        CHECK (provedor IS NULL OR char_length(trim(provedor)) > 0),
    CONSTRAINT envios_mensagem_provedor_nao_vazia
        CHECK (mensagem_provedor_id IS NULL OR char_length(trim(mensagem_provedor_id)) > 0),
    CONSTRAINT envios_chave_idempotencia_nao_vazia
        CHECK (chave_idempotencia IS NULL OR char_length(trim(chave_idempotencia)) > 0),
    CONSTRAINT envios_chave_idempotencia_unica
        UNIQUE (chave_idempotencia),
    CONSTRAINT envios_total_tentativas_nao_negativo
        CHECK (total_tentativas >= 0),
    CONSTRAINT envios_origem_consistente
        CHECK (
            (origem_tipo <> 'campanha' OR campanha_id IS NOT NULL)
            AND (origem_tipo <> 'recibo' OR recibo_id IS NOT NULL)
        ),
    CONSTRAINT envios_estado_consistente
        CHECK (
            (
                estado = 'pendente'
                AND aceito_em IS NULL
                AND entregue_em IS NULL
                AND bloqueado_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                estado = 'aceito'
                AND aceito_em IS NOT NULL
                AND provedor IS NOT NULL
                AND mensagem_provedor_id IS NOT NULL
                AND entregue_em IS NULL
                AND bloqueado_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                estado = 'entregue'
                AND aceito_em IS NOT NULL
                AND entregue_em IS NOT NULL
                AND entregue_em >= aceito_em
                AND provedor IS NOT NULL
                AND mensagem_provedor_id IS NOT NULL
                AND bloqueado_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                estado = 'bloqueado'
                AND bloqueado_em IS NOT NULL
                AND motivo_bloqueio IS NOT NULL
                AND char_length(trim(motivo_bloqueio)) > 0
                AND aceito_em IS NULL
                AND entregue_em IS NULL
                AND falhou_em IS NULL
            )
            OR (
                estado = 'falha'
                AND falhou_em IS NOT NULL
                AND motivo_falha IS NOT NULL
                AND char_length(trim(motivo_falha)) > 0
                AND entregue_em IS NULL
                AND bloqueado_em IS NULL
            )
        )
);

-- Correlação unívoca com o identificador da mensagem no provedor externo.
CREATE UNIQUE INDEX envios_provedor_mensagem_unica
    ON envios (provedor, mensagem_provedor_id)
    WHERE provedor IS NOT NULL AND mensagem_provedor_id IS NOT NULL;

-- Índices para histórico consolidado de envios.
CREATE INDEX envios_historico_consolidado_idx
    ON envios (criado_em DESC, id DESC);
CREATE INDEX envios_estado_criado_em_idx
    ON envios (estado, criado_em DESC);
CREATE INDEX envios_origem_criado_em_idx
    ON envios (origem_tipo, criado_em DESC);

-- Índices para auditoria por destinatário (contato e e-mail normalizado).
CREATE INDEX envios_contato_auditoria_idx
    ON envios (contato_id, criado_em DESC);
CREATE INDEX envios_email_destino_auditoria_idx
    ON envios (email_destino, criado_em DESC);

-- Índices de contexto e chaves estrangeiras.
CREATE INDEX envios_campanha_criado_em_idx
    ON envios (campanha_id, criado_em DESC);
CREATE INDEX envios_ocorrencia_estado_idx
    ON envios (ocorrencia_id, estado);
CREATE INDEX envios_versao_idx ON envios (versao_id);
CREATE INDEX envios_campanha_destinatario_idx ON envios (campanha_destinatario_id);
CREATE INDEX envios_recibo_idx ON envios (recibo_id);
CREATE INDEX envios_evento_dominio_idx ON envios (evento_dominio_id);
CREATE INDEX envios_solicitado_por_idx ON envios (solicitado_por);

CREATE FUNCTION envios_preparar_e_validar()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_campanha_id UUID;
    v_versao_id UUID;
BEGIN
    NEW.email_destino := lower(trim(NEW.email_destino));
    NEW.provedor := nullif(lower(trim(NEW.provedor)), '');
    NEW.mensagem_provedor_id := nullif(trim(NEW.mensagem_provedor_id), '');
    NEW.chave_idempotencia := nullif(trim(NEW.chave_idempotencia), '');
    NEW.motivo_bloqueio := nullif(trim(NEW.motivo_bloqueio), '');
    NEW.motivo_falha := nullif(trim(NEW.motivo_falha), '');
    NEW.codigo_erro_provedor := nullif(trim(NEW.codigo_erro_provedor), '');

    IF TG_OP = 'INSERT' THEN
        IF NEW.versao_id IS NOT NULL THEN
            SELECT campanha_id INTO v_campanha_id
              FROM campanha_versoes
             WHERE id = NEW.versao_id;
            IF FOUND AND v_campanha_id IS DISTINCT FROM NEW.campanha_id THEN
                RAISE EXCEPTION 'A versão informada no envio não pertence à campanha vinculada.'
                    USING ERRCODE = '23514', CONSTRAINT = 'envios_versao_campanha_compativel';
            END IF;
        END IF;

        IF NEW.ocorrencia_id IS NOT NULL THEN
            SELECT campanha_id, versao_id INTO v_campanha_id, v_versao_id
              FROM campanha_ocorrencias
             WHERE id = NEW.ocorrencia_id;
            IF FOUND AND (
                v_campanha_id IS DISTINCT FROM NEW.campanha_id
                OR (NEW.versao_id IS NOT NULL AND v_versao_id IS DISTINCT FROM NEW.versao_id)
            ) THEN
                RAISE EXCEPTION 'A ocorrência informada no envio é incompatível com a campanha ou versão.'
                    USING ERRCODE = '23514', CONSTRAINT = 'envios_ocorrencia_campanha_compativel';
            END IF;
        END IF;

        IF NEW.campanha_destinatario_id IS NOT NULL THEN
            SELECT campanha_id, versao_id INTO v_campanha_id, v_versao_id
              FROM campanha_destinatarios
             WHERE id = NEW.campanha_destinatario_id;
            IF FOUND AND (
                v_campanha_id IS DISTINCT FROM NEW.campanha_id
                OR (NEW.versao_id IS NOT NULL AND v_versao_id IS NOT NULL AND v_versao_id IS DISTINCT FROM NEW.versao_id)
            ) THEN
                RAISE EXCEPTION 'O destinatário nominal informado não pertence à campanha ou versão do envio.'
                    USING ERRCODE = '23514', CONSTRAINT = 'envios_destinatario_campanha_compativel';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION envios_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Registros do hub de envios não podem ser excluídos fisicamente.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.origem_tipo IS DISTINCT FROM OLD.origem_tipo
       OR NEW.canal IS DISTINCT FROM OLD.canal
       OR NEW.contato_id IS DISTINCT FROM OLD.contato_id
       OR NEW.campanha_id IS DISTINCT FROM OLD.campanha_id
       OR NEW.versao_id IS DISTINCT FROM OLD.versao_id
       OR NEW.ocorrencia_id IS DISTINCT FROM OLD.ocorrencia_id
       OR NEW.campanha_destinatario_id IS DISTINCT FROM OLD.campanha_destinatario_id
       OR NEW.recibo_id IS DISTINCT FROM OLD.recibo_id
       OR NEW.evento_dominio_id IS DISTINCT FROM OLD.evento_dominio_id
       OR NEW.solicitado_por IS DISTINCT FROM OLD.solicitado_por
       OR NEW.email_destino IS DISTINCT FROM OLD.email_destino
       OR NEW.nome_destino IS DISTINCT FROM OLD.nome_destino
       OR NEW.assunto IS DISTINCT FROM OLD.assunto
       OR NEW.hash_conteudo IS DISTINCT FROM OLD.hash_conteudo
       OR NEW.chave_idempotencia IS DISTINCT FROM OLD.chave_idempotencia THEN
        RAISE EXCEPTION 'Identidade, origem, destinatário, conteúdo e chave de idempotência do envio são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.total_tentativas < OLD.total_tentativas THEN
        RAISE EXCEPTION 'O contador de tentativas do envio não pode ser reduzido.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.aceito_em IS NOT NULL AND (
        NEW.aceito_em IS DISTINCT FROM OLD.aceito_em
        OR NEW.provedor IS DISTINCT FROM OLD.provedor
        OR NEW.mensagem_provedor_id IS DISTINCT FROM OLD.mensagem_provedor_id
    ) THEN
        RAISE EXCEPTION 'Dados de aceite do provedor são imutáveis após o envio ser aceito.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.estado IN ('entregue', 'bloqueado', 'falha') THEN
        IF (to_jsonb(NEW) - 'atualizado_em') IS DISTINCT FROM (to_jsonb(OLD) - 'atualizado_em') THEN
            RAISE EXCEPTION 'Envio em estado final (%) não pode ser alterado.', OLD.estado
                USING ERRCODE = '55000';
        END IF;
    ELSIF NEW.estado IS DISTINCT FROM OLD.estado THEN
        IF OLD.estado = 'pendente' AND NEW.estado NOT IN ('aceito', 'bloqueado', 'falha') THEN
            RAISE EXCEPTION 'Transição de estado inválida para envio: % -> %.', OLD.estado, NEW.estado
                USING ERRCODE = '55000';
        ELSIF OLD.estado = 'aceito' AND NEW.estado NOT IN ('entregue', 'falha') THEN
            RAISE EXCEPTION 'Transição de estado inválida para envio: % -> %.', OLD.estado, NEW.estado
                USING ERRCODE = '55000';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER envios_definir_atualizado_em
    BEFORE UPDATE ON envios
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER envios_preparar_e_validar
    BEFORE INSERT OR UPDATE ON envios
    FOR EACH ROW EXECUTE FUNCTION envios_preparar_e_validar();
CREATE TRIGGER envios_validar_mutacao
    BEFORE UPDATE OR DELETE ON envios
    FOR EACH ROW EXECUTE FUNCTION envios_validar_mutacao();
CREATE TRIGGER envios_sem_truncate
    BEFORE TRUNCATE ON envios
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE envios IS
    'Hub central unificado de envios do CRM (campanhas, automações, recibos e transacionais) com máquina de estados e auditoria (PB-065).';

-- ---------------------------------------------------------------------------
-- 2. Trilha append-only de tentativas de envio (PB-065):
--    registra cada avaliação ou submissão ao provedor com ordem sequencial.
-- ---------------------------------------------------------------------------
CREATE TABLE envio_tentativas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    envio_id UUID NOT NULL REFERENCES envios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    numero_tentativa INTEGER NOT NULL,
    resultado VARCHAR(20) NOT NULL,
    provedor VARCHAR(40),
    mensagem_provedor_id VARCHAR(255),
    codigo_erro VARCHAR(80),
    detalhe VARCHAR(1000),
    metadados JSONB NOT NULL DEFAULT '{}'::jsonb,
    duracao_ms INTEGER,
    proxima_tentativa_em TIMESTAMPTZ(6),
    CONSTRAINT envio_tentativas_envio_numero_unico
        UNIQUE (envio_id, numero_tentativa),
    CONSTRAINT envio_tentativas_numero_positivo
        CHECK (numero_tentativa > 0),
    CONSTRAINT envio_tentativas_resultado_valido
        CHECK (resultado IN ('aceito', 'bloqueado', 'falha_transitoria', 'falha')),
    CONSTRAINT envio_tentativas_provedor_nao_vazio
        CHECK (provedor IS NULL OR char_length(trim(provedor)) > 0),
    CONSTRAINT envio_tentativas_mensagem_provedor_nao_vazia
        CHECK (mensagem_provedor_id IS NULL OR char_length(trim(mensagem_provedor_id)) > 0),
    CONSTRAINT envio_tentativas_metadados_objeto
        CHECK (jsonb_typeof(metadados) = 'object'),
    CONSTRAINT envio_tentativas_metadados_sanitizados
        CHECK (NOT eventos_auditoria_contem_dado_sensivel(metadados)),
    CONSTRAINT envio_tentativas_duracao_nao_negativa
        CHECK (duracao_ms IS NULL OR duracao_ms >= 0)
);

CREATE INDEX envio_tentativas_resultado_criado_em_idx
    ON envio_tentativas (resultado, criado_em DESC);

CREATE FUNCTION envio_tentativas_preparar_insercao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_estado VARCHAR(20);
    v_total_tentativas INTEGER;
BEGIN
    NEW.provedor := nullif(lower(trim(NEW.provedor)), '');
    NEW.mensagem_provedor_id := nullif(trim(NEW.mensagem_provedor_id), '');
    NEW.codigo_erro := nullif(trim(NEW.codigo_erro), '');
    NEW.detalhe := nullif(trim(NEW.detalhe), '');

    SELECT estado, total_tentativas
      INTO v_estado, v_total_tentativas
      FROM envios
     WHERE id = NEW.envio_id
     FOR UPDATE;

    IF FOUND THEN
        IF v_estado IN ('entregue', 'bloqueado', 'falha') THEN
            RAISE EXCEPTION 'Não é permitido registrar nova tentativa para envio em estado final (%).', v_estado
                USING ERRCODE = '55000';
        END IF;

        IF NEW.numero_tentativa <> v_total_tentativas + 1 THEN
            RAISE EXCEPTION 'Número da tentativa (%) deve ser sequencial (%).',
                NEW.numero_tentativa, v_total_tentativas + 1
                USING ERRCODE = '23514', CONSTRAINT = 'envio_tentativas_numero_sequencial';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION envio_tentativas_sincronizar_envio()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE envios
       SET total_tentativas = NEW.numero_tentativa,
           ultima_tentativa_em = NEW.criado_em
     WHERE id = NEW.envio_id;

    RETURN NULL;
END;
$$;

CREATE TRIGGER envio_tentativas_preparar_insercao
    BEFORE INSERT ON envio_tentativas
    FOR EACH ROW EXECUTE FUNCTION envio_tentativas_preparar_insercao();
CREATE TRIGGER envio_tentativas_sincronizar_envio
    AFTER INSERT ON envio_tentativas
    FOR EACH ROW EXECUTE FUNCTION envio_tentativas_sincronizar_envio();
CREATE TRIGGER envio_tentativas_sem_update_delete
    BEFORE UPDATE OR DELETE ON envio_tentativas
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER envio_tentativas_sem_truncate
    BEFORE TRUNCATE ON envio_tentativas
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE envio_tentativas IS
    'Trilha imutável (append-only) de tentativas de disparo por envio (PB-065).';

-- ---------------------------------------------------------------------------
-- 3. Webhooks de e-mail com deduplicação idempotente (PB-065):
--    garante processamento idempotente via (provedor, chave_deduplicacao) e
--    rastreabilidade completa de eventos assíncronos de entrega/bounce.
-- ---------------------------------------------------------------------------
CREATE TABLE envio_webhooks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    atualizado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    provedor VARCHAR(40) NOT NULL,
    chave_deduplicacao VARCHAR(255) NOT NULL,
    evento_provedor_id VARCHAR(255),
    tipo_evento VARCHAR(80) NOT NULL,
    estado_mapeado VARCHAR(20),
    envio_id UUID REFERENCES envios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    mensagem_provedor_id VARCHAR(255),
    email_destinatario VARCHAR(254),
    ocorrido_em TIMESTAMPTZ(6),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    situacao_processamento VARCHAR(20) NOT NULL DEFAULT 'recebido',
    processado_em TIMESTAMPTZ(6),
    erro_processamento VARCHAR(1000),
    CONSTRAINT envio_webhooks_chave_deduplicacao_unica
        UNIQUE (provedor, chave_deduplicacao),
    CONSTRAINT envio_webhooks_provedor_nao_vazio
        CHECK (char_length(trim(provedor)) > 0),
    CONSTRAINT envio_webhooks_chave_deduplicacao_nao_vazia
        CHECK (char_length(trim(chave_deduplicacao)) > 0),
    CONSTRAINT envio_webhooks_evento_provedor_nao_vazio
        CHECK (evento_provedor_id IS NULL OR char_length(trim(evento_provedor_id)) > 0),
    CONSTRAINT envio_webhooks_tipo_evento_nao_vazio
        CHECK (char_length(trim(tipo_evento)) > 0),
    CONSTRAINT envio_webhooks_estado_mapeado_valido
        CHECK (estado_mapeado IS NULL OR estado_mapeado IN ('aceito', 'entregue', 'bloqueado', 'falha')),
    CONSTRAINT envio_webhooks_email_destinatario_valido
        CHECK (email_destinatario IS NULL OR email_destinatario ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    CONSTRAINT envio_webhooks_payload_objeto
        CHECK (jsonb_typeof(payload) = 'object'),
    CONSTRAINT envio_webhooks_payload_sanitizado
        CHECK (NOT eventos_auditoria_contem_dado_sensivel(payload)),
    CONSTRAINT envio_webhooks_situacao_valida
        CHECK (situacao_processamento IN ('recebido', 'aplicado', 'ignorado', 'erro')),
    CONSTRAINT envio_webhooks_processamento_consistente
        CHECK (
            (situacao_processamento = 'recebido' AND processado_em IS NULL AND erro_processamento IS NULL)
            OR (situacao_processamento IN ('aplicado', 'ignorado') AND processado_em IS NOT NULL)
            OR (
                situacao_processamento = 'erro'
                AND erro_processamento IS NOT NULL
                AND char_length(trim(erro_processamento)) > 0
            )
        )
);

CREATE UNIQUE INDEX envio_webhooks_provedor_evento_unico
    ON envio_webhooks (provedor, evento_provedor_id)
    WHERE evento_provedor_id IS NOT NULL;
CREATE INDEX envio_webhooks_envio_criado_em_idx
    ON envio_webhooks (envio_id, criado_em DESC);
CREATE INDEX envio_webhooks_provedor_mensagem_idx
    ON envio_webhooks (provedor, mensagem_provedor_id);
CREATE INDEX envio_webhooks_email_criado_em_idx
    ON envio_webhooks (email_destinatario, criado_em DESC);
CREATE INDEX envio_webhooks_situacao_criado_em_idx
    ON envio_webhooks (situacao_processamento, criado_em DESC);

CREATE FUNCTION envio_webhooks_preparar_gravacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.provedor := lower(trim(NEW.provedor));
    NEW.chave_deduplicacao := trim(NEW.chave_deduplicacao);
    NEW.evento_provedor_id := nullif(trim(NEW.evento_provedor_id), '');
    NEW.tipo_evento := lower(trim(NEW.tipo_evento));
    NEW.mensagem_provedor_id := nullif(trim(NEW.mensagem_provedor_id), '');
    NEW.email_destinatario := nullif(lower(trim(NEW.email_destinatario)), '');
    NEW.erro_processamento := nullif(trim(NEW.erro_processamento), '');

    RETURN NEW;
END;
$$;

CREATE FUNCTION envio_webhooks_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Eventos de webhook de envio não podem ser excluídos fisicamente.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.situacao_processamento IN ('aplicado', 'ignorado') THEN
        RAISE EXCEPTION 'Webhook já finalizado (%) não pode ser alterado.', OLD.situacao_processamento
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.provedor IS DISTINCT FROM OLD.provedor
       OR NEW.chave_deduplicacao IS DISTINCT FROM OLD.chave_deduplicacao
       OR NEW.evento_provedor_id IS DISTINCT FROM OLD.evento_provedor_id
       OR NEW.tipo_evento IS DISTINCT FROM OLD.tipo_evento
       OR NEW.estado_mapeado IS DISTINCT FROM OLD.estado_mapeado
       OR NEW.mensagem_provedor_id IS DISTINCT FROM OLD.mensagem_provedor_id
       OR NEW.email_destinatario IS DISTINCT FROM OLD.email_destinatario
       OR NEW.ocorrido_em IS DISTINCT FROM OLD.ocorrido_em
       OR NEW.payload IS DISTINCT FROM OLD.payload THEN
        RAISE EXCEPTION 'Identidade, chave de deduplicação e payload bruto do webhook são imutáveis.'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER envio_webhooks_definir_atualizado_em
    BEFORE UPDATE ON envio_webhooks
    FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();
CREATE TRIGGER envio_webhooks_preparar_gravacao
    BEFORE INSERT OR UPDATE ON envio_webhooks
    FOR EACH ROW EXECUTE FUNCTION envio_webhooks_preparar_gravacao();
CREATE TRIGGER envio_webhooks_validar_mutacao
    BEFORE UPDATE OR DELETE ON envio_webhooks
    FOR EACH ROW EXECUTE FUNCTION envio_webhooks_validar_mutacao();
CREATE TRIGGER envio_webhooks_sem_truncate
    BEFORE TRUNCATE ON envio_webhooks
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

COMMENT ON TABLE envio_webhooks IS
    'Registro idempotente e auditável de webhooks de e-mail recebidos de provedores (PB-065).';
