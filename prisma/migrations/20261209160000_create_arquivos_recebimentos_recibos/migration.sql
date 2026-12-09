-- PB-061: tabelas de arquivos/anexos, recebimentos financeiros e recibos institucionais.
-- Depende de instituicoes (PB-051), usuarios (PB-052), contatos (PB-057),
-- historico_bloquear_mutacao (PB-058), eventos_auditoria_contem_dado_sensivel (PB-070),
-- planos_adesao (PB-060) e competencias_recorrentes (PB-021).

-- ---------------------------------------------------------------------------
-- Metadados e integridade física de arquivos armazenados (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE arquivos_anexos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    nome_original VARCHAR(255) NOT NULL,
    mime_type VARCHAR(120) NOT NULL,
    tamanho_bytes INTEGER NOT NULL,
    -- Caminho relativo/chave no storage (volume local ou S3-compatível).
    caminho VARCHAR(500) NOT NULL,
    -- Hash SHA-256 hexadecimal em minúsculas para verificação de integridade física.
    hash_sha256 CHAR(64) NOT NULL,
    categoria VARCHAR(40) NOT NULL,
    criado_por UUID REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT arquivos_anexos_caminho_unico UNIQUE (caminho),
    CONSTRAINT arquivos_anexos_nome_nao_vazio
        CHECK (length(trim(nome_original)) > 0),
    CONSTRAINT arquivos_anexos_mime_type_valido
        CHECK (mime_type ~ '^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$'),
    CONSTRAINT arquivos_anexos_tamanho_positivo
        CHECK (tamanho_bytes > 0),
    CONSTRAINT arquivos_anexos_caminho_seguro
        CHECK (
            length(trim(caminho)) > 0
            AND caminho = trim(caminho)
            AND caminho NOT LIKE '%..%'
            AND strpos(caminho, '\') = 0
            AND caminho NOT LIKE '%//%'
            AND left(caminho, 1) NOT IN ('/', '\')
        ),
    CONSTRAINT arquivos_anexos_hash_sha256_valido
        CHECK (hash_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT arquivos_anexos_categoria_valida
        CHECK (
            categoria IN (
                'comprovante_adesao',
                'comprovante_pagamento',
                'recibo_doacao',
                'logo_instituicao',
                'importacao_contatos',
                'anexo_geral'
            )
        )
);

CREATE INDEX arquivos_anexos_hash_sha256_idx
    ON arquivos_anexos (hash_sha256);
CREATE INDEX arquivos_anexos_categoria_criado_em_idx
    ON arquivos_anexos (categoria, criado_em DESC);
CREATE INDEX arquivos_anexos_criado_por_idx
    ON arquivos_anexos (criado_por);

COMMENT ON TABLE arquivos_anexos IS
    'Metadados imutáveis e integridade SHA-256 de arquivos gerados ou anexados no CRM (PB-061).';
COMMENT ON COLUMN arquivos_anexos.caminho IS
    'Caminho relativo ou chave no provedor de storage; bloqueia path traversal e caminhos absolutos.';
COMMENT ON COLUMN arquivos_anexos.hash_sha256 IS
    'SHA-256 hexadecimal (64 caracteres minúsculos) do conteúdo físico do arquivo.';

-- Reaproveita a função de imutabilidade criada na PB-058.
CREATE TRIGGER arquivos_anexos_sem_update_delete
    BEFORE UPDATE OR DELETE ON arquivos_anexos
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER arquivos_anexos_sem_truncate
    BEFORE TRUNCATE ON arquivos_anexos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

-- ---------------------------------------------------------------------------
-- Vínculos de arquivos com instituição (PB-051) e comprovante de adesão (PB-020)
-- ---------------------------------------------------------------------------
ALTER TABLE instituicoes
    ADD CONSTRAINT instituicoes_logo_arquivo_id_fkey
        FOREIGN KEY (logo_arquivo_id) REFERENCES arquivos_anexos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE INDEX instituicoes_logo_arquivo_idx
    ON instituicoes (logo_arquivo_id);

COMMENT ON COLUMN instituicoes.logo_arquivo_id IS
    'UUID opcional referenciando arquivos_anexos(id) para a logo institucional (imagem PNG, JPEG ou WebP).';

CREATE FUNCTION instituicoes_validar_logo()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    arquivo_categoria VARCHAR(40);
    arquivo_mime VARCHAR(120);
BEGIN
    IF NEW.logo_arquivo_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT a.categoria, a.mime_type
      INTO arquivo_categoria, arquivo_mime
      FROM arquivos_anexos a
     WHERE a.id = NEW.logo_arquivo_id;

    IF FOUND AND (
        arquivo_categoria <> 'logo_instituicao'
        OR arquivo_mime NOT IN ('image/png', 'image/jpeg', 'image/webp')
    ) THEN
        RAISE EXCEPTION 'A logo institucional deve referenciar uma imagem (PNG, JPEG ou WebP) de categoria logo_instituicao.'
            USING ERRCODE = '23514', CONSTRAINT = 'instituicoes_logo_imagem_valida';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER instituicoes_validar_logo
    BEFORE INSERT OR UPDATE OF logo_arquivo_id ON instituicoes
    FOR EACH ROW EXECUTE FUNCTION instituicoes_validar_logo();

ALTER TABLE planos_adesao
    ADD COLUMN comprovante_arquivo_id UUID,
    ADD CONSTRAINT planos_adesao_comprovante_arquivo_id_fkey
        FOREIGN KEY (comprovante_arquivo_id) REFERENCES arquivos_anexos(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT planos_adesao_comprovante_arquivo_unico
        UNIQUE (comprovante_arquivo_id);

COMMENT ON COLUMN planos_adesao.comprovante_arquivo_id IS
    'UUID opcional do PDF do Comprovante Institucional de Adesão em arquivos_anexos(id) (PB-020).';

CREATE FUNCTION planos_adesao_validar_comprovante()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    arquivo_categoria VARCHAR(40);
    arquivo_mime VARCHAR(120);
BEGIN
    IF NEW.comprovante_arquivo_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT a.categoria, a.mime_type
      INTO arquivo_categoria, arquivo_mime
      FROM arquivos_anexos a
     WHERE a.id = NEW.comprovante_arquivo_id;

    IF FOUND AND (arquivo_categoria <> 'comprovante_adesao' OR arquivo_mime <> 'application/pdf') THEN
        RAISE EXCEPTION 'O comprovante de adesão deve referenciar um PDF de categoria comprovante_adesao.'
            USING ERRCODE = '23514', CONSTRAINT = 'planos_adesao_comprovante_pdf_valido';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER planos_adesao_validar_comprovante
    BEFORE INSERT OR UPDATE OF comprovante_arquivo_id ON planos_adesao
    FOR EACH ROW EXECUTE FUNCTION planos_adesao_validar_comprovante();

-- ---------------------------------------------------------------------------
-- Recebimentos financeiros efetivamente liquidados (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE recebimentos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    contato_id UUID NOT NULL REFERENCES contatos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    plano_adesao_id UUID NOT NULL REFERENCES planos_adesao(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Preenchida para baixas vinculadas a uma competência recorrente; nula em contribuições pontuais.
    competencia_id UUID REFERENCES competencias_recorrentes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- UUID opcional; a FK para destinacoes(id) será adicionada pela PB-056.
    destinacao_id UUID,
    valor_recebido NUMERIC(14,2) NOT NULL,
    data_pagamento DATE NOT NULL,
    forma_pagamento VARCHAR(20) NOT NULL DEFAULT 'pix',
    referencia_pix VARCHAR(140),
    comprovante_arquivo_id UUID REFERENCES arquivos_anexos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    registrado_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    observacao VARCHAR(1000),
    CONSTRAINT recebimentos_valor_positivo
        CHECK (valor_recebido > 0),
    CONSTRAINT recebimentos_forma_pagamento_valida
        CHECK (forma_pagamento IN ('pix', 'transferencia', 'boleto', 'cartao', 'dinheiro', 'outro')),
    CONSTRAINT recebimentos_referencia_pix_normalizada
        CHECK (
            referencia_pix IS NULL
            OR (length(trim(referencia_pix)) > 0 AND referencia_pix = trim(referencia_pix))
        ),
    CONSTRAINT recebimentos_referencia_pix_unica
        UNIQUE (referencia_pix),
    CONSTRAINT recebimentos_comprovacao_obrigatoria
        CHECK (referencia_pix IS NOT NULL OR comprovante_arquivo_id IS NOT NULL),
    CONSTRAINT recebimentos_observacao_nao_vazia
        CHECK (observacao IS NULL OR length(trim(observacao)) > 0)
);

CREATE INDEX recebimentos_contato_pagamento_idx
    ON recebimentos (contato_id, data_pagamento DESC);
CREATE INDEX recebimentos_plano_adesao_idx
    ON recebimentos (plano_adesao_id);
CREATE INDEX recebimentos_competencia_idx
    ON recebimentos (competencia_id);
CREATE INDEX recebimentos_destinacao_idx
    ON recebimentos (destinacao_id);
CREATE INDEX recebimentos_comprovante_arquivo_idx
    ON recebimentos (comprovante_arquivo_id);
CREATE INDEX recebimentos_registrado_por_idx
    ON recebimentos (registrado_por);
CREATE INDEX recebimentos_data_pagamento_idx
    ON recebimentos (data_pagamento DESC);

COMMENT ON TABLE recebimentos IS
    'Pagamentos efetivamente liquidados no caixa. Registro financeiro imutável (append-only).';
COMMENT ON COLUMN recebimentos.destinacao_id IS
    'UUID opcional do centro de custo; a FK para destinacoes(id) será adicionada pela PB-056.';

CREATE FUNCTION recebimentos_validar_insercao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    plano_contato_id UUID;
    competencia_plano_id UUID;
    arquivo_categoria VARCHAR(40);
BEGIN
    IF NEW.data_pagamento > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date THEN
        RAISE EXCEPTION 'A data de pagamento não pode ser futura.'
            USING ERRCODE = '23514', CONSTRAINT = 'recebimentos_data_pagamento_nao_futura';
    END IF;

    SELECT p.contato_id INTO plano_contato_id
      FROM planos_adesao p
     WHERE p.id = NEW.plano_adesao_id;

    IF FOUND AND plano_contato_id <> NEW.contato_id THEN
        RAISE EXCEPTION 'O plano de adesão informado não pertence ao contato do recebimento.'
            USING ERRCODE = '23514', CONSTRAINT = 'recebimentos_plano_pertence_ao_contato';
    END IF;

    IF NEW.competencia_id IS NOT NULL THEN
        SELECT c.plano_adesao_id INTO competencia_plano_id
          FROM competencias_recorrentes c
         WHERE c.id = NEW.competencia_id;

        IF FOUND AND competencia_plano_id <> NEW.plano_adesao_id THEN
            RAISE EXCEPTION 'A competência informada não pertence ao plano de adesão do recebimento.'
                USING ERRCODE = '23514', CONSTRAINT = 'recebimentos_competencia_pertence_ao_plano';
        END IF;
    END IF;

    IF NEW.comprovante_arquivo_id IS NOT NULL THEN
        SELECT a.categoria INTO arquivo_categoria
          FROM arquivos_anexos a
         WHERE a.id = NEW.comprovante_arquivo_id;

        IF FOUND AND arquivo_categoria <> 'comprovante_pagamento' THEN
            RAISE EXCEPTION 'O comprovante de pagamento deve referenciar um arquivo de categoria comprovante_pagamento.'
                USING ERRCODE = '23514', CONSTRAINT = 'recebimentos_comprovante_categoria_valida';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER recebimentos_validar_insercao
    BEFORE INSERT ON recebimentos
    FOR EACH ROW EXECUTE FUNCTION recebimentos_validar_insercao();

CREATE TRIGGER recebimentos_sem_update_delete
    BEFORE UPDATE OR DELETE ON recebimentos
    FOR EACH ROW EXECUTE FUNCTION historico_bloquear_mutacao();
CREATE TRIGGER recebimentos_sem_truncate
    BEFORE TRUNCATE ON recebimentos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();

-- ---------------------------------------------------------------------------
-- Recibos institucionais únicos com sequência LUZ-00001 e snapshot imutável
-- ---------------------------------------------------------------------------
CREATE SEQUENCE recibos_numero_seq
    AS INTEGER
    START WITH 1
    INCREMENT BY 1
    MINVALUE 1
    CACHE 1;

CREATE TABLE recibos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    criado_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    numero_sequencial INTEGER NOT NULL DEFAULT nextval('recibos_numero_seq'),
    -- Preenchido automaticamente no padrão LUZ-00001 pelo trigger recibos_preparar_insercao.
    codigo VARCHAR(30) NOT NULL DEFAULT '',
    recebimento_id UUID NOT NULL REFERENCES recebimentos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    instituicao_id UUID NOT NULL REFERENCES instituicoes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- PDF do recibo em arquivos_anexos; pode ser vinculado no INSERT ou em atualização única posterior.
    arquivo_id UUID REFERENCES arquivos_anexos(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    snapshot_dados JSONB NOT NULL,
    emitido_por UUID NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    emitido_em TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT recibos_numero_sequencial_positivo
        CHECK (numero_sequencial > 0),
    CONSTRAINT recibos_numero_sequencial_unico
        UNIQUE (numero_sequencial),
    CONSTRAINT recibos_codigo_formato
        CHECK (codigo ~ '^LUZ-[0-9]{5,}$'),
    CONSTRAINT recibos_codigo_unico
        UNIQUE (codigo),
    CONSTRAINT recibos_recebimento_unico
        UNIQUE (recebimento_id),
    CONSTRAINT recibos_arquivo_unico
        UNIQUE (arquivo_id),
    CONSTRAINT recibos_snapshot_objeto_nao_vazio
        CHECK (jsonb_typeof(snapshot_dados) = 'object' AND snapshot_dados <> '{}'::jsonb),
    -- Reaproveita a sanitização recursiva da PB-070.
    CONSTRAINT recibos_snapshot_sanitizado
        CHECK (NOT eventos_auditoria_contem_dado_sensivel(snapshot_dados))
);

ALTER SEQUENCE recibos_numero_seq OWNED BY recibos.numero_sequencial;

CREATE INDEX recibos_instituicao_idx
    ON recibos (instituicao_id);
CREATE INDEX recibos_emitido_por_idx
    ON recibos (emitido_por);
CREATE INDEX recibos_emitido_em_idx
    ON recibos (emitido_em DESC);

COMMENT ON TABLE recibos IS
    'Recibos institucionais únicos por recebimento, com numeração sequencial LUZ-00001 e snapshot JSONB imutável.';
COMMENT ON COLUMN recibos.codigo IS
    'Código institucional gerado a partir de numero_sequencial no formato LUZ-00001.';

CREATE FUNCTION recibos_preparar_insercao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    codigo_esperado VARCHAR(30);
    arquivo_categoria VARCHAR(40);
    arquivo_mime VARCHAR(120);
BEGIN
    IF NEW.numero_sequencial IS NOT NULL AND NEW.numero_sequencial > 0 THEN
        codigo_esperado := 'LUZ-' || lpad(
            NEW.numero_sequencial::text,
            greatest(5, length(NEW.numero_sequencial::text)),
            '0'
        );
        IF NEW.codigo IS NULL OR NEW.codigo = '' THEN
            NEW.codigo := codigo_esperado;
        ELSIF NEW.codigo <> codigo_esperado THEN
            RAISE EXCEPTION 'O código do recibo (%) deve corresponder ao número sequencial (%).',
                NEW.codigo, codigo_esperado
                USING ERRCODE = '23514', CONSTRAINT = 'recibos_codigo_coerente';
        END IF;
    END IF;

    IF NEW.arquivo_id IS NOT NULL THEN
        SELECT a.categoria, a.mime_type
          INTO arquivo_categoria, arquivo_mime
          FROM arquivos_anexos a
         WHERE a.id = NEW.arquivo_id;

        IF FOUND AND (arquivo_categoria <> 'recibo_doacao' OR arquivo_mime <> 'application/pdf') THEN
            RAISE EXCEPTION 'O arquivo do recibo deve referenciar um PDF de categoria recibo_doacao.'
                USING ERRCODE = '23514', CONSTRAINT = 'recibos_arquivo_pdf_valido';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER recibos_preparar_insercao
    BEFORE INSERT ON recibos
    FOR EACH ROW EXECUTE FUNCTION recibos_preparar_insercao();

CREATE FUNCTION recibos_validar_mutacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    arquivo_categoria VARCHAR(40);
    arquivo_mime VARCHAR(120);
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Recibos emitidos são imutáveis e não podem ser excluídos.'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.arquivo_id IS NOT NULL
       OR NEW.arquivo_id IS NULL
       OR (to_jsonb(NEW) - 'arquivo_id') IS DISTINCT FROM (to_jsonb(OLD) - 'arquivo_id') THEN
        RAISE EXCEPTION 'Recibos emitidos são imutáveis; apenas o vínculo inicial do arquivo PDF é permitido.'
            USING ERRCODE = '55000';
    END IF;

    SELECT a.categoria, a.mime_type
      INTO arquivo_categoria, arquivo_mime
      FROM arquivos_anexos a
     WHERE a.id = NEW.arquivo_id;

    IF FOUND AND (arquivo_categoria <> 'recibo_doacao' OR arquivo_mime <> 'application/pdf') THEN
        RAISE EXCEPTION 'O arquivo do recibo deve referenciar um PDF de categoria recibo_doacao.'
            USING ERRCODE = '23514', CONSTRAINT = 'recibos_arquivo_pdf_valido';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER recibos_validar_mutacao
    BEFORE UPDATE OR DELETE ON recibos
    FOR EACH ROW EXECUTE FUNCTION recibos_validar_mutacao();

CREATE TRIGGER recibos_sem_truncate
    BEFORE TRUNCATE ON recibos
    FOR EACH STATEMENT EXECUTE FUNCTION historico_bloquear_mutacao();
