# Documentação Técnica — CRM Luz da Esperança

> **Documentos relacionados:** [README](../README.md) · [Integração Sprint 1 → PostgreSQL](./integracao-sprint-1-postgresql.md) · [Guia de Auditoria e Code Review](./guia-auditoria-code-review.md) · [Caderno de Homologação QA](./homologacao-qa.md) · [Caderno de Homologação UX](./homologacao-ux.md)

Referência técnica consolidada do projeto: banco de dados (Prisma 7 + PostgreSQL), regras físicas por PBI, autenticação/provisionamento, contratos de API, arquitetura de apresentação, deploy (Vercel + Neon) e verificação/testes.

## Sumário

1. [Banco de Dados, Prisma 7 e Deploy (Vercel + Neon)](#1-banco-de-dados-prisma-7-e-deploy-vercel--neon)
2. [Modelagem e Regras Físicas por PBI](#2-modelagem-e-regras-físicas-por-pbi)
3. [Provisionamento de Contas, Autenticação e Contratos de API](#3-provisionamento-de-contas-autenticação-e-contratos-de-api)
4. [Arquitetura de Apresentação e Estrutura](#4-arquitetura-de-apresentação-e-estrutura)
5. [Verificação e Testes](#5-verificação-e-testes)

---

## 1. Banco de Dados, Prisma 7 e Deploy (Vercel + Neon)

O projeto usa **Prisma ORM 7** com **PostgreSQL 13+**:

- **Modelo relacional:** [prisma/schema.prisma](../prisma/schema.prisma)
- **Configuração da CLI:** [prisma.config.ts](../prisma.config.ts)
- **Cliente TypeScript gerado:** `src/generated/prisma/`
- **Migrations SQL versionadas:** [prisma/migrations/](../prisma/migrations/)
- **Variáveis de ambiente:** [`.env.example`](../.env.example)

### Resolução de conexão na CLI (`prisma.config.ts`)

[prisma.config.ts](../prisma.config.ts) prioriza conexão direta (unpooled) para migrations na seguinte ordem de fallback:

1. `DIRECT_URL`
2. `DATABASE_URL_UNPOOLED`
3. `DATABASE_URL`
4. Fallback local padrão (`postgresql://localhost:5432/postgres`) — permite executar `npm run db:generate` mesmo sem `.env` local.

Comandos principais:

```powershell
npm.cmd ci
npm.cmd run db:generate   # gera o Prisma Client em src/generated/prisma/
npm.cmd run db:migrate    # aplica migrations em desenvolvimento (exige PostgreSQL acessível)
npm.cmd run db:deploy     # aplica migrations versionadas em produção/CI
npm.cmd run db:studio     # inspeciona tabelas no Prisma Studio
```

### Deploy em produção (Vercel + Neon)

- **URL em produção:** [https://crm-serejodev.vercel.app](https://crm-serejodev.vercel.app)
- **Build na Vercel ([vercel.json](../vercel.json)):** executa `node scripts/vercel-build.mjs` (aplica `prisma migrate deploy` automaticamente em produção — ou quando `RUN_DB_DEPLOY=true` em previews com banco isolado — seguido de `prisma generate` e `next build`).
- **Next.js ([next.config.mjs](../next.config.mjs)):** define `serverExternalPackages: ["argon2"]`, `poweredByHeader: false`, `reactStrictMode: false` e `devIndicators: false`.
- **Neon PostgreSQL:** configure `DATABASE_URL` com a string **pooled** (runtime da aplicação) e `DIRECT_URL` (ou `DATABASE_URL_UNPOOLED`) com a string **direct/sem `-pooler`** para executar `npm run db:deploy`.

---

## 2. Modelagem e Regras Físicas por PBI

### Instituição titular (`PB-051`)

O modelo `Instituicao` (`instituicoes`) armazena o cadastro institucional com chave primária UUID (`gen_random_uuid()`), metadados utilizados na emissão de recibos e comunicações (`nome`, `documento` CNPJ de 14 dígitos opcional e único, `cidade`, `uf`, `email_remetente`, `nome_remetente` e `logo_arquivo_id`) e configuração de fuso horário (`fuso_horario`, padrão `America/Sao_Paulo`).

- **Unicidade institucional:** o índice único sobre expressão constante `instituicoes_uma_unica_linha ON instituicoes ((TRUE))` garante fisicamente no banco a existência de no máximo uma instituição titular.
- **Validação de fuso IANA e atualização:** o trigger `instituicoes_validar_e_atualizar` (`BEFORE INSERT OR UPDATE`) valida `fuso_horario` contra o catálogo `pg_timezone_names` do PostgreSQL (rejeitando fusos inválidos com `ERRCODE = '22023'`) e atualiza `atualizado_em` automaticamente.
- O identificador opcional da logo (`logo_arquivo_id`) referencia `arquivos_anexos(id)` via FK (`instituicoes_logo_arquivo_id_fkey`) e trigger `instituicoes_validar_logo` exigindo imagem segura (`image/png`, `image/jpeg` ou `image/webp`) de categoria `logo_instituicao`, adicionados na `PB-061`.

### Auditoria append-only (`PB-070`)

O modelo `EventoAuditoria` (`eventos_auditoria`) registra a trilha de auditoria do CRM com suporte a rastreamento distribuído por operação (`correlacao_id` UUID obrigatório) e indexação para consulta na timeline do contato (`(contato_id, criado_em DESC)`) e por correlação (`(correlacao_id)`).

- **Imutabilidade física:** os triggers `eventos_auditoria_sem_update_delete` (`BEFORE UPDATE OR DELETE FOR EACH ROW`) e `eventos_auditoria_sem_truncate` (`BEFORE TRUNCATE FOR EACH STATEMENT`) executam `eventos_auditoria_bloquear_mutacao()`, bloqueando qualquer tentativa de `UPDATE`, `DELETE` ou `TRUNCATE` com `ERRCODE = '55000'`.
- **Sanitização de credenciais e segredos:** as `CHECK` constraints `eventos_auditoria_antes_sanitizado` e `eventos_auditoria_depois_sanitizado` inspecionam recursivamente os payloads JSONB (`antes` e `depois`) por meio da função `eventos_auditoria_contem_dado_sensivel`, rejeitando chaves associadas a `senha`, `password`, `credential`, `credencial`, `token`, `secret`, `segredo`, `salt`, `hash`, `authorization` ou `cookie`.
- **Integridade do ator:** valida que `ator_tipo` seja `'usuario'` (exigindo `ator_id` preenchido) ou `'sistema'` (exigindo `ator_id` nulo).
- **Pendência conhecida:** as FKs de `eventos_auditoria` para usuários e contatos ainda não foram adicionadas.

### Usuários, credenciais e sessões (`PB-052`)

Os modelos `Usuario` (`usuarios`), `Sessao` (`sessoes`) e `TentativaLogin` (`tentativas_login`) implementam a camada física de controle de acesso, autenticação e rastreamento de bloqueios:

- **Usuários e senhas em Argon2id (formato PHC):** `usuarios` exige e-mail único normalizado por índice funcional (`lower(trim(email))`), perfil restrito a `'administrador'` ou `'operador_captacao'`, controle de concorrência otimista (`versao > 0`) e atualização automática de `atualizado_em` via trigger. A coluna `senha_hash` possui `CHECK` constraint que aceita exclusivamente strings no formato PHC do algoritmo `argon2id` (`^\$argon2id\$v=19\$m=[0-9]+,t=[0-9]+,p=[0-9]+\$[A-Za-z0-9+/]{11,}\$[A-Za-z0-9+/]{16,}$`), impedindo a gravação acidental de senhas em texto puro ou hashes fora do padrão.
- **Sessões revogáveis:** `sessoes` referencia `usuarios(id)` com `ON DELETE RESTRICT`, controla validade temporal (`expira_em > criado_em`, `ultimo_acesso_em >= criado_em`, `revogada_em >= criado_em`) e armazena em `token_hash` exclusivamente o hash SHA-256 em hexadecimal minúsculo de 64 caracteres (`^[0-9a-f]{64}$`), nunca o token bruto enviado ao navegador.
- **Tentativas de login:** `tentativas_login` registra `identificador_hash` também restrito a SHA-256 hexadecimal de 64 caracteres (calculado sobre `lower(trim(email))`), `ip` (`INET`), `sucesso` e janela de bloqueio (`bloqueado_ate > criado_em`, proibida quando `sucesso = TRUE`).

### Tokens de recuperação de senha (`PB-053`)

O modelo `TokenRecuperacao` (`tokens_recuperacao`) gerencia tokens de uso único para redefinição de senha vinculados a `usuarios(id)` (`ON DELETE RESTRICT`):

- **Hash SHA-256 e TTL estrito de 15 minutos:** `token_hash` é único e validado por `CHECK` (`^[0-9a-f]{64}$`). A expiração (`expira_em`) tem padrão `CURRENT_TIMESTAMP + INTERVAL '15 minutes'` e `CHECK` constraint estrita garantindo `expira_em > criado_em AND expira_em <= criado_em + INTERVAL '15 minutes'`.
- **Unicidade de token ativo por usuário:** o índice único parcial `tokens_recuperacao_um_ativo_por_usuario ON tokens_recuperacao (usuario_id) WHERE consumido_em IS NULL AND invalidado_em IS NULL` permite apenas um token pendente por usuário (exigindo a invalidação de tokens anteriores na emissão de um novo).
- **Estados finais imutáveis:** `CHECK` constraints garantem consumo dentro do prazo (`consumido_em <= expira_em`) e exclusão mútua entre consumo e invalidação. O trigger `tokens_recuperacao_proteger` impede qualquer alteração após `consumido_em` ou `invalidado_em` serem preenchidos e bloqueia mutações nos atributos de identificação e validade do token.

### Domínios estáticos dos funis e carga idempotente (`PB-055`)

Os modelos `Origem` (`origens`), `EtapaCaptacao` (`etapas_captacao`), `EtapaPerda` (`etapas_perda`) e `MotivoPerda` (`motivos_perda`) representam as tabelas de referência dos funis com códigos estáveis (`^[a-z][a-z0-9_]*$`):

- **Imutabilidade de domínio:** o trigger `proteger_tabela_dominio` (`BEFORE UPDATE OR DELETE`) é aplicado às quatro tabelas, proibindo a exclusão de registros (`DELETE`) e a alteração da coluna `codigo` (`ERRCODE = '55000'`) para preservar referências históricas.
- **Carga oficial idempotente (`ON CONFLICT (codigo) DO NOTHING`):**
  - **6 origens (`origens`):** `instagram` e `site` (ambas com `classificacao_fixa = 'inbound'`), `indicacao`, `email`, `evento` e `whatsapp` (com seleção manual).
  - **4 etapas de captação (`etapas_captacao`, ordem 1 a 4):** `aprendizado_descoberta` (1), `reconhecimento_problema` (2), `consideracao_solucao` (3) e `decisao_doacao` (4).
  - **5 etapas de perda (`etapas_perda`, ordem 1 a 5):** `perda_registrada` (1), `em_analise` (2), `retomada_agendada` (3, com `exige_agendamento = TRUE`), `em_reaproximacao` (4) e `encerrado_sem_retomada` (5).
  - **5 motivos de perda (`motivos_perda`):** `sem_interesse`, `sem_disponibilidade_financeira`, `sem_retorno`, `momento_inadequado` e `outros` (com `exige_observacao = TRUE`).

### Cadastro central de contatos (`PB-057`)

O modelo `Contato` cria a tabela `contatos` com FKs para `origens`, `etapas_captacao` e `usuarios` (`responsavel_id` e `criado_por`), preservando as referências com `ON DELETE RESTRICT ON UPDATE RESTRICT`. A migration depende das tabelas de acesso e dos domínios dos funis já versionados.

- **Normalização, unicidade e contato obrigatório:** o trigger `contatos_preparar_gravacao` normaliza `email` com `lower(trim(email))` e converte `email`, `telefone` e `documento` vazios em `NULL` antes da validação das constraints. A `CHECK` constraint `contatos_meio_comunicacao_obrigatorio` exige `email IS NOT NULL OR telefone IS NOT NULL`. `email` e `documento` possuem constraints `UNIQUE` que abrangem inclusive contatos excluídos logicamente (`excluido_em` preenchido).
- **Tipagem PF/PJ e validação de dígitos verificadores:** `tipo_pessoa` aceita `'PF'` ou `'PJ'`. `telefone` deve conter 10 ou 11 dígitos numéricos com DDD (`^[0-9]{10,11}$`). A função `contatos_documento_valido(documento, tipo_pessoa)` valida CPF/CNPJ exclusivamente numérico quanto ao tamanho (11 dígitos para PF, 14 para PJ), rejeição de sequências repetidas e cálculo dos dígitos verificadores.
- **Regras de classificação e concorrência por versão:** o trigger `contatos_preparar_gravacao` garante que origens `site` e `instagram` aceitem somente classificação `'inbound'` (`ERRCODE = '23514'`) e mantém `atualizado_em` em atualizações. `data_cadastro` é obrigatória e permite preservar datas de migração; `versao` começa em `1` (`versao > 0`) e deve ser usada pelo consumidor em atualizações condicionais com incremento atômico para controle otimista de concorrência. A tabela oferece `excluido_em` para exclusão lógica.

### Histórico e opt-out (`PB-058`)

Os modelos `Interacao`, `RespostaContato` e `PreferenciaComunicacao` representam as tabelas `interacoes`, `respostas_contato` e `preferencias_comunicacao`. A migration depende de contatos, usuários e auditoria e exige a extensão PostgreSQL `btree_gist` (instalada com `CREATE EXTENSION IF NOT EXISTS`; o usuário das migrations precisa dessa permissão).

- **Interações imutáveis:** aceitam telefone, WhatsApp, reunião ou e-mail, data não futura e resumo obrigatório de até 3.000 caracteres. Triggers bloqueiam `UPDATE`, `DELETE` e `TRUNCATE` de interações e respostas, inclusive pelo Prisma. As FKs preservam contato e autoria com `RESTRICT`.
- **Preferências temporais sem sobreposição:** cobrem o canal `email`, com situações `permitido` e `descadastrado`. Os períodos são semiabertos `[vigente_desde, vigente_ate)`, com fim nulo para a versão atual. Um índice único parcial limita uma versão sem fim por contato/canal; uma exclusion constraint GiST impede qualquer sobreposição, inclusive entre transações concorrentes. Uma versão só pode ser alterada para encerrar a vigência; exclusão e reescrita do histórico são bloqueadas.
- **Preferência inicial:** contatos existentes recebem uma preferência inicial `permitido` desde `criado_em` durante a migration; novos contatos recebem a mesma preferência por trigger (equivalente ao padrão `optOut=false`).
- **Fluxo atômico de descadastro:** para registrar descadastro, inserir uma `RespostaContato` com `classificacao = 'descadastro'`. O trigger (`respostas_registrar_descadastro`) serializa os pedidos do contato, encerra a preferência anterior, cria a versão descadastrada vinculada à resposta e registra `comunicacao.descadastro` em `eventos_auditoria`, tudo na transação da inserção. Falha em qualquer etapa desfaz todos esses efeitos. **Não duplicar esses efeitos na aplicação.** Uma nova resposta de descadastro é um novo registro histórico; repetir a mesma requisição ainda exige idempotência no consumidor.
- **Pendências de evolução:** `envio_destinatario_id` é UUID opcional sem FK até a tabela `envio_destinatarios` existir. Não há tela ou fluxo de reopt-in nesta entrega.
- **Regra para consumidores de envios e réguas:** consulte a preferência vigente no instante do envio exigindo `situacao = 'permitido'` via `vigente_desde <= instante AND (vigente_ate IS NULL OR instante < vigente_ate)`. A estrutura de banco não envia mensagens nem cancela agendamentos por si só.

### Planos de adesão e suspensões temporais (`PB-060` / `PB-021`)

Os modelos `PlanoAdesao` (`planos_adesao`) e `SuspensaoPlano` (`suspensoes_plano`) estruturam as adesões financeiras dos doadores e seus períodos de suspensão sem gerar lançamentos antecipados no caixa. A migration ([20261127100000_create_planos_adesao_suspensoes](../prisma/migrations/20261127100000_create_planos_adesao_suspensoes/migration.sql)) depende de `contatos` e da extensão `btree_gist`:

- **Planos de adesão (`planos_adesao`):** vinculados a `contatos(id)` com `ON DELETE RESTRICT ON UPDATE RESTRICT`, armazenam `modalidade` (`'Pontual'` ou `'Recorrente'`), `valor_pactuado` em `NUMERIC(14,2)` estritamente positivo (`> 0`), `data_adesao` e `dia_vencimento` validado por `CHECK` (`NULL` para `'Pontual'`; inteiro entre `1` e `28` para `'Recorrente'`). O trigger `planos_adesao_atualizado_em` mantém `atualizado_em` em atualizações.
- **Suspensões sem sobreposição (`suspensoes_plano`):** vinculadas a `planos_adesao(id)` com `ON DELETE RESTRICT ON UPDATE RESTRICT`, modelam períodos semiabertos `[inicio_em, fim_em)` (`fim_em IS NULL OR fim_em > inicio_em`). A constraint `EXCLUDE USING gist` (`suspensoes_plano_sem_sobreposicao`) impede intervalos sobrepostos para o mesmo plano — inclusive entre transações concorrentes (`SQLSTATE 23P01`) — permitindo períodos adjacentes. Por limitação do Prisma Schema, a constraint GiST reside exclusivamente na migration SQL.
- **Serviço/API de suspensão (`PB-021`, issue #48):** `POST /api/plans/[id]/suspensions` (autenticado, idempotente via `Idempotency-Key`) registra a suspensão de um plano recorrente em transação, com lock por adesão, auditoria (`Suspensão de plano registrada`) e evento de domínio `plano.suspensao_registrada`. Sobreposição é respondida como `HTTP 409` (`PLAN_SUSPENSION_OVERLAP`). `GET /api/plans/[id]/suspensions` lista o histórico.
- **Competências recorrentes agendadas (`competencias_recorrentes`):** migration ([20261129100000_create_competencias_recorrentes_e_suspensoes](../prisma/migrations/20261129100000_create_competencias_recorrentes_e_suspensoes/migration.sql)) registra competências por `(plano_adesao_id, competencia)` com situação (`agendada`, `paga`, `parcialmente_paga`, `cancelada`, `inativada_suspensao`). Ao criar suspensão, a transação inativa somente linhas `agendada` cujo `vencimento_em` esteja contido no período `[inicio_em, fim_em)`; competências anteriores e cobranças/parcelas pagas ou parciais permanecem intactas (trigger `competencias_recorrentes_proteger_historico`).
- **Cobertura de integração:** validada em [tests/planos-suspensoes.integration.test.cjs](../tests/planos-suspensoes.integration.test.cjs) (modalidades, vencimento, concorrência GiST e períodos adjacentes) e [tests/suspensao-plano.integration.test.cjs](../tests/suspensao-plano.integration.test.cjs) (API/serviço, sobreposição, inativação de agendadas no período e preservação de histórico).

### Tabela consolidada de tarefas operacionais (`PB-067` / issue #91)

O modelo `TarefaOperacional` (`tarefas_operacionais`) centraliza pendências originadas por fluxos operacionais de pós-cadastro, cobrança e reengajamento. A tabela fornece apenas a estrutura persistente para futuros produtores operacionais: **não gera tarefas automaticamente**, nem implementa interface da central do sino, contadores, notificações, atribuição automática de responsáveis ou endpoints de gerenciamento. A migration está em [20261225100000_create_tarefas_operacionais](../prisma/migrations/20261225100000_create_tarefas_operacionais/migration.sql) e os testes de integração em [tests/tarefas-operacionais.integration.test.cjs](../tests/tarefas-operacionais.integration.test.cjs).

- **Campos:** `id` UUID gerado pelo banco, `criado_em` e `atualizado_em` (`TIMESTAMPTZ(6)`), `chave_origem` (`VARCHAR(200)` obrigatória), `tipo` (`VARCHAR(30)`), `titulo` (`VARCHAR(180)`), `descricao` (`VARCHAR(1000)` opcional), `responsavel_id`, `contato_id` opcional, `prazo_em` (`TIMESTAMPTZ(6)` opcional), `status` (`VARCHAR(20)`, padrão `'pendente'`) e `concluida_em` (`TIMESTAMPTZ(6)` opcional).
- **Relacionamentos:** FK obrigatória `responsavel_id -> usuarios(id)` e FK opcional `contato_id -> contatos(id)`, ambas com `ON DELETE RESTRICT ON UPDATE RESTRICT` e índices relacionais. A tarefa pode existir sem contato associado.
- **Domínios:** `tipo` aceita `pos_cadastro`, `cobranca` e `reengajamento`; `status` aceita `pendente`, `em_andamento`, `concluida` e `cancelada`, restritos por `CHECK` constraints.
- **Unicidade e idempotência:** `chave_origem` é obrigatória, não vazia e possui constraint `UNIQUE` global (`tarefas_operacionais_chave_origem_unico`), garantindo no banco que a mesma pendência não gere tarefas duplicadas mesmo sob concorrência. A convenção esperada é `<tipo-origem>:<identificador-estavel-da-origem>`.
- **Índices:** unicidade em `chave_origem`, índice composto `(responsavel_id, status, prazo_em)` para a central de pendências por responsável e índice em `contato_id` para recuperar tarefas de um contato.
- **Conclusão:** constraint `tarefas_operacionais_conclusao_consistente` exige `concluida_em IS NOT NULL` quando `status = 'concluida'` e `concluida_em IS NULL` para os demais status. O trigger `tarefas_operacionais_definir_atualizado_em` reutiliza `definir_atualizado_em()` para atualizar `atualizado_em` em alterações.

### Arquivos, recebimentos e recibos (`PB-061`)

Os modelos `ArquivoAnexo` (`arquivos_anexos`), `Recebimento` (`recebimentos`) e `Recibo` (`recibos`) estruturam a persistência de metadados e integridade física de arquivos, pagamentos efetivamente liquidados e recibos institucionais. A migration ([20261209160000_create_arquivos_recebimentos_recibos](../prisma/migrations/20261209160000_create_arquivos_recebimentos_recibos/migration.sql)) depende de `instituicoes`, `usuarios`, `contatos`, `planos_adesao`, `competencias_recorrentes` e das funções utilitárias de imutabilidade (`PB-058`) e sanitização (`PB-070`):

- **Arquivos e anexos (`arquivos_anexos`):** armazena `nome_original`, `mime_type` validado por expressão regular, `tamanho_bytes > 0`, `caminho` relativo único com proteção contra *path traversal* (bloqueando `..`, contrabarras `\`, barras duplas `//` e prefixos `/` ou `\`), `hash_sha256` hexadecimal em minúsculas (`^[0-9a-f]{64}$`) e `categoria` (`comprovante_adesao`, `comprovante_pagamento`, `recibo_doacao`, `logo_instituicao`, `importacao_contatos`, `anexo_geral`). Registros são imutáveis (`UPDATE`, `DELETE` e `TRUNCATE` bloqueados com `ERRCODE = '55000'`).
- **Vínculos estruturados de arquivos:** adiciona a FK `instituicoes.logo_arquivo_id -> arquivos_anexos(id)` (`PB-051`), validada pelo trigger `instituicoes_validar_logo` para exigir `categoria = 'logo_instituicao'` e `mime_type IN ('image/png', 'image/jpeg', 'image/webp')` (allowlist sem SVG inline), e a coluna única opcional `planos_adesao.comprovante_arquivo_id -> arquivos_anexos(id)` (`PB-020`), validada pelo trigger `planos_adesao_validar_comprovante` para exigir PDF com `categoria = 'comprovante_adesao'`.
- **Recebimentos financeiros (`recebimentos`):** registra exclusivamente pagamentos liquidados (`valor_recebido NUMERIC(14,2) > 0`, `data_pagamento` não futura em `America/Sao_Paulo`, `forma_pagamento`), exigindo `referencia_pix` única ou `comprovante_arquivo_id` (`CHECK`), categoria `comprovante_pagamento` quando houver arquivo anexado, coerência relacional entre contato, plano e competência (via trigger) e imutabilidade financeira (`append-only`). A coluna `destinacao_id` permanece opcional sem FK até a criação de `destinacoes` na `PB-056`.
- **Recibos institucionais (`recibos`):** numeração sequencial livre de colisão via `SEQUENCE recibos_numero_seq` e código automático `LUZ-00001` (sem truncamento acima de 5 dígitos, ex.: `LUZ-100000`) preenchido pelo trigger `recibos_preparar_insercao`, relação 1:1 com `recebimentos(id)`, vínculo com `instituicoes(id)` e `arquivos_anexos(id)` (exigindo PDF `recibo_doacao`) e `snapshot_dados` JSONB não vazio e sanitizado contra dados sensíveis. Recibos são imutáveis após emissão, permitindo apenas o vínculo único inicial de `arquivo_id` quando inseridos sem PDF.
- **Cobertura de integração:** validada em [tests/arquivos-recebimentos-recibos.integration.test.cjs](../tests/arquivos-recebimentos-recibos.integration.test.cjs) (metadados/SHA-256/*path traversal*, allowlist de imagem da logo, vínculos com adesão/recibo, validação cruzada e categoria de comprovante de recebimentos, determinismo de `data_pagamento` sob diferentes `TIME ZONE`, sequência `LUZ-00001`/`LUZ-100000`, sanitização de snapshot e triggers de imutabilidade).

### Outbox transacional e eventos de domínio (`PB-068`)

Os modelos `EventoDominio` (`eventos_dominio`) e `CaixaSaida` (`caixa_saida`) implementam o padrão Outbox: o fato de negócio e a mensagem a publicar são gravados no **mesmo `COMMIT`** da regra que os originou.

- **Gravação atômica por trigger:** cada `INSERT` em `eventos_dominio` cria, pelo trigger `eventos_dominio_enfileirar`, exatamente uma mensagem `pendente` em `caixa_saida` (UNIQUE em `evento_id`). Se a transação da regra de negócio for desfeita, evento e mensagem desaparecem juntos. A aplicação **não insere** em `caixa_saida`: inserções diretas são rejeitadas (`ERRCODE = '55000'`).
- **Uso pelo consumidor (ex.: `PB-013`):** dentro da mesma transação da alteração (`prisma.$transaction`), gravar a mudança de negócio e depois um `EventoDominio` com `tipo` no padrão `<contexto>.<fato>` (ex.: `captacao.etapa_alterada`), `agregadoTipo`/`agregadoId`, `contatoId` quando houver, ator (`usuario` com `atorId` ou `sistema` sem ele), `payload` (objeto JSON) e `correlacaoId`.
- **Evento único em cliques concorrentes:** `chave_deduplicacao` é opcional e única (ex.: `captacao.etapa_alterada:<contatoId>:<versao>`). Uma segunda gravação do mesmo fato aguarda a primeira transação e recebe `23505` (`eventos_dominio_chave_deduplicacao_unica`) se ela confirmar; o consumidor deve tratar esse erro como "já registrado", sem gerar novo evento.
- **Imutabilidade e sanitização:** eventos são append-only (`UPDATE`, `DELETE` e `TRUNCATE` bloqueados). O `payload` reutiliza `eventos_auditoria_contem_dado_sensivel` e rejeita chaves de senha, token, hash, segredo e afins.
- **Ciclo da mensagem:** `pendente` → `processando` (com `bloqueado_ate`) → `publicado` (exige `publicado_em`), ou retorno a `pendente` com novo `disponivel_em` (backoff) e `ultimo_erro`, ou `falhou`. `tentativas` nunca diminui; `evento_id`, `topico` e `criado_em` são imutáveis; mensagem publicada não pode ser alterada. Somente mensagens `publicado` podem ser removidas (limpeza), e `TRUNCATE` é bloqueado.
- **Coleta pelo publicador:** `SELECT ... FROM caixa_saida WHERE situacao = 'pendente' AND disponivel_em <= now() ORDER BY disponivel_em FOR UPDATE SKIP LOCKED`, apoiada pelo índice parcial `caixa_saida_pendentes_idx`. O publicador em si (worker/cron) não faz parte desta entrega.

### Fila durável de trabalhos com SKIP LOCKED (`PB-069` / issue #92)

O modelo `FilaTrabalho` (`fila_trabalhos`) e o serviço [src/lib/job-queue-service.ts](../src/lib/job-queue-service.ts) implementam a fila durável de jobs transacionais no PostgreSQL com reserva concorrente sem disputa e recuperação automática de *leases* expirados. A migration está em [20261228120000_create_fila_trabalhos](../prisma/migrations/20261228120000_create_fila_trabalhos/migration.sql) e a suíte de validação em [tests/job-queue-service.test.ts](../tests/job-queue-service.test.ts) e [tests/fila-trabalhos.integration.test.ts](../tests/fila-trabalhos.integration.test.ts).

- **Estrutura e vínculos:** armazena `tipo` (`<contexto>.<acao>`), `fila` lógica (`padrao` por default), `prioridade` (`0..1000`, menor valor = maior prioridade), `situacao` (`pendente`, `processando`, `concluido`, `falhou`, `cancelado`), `payload` JSONB sanitizado (`NOT eventos_auditoria_contem_dado_sensivel(payload)`), `chave_deduplicacao` opcional com `UNIQUE`, vínculo opcional `evento_dominio_id -> eventos_dominio(id)` (`ON DELETE RESTRICT`), `correlacao_id`, controle de tentativas (`tentativas <= max_tentativas`, `backoff_base_segundos`) e metadados de concessão (`reservado_por`, `reservado_em`, `lease_ate`, `lease_token` como token de *fencing*).
- **Índices parciais de elegibilidade e lease:** `fila_trabalhos_elegiveis_fila_idx` e `fila_trabalhos_elegiveis_global_idx` (`WHERE situacao = 'pendente'`) aceleram a coleta `FOR UPDATE SKIP LOCKED`; `fila_trabalhos_lease_ativo_idx` (`WHERE situacao = 'processando'`) acelera a detecção de *leases* vencidos.
- **Integridade de ciclo de vida:** `CHECK` constraints garantem consistência entre `situacao`, campos de *lease*, timestamps terminais e tentativas restantes em `pendente`. O trigger `fila_trabalhos_controlar_mutacao` bloqueia mutações em identidade/payload, alterações em estados terminais, redução de `tentativas`, salto direto `pendente -> concluido` e `DELETE` de trabalhos ativos (`ERRCODE = '55000'`); `TRUNCATE` é bloqueado por `fila_trabalhos_sem_truncate`.
- **Coleta concorrente e recuperação automática (`job-queue-service.ts`):** `enqueueJob` suporta enfileiramento transacional e idempotente (`ON CONFLICT (chave_deduplicacao) DO NOTHING`); `claimJobs`/`claimNextJob` recuperam *leases* expirados (`recoverExpiredLeases`, também com `FOR UPDATE SKIP LOCKED`) aplicando backoff exponencial (`min(maxBackoff, base * 2^(tentativa - 1))`) ou promovendo a `falhou` ao esgotar `max_tentativas`, e reservam trabalhos elegíveis com geração de novo `lease_token`; `renewJobLease`, `completeJob` e `failJob` exigem titularidade por `(workerId, leaseToken)` impedindo sobrescritas por *workers* zumbis.

### Processo Worker e Agendador (`INFRA-03` / issue #128)

O runtime de processamento assíncrono em background permite executar continuamente a publicação da Outbox, o consumo da fila durável e as rotinas agendadas sem depender de navegador aberto:

- **Relay de Outbox ([src/lib/outbox-relay-service.ts](../src/lib/outbox-relay-service.ts)):** consome `caixa_saida` com `FOR UPDATE OF c SKIP LOCKED` e controle de *lease* (`bloqueado_ate`), recupera mensagens com *lease* expirado aplicando backoff exponencial (ou promovendo a `falhou` ao atingir `maxAttempts`) e encaminha cada evento de domínio de forma transacional e idempotente para `fila_trabalhos` (`tipo = 'outbox.publicar'`, `chave_deduplicacao = 'outbox:<eventoId>'`) antes de marcar `publicado`.
- **Orquestração e Agendador ([src/lib/worker-service.ts](../src/lib/worker-service.ts)):** `runWorkerCycle` e `createWorkerRuntime` integram em um único ciclo: (1) relay da Outbox (`PB-068` / `PB-036` / `PB-040`), (2) agendamento idempotente de campanhas recorrentes vencidas (`PB-031`, via `executeDueCampaign` + `createEmailCampaignTransport`), (3) agendamento idempotente de lotes pendentes de importação CSV/XLSX (`PB-025`, via `processNextPendingImport`), (4) gatilho mensal idempotente de inadimplência (`PB-047`, chave `inadimplencia:reconciliar:<YYYY-MM>`) e (5) execução da fila durável com renovação automática de *lease* (*heartbeat*), zero I/O dentro de `$transaction`, logs estruturados sanitizados (`sanitizeLogData`/`sanitizeJobError`) e encerramento gracioso (`SIGTERM`/`SIGINT`).
- **Entrypoints operacionais:** processo standalone via `npm run worker` / `npm run worker:once` ([scripts/worker.mjs](../scripts/worker.mjs) + [scripts/worker-loader.mjs](../scripts/worker-loader.mjs)) e acionador HTTP protegido `POST /api/internal/worker/run` ([route.ts](../src/app/api/internal/worker/run/route.ts)) autenticado por `CRM_WORKER_SECRET` via `timingSafeEqual` com `cache-control: no-store` e `x-correlation-id`.

---

## 3. Provisionamento de Contas, Autenticação e Contratos de API

### Provisionamento do primeiro administrador (`db:bootstrap-admin`)

Executado via [scripts/bootstrap-admin.mjs](../scripts/bootstrap-admin.mjs):

- Defina `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_EMAIL` e `BOOTSTRAP_ADMIN_PASSWORD` (mínimo 12 caracteres) no ambiente e rode `npm run db:bootstrap-admin`.
- Só funciona quando a tabela `usuarios` está vazia, grava senha em **Argon2id** e registra evento em `eventos_auditoria`.
- Não salve essas variáveis no repositório; remova-as do ambiente após o uso. Para contas já existentes, não execute o bootstrap.

### Login e sessão no servidor (`PB-001`)

- `POST /api/auth/login` valida credenciais Argon2id, registra tentativas e eventos de auditoria; a quinta falha consecutiva para o mesmo e-mail/IP inicia bloqueio de **1 minuto**.
- O login bem-sucedido cria uma sessão revogável, persiste somente o SHA-256 do token e envia o token em cookie `HttpOnly`, `SameSite=Lax` e `Secure` em produção.
- `GET /api/auth/session` valida a sessão e `PUT /api/auth/session` registra atividade; após **30 minutos sem atividade**, a sessão é revogada. `POST /api/auth/logout` revoga a sessão com auditoria.
- O perfil retornado pelo servidor direciona administradores à visão geral e operadores ao funil de captação.

### Solicitação segura de recuperação (`PB-002`) e Redefinição de senha (`PB-003`)

- **`POST /api/auth/recuperar-senha` (`PB-002`):** valida o formato do e-mail antes de consumir cota de rate limit por IP e e-mail normalizado (`HTTP 429` em excesso de tentativas), invalida atomicamente tokens pendentes anteriores de contas ativas e persiste apenas o hash SHA-256. Retorna sempre `HTTP 200` com resposta neutra idêntica para prevenir enumeração de contas; em `NODE_ENV=development`, simula o envio no console com o prefixo `[DEV E-MAIL]`.
- **`GET` e `POST /api/auth/redefinir-senha` (`PB-003`):**
  - A tela de nova senha é aberta pelo link `#redefinir=<token>`, bloqueia o formulário até validar o token com `GET /api/auth/redefinir-senha?token=...` e limpa o token da URL na interface; links expirados, consumidos ou cancelados são recusados (com erro opaco/uniforme também para conta inativa).
  - `POST /api/auth/redefinir-senha` exige token válido e senha com **8 a 1024 caracteres**, com letra maiúscula, minúscula, número e caractere especial (armazenada como Argon2id em formato PHC).
  - Consumo do token, troca da senha, incremento de versão, revogação de todas as sessões ativas e registro de auditoria ocorrem em **uma única transação**, com bloqueio da linha do token para impedir uso concorrente.

### Middleware de requisições idempotentes (`PB-071`)

O modelo `RequisicaoIdempotente` (`requisicoes_idempotentes`) e o wrapper `withIdempotency` ([src/lib/idempotency-service.ts](../src/lib/idempotency-service.ts)) garantem deduplicação transacional de comandos mutáveis da API:

- Exige o cabeçalho `Idempotency-Key` no formato UUID válido, persiste `hash_requisicao` (SHA-256 hexadecimal do payload) com unicidade por `(usuario_id, operacao, chave)` e retenção de 24 horas (`expira_em`).
- Reutilizar a mesma chave com payload diferente ou enquanto a operação original estiver em estado `'processando'` retorna `HTTP 409` (com `Retry-After: 1` quando em processamento); repetições idênticas de requisições concluídas devolvem a resposta consolidada sem reexecutar efeitos colaterais.

### Contatos, Ficha 360°, Interações e Opt-out (`PB-007` a `PB-011`)

- **Listagem, filtros, seleção e CSV (`GET /api/contacts` e `GET /api/users`):** paginação no servidor (`page`, `pageSize`), filtros (`tab`, `donorsOnly`, `enrolled`/`socioInscrito`, `mode`, `q`, `origin`, `owner`, `period`, `funnel`, `status`, `stage`, `ids`), operadores ativos vindos de `usuarios`, exportação CSV em UTF-8 com BOM e separador `;` com nomes oficiais das etapas (`etapas_captacao`). Com `DATABASE_URL` configurada, o PostgreSQL é a única fonte de verdade para contatos, potenciais e base de **Doadores** (`PB-018`), calculando dinamicamente `socioInscrito`, `receivedCount` e `totalReceived` a partir de `planos_adesao` e `recebimentos` (removendo automaticamente a tag `Sócio Inscrito` na confirmação do primeiro pagamento).
- **Cadastro e edição em duas etapas (`POST /api/contacts` e `PATCH /api/contacts/[id]`):** persistência transacional com `withIdempotency`, regra Inbound (`Site`/`Instagram`), bloqueio de duplicidade (`HTTP 409`, inclusive contra excluídos logicamente), controle otimista de concorrência (`versao`), preservação obrigatória da etapa na edição cadastral e trilha em `eventos_auditoria`.
- **Ficha 360° e exclusão lógica (`GET /api/contacts/[id]` e `DELETE /api/contacts/[id]`):** consolida contato, preferência vigente de comunicação, interações, respostas e auditoria; a exclusão exige perfil `Administrador` (`HTTP 403`), usa `withIdempotency`, aplica exclusão lógica (`excluido_em`) com auditoria e expõe `hasFinancialHistoryInDatabase` (`HTTP 409`) para integração com planos/pagamentos.
- **Interações imutáveis (`GET/POST /api/contacts/[id]/interacoes`) e Respostas/Opt-out (`GET/POST /api/contacts/[id]/respostas`):** rotas append-only autenticadas e idempotentes; o registro de `descadastro` aciona atomicamente a trigger `respostas_registrar_descadastro` (`PB-058`).
- **Comprovante Institucional de Adesão em PDF (`PB-020`, `POST/GET /api/contacts/[id]/comprovante-adesao`):** gera documento PDF A4 com dados cadastrais do doador, modalidade, valor pactuado, vencimento e aviso legal explícito informando que o termo de adesão **não comprova liquidação financeira de doação**. Reutiliza a camada central de storage (`INFRA-02`), registra metadados e integridade `SHA-256` em `arquivos_anexos` (`categoria = 'comprovante_adesao'`, `mime_type = 'application/pdf'`), vincula `planos_adesao.comprovante_arquivo_id`, registra auditoria sanitizada e valida o hash `SHA-256` antes de servir o download autenticado.
- **Serviço de Storage de Arquivos e Download Autenticado (`INFRA-02`, `GET /api/arquivos/[id]`):** abstração `StorageProvider` em [src/lib/file-storage.ts](../src/lib/file-storage.ts) com driver de volume local seguro (proteção contra *path traversal*, bloqueio de *symlinks* e nomes determinísticos por categoria + UUID) e driver S3-compatível (AWS S3 / Cloudflare R2 / MinIO) via assinatura **AWS Signature Version 4** nativa (`node:crypto` + `fetch`), selecionável por `CRM_STORAGE_DRIVER=local|s3`. O serviço central [src/lib/file-service.ts](../src/lib/file-service.ts) valida MIME type + *magic bytes*, limites de tamanho por categoria (ex.: 5 MB para `importacao_contatos`), calcula `SHA-256`, persiste metadados em `arquivos_anexos` (`PB-061`) limpando arquivos físicos órfãos em caso de rollback e serve downloads autenticados via [GET /api/arquivos/[id]](../src/app/api/arquivos/[id]/route.ts) com verificação de sessão, RBAC, integridade `SHA-256` e cabeçalhos seguros (`Content-Disposition` sanitizado + RFC 5987, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`).

---

## 4. Arquitetura de Apresentação e Estrutura

```text
prisma/schema.prisma        modelo relacional do Prisma ORM 7
prisma/migrations/          migrations SQL versionadas (constraints, triggers e seeds)
src/generated/prisma/       cliente TypeScript gerado pelo Prisma
src/app/                    entrada App Router, rotas de API, documento, CSS global e CSS isolado de módulos (ex.: losses.css da PB-014 T01)
src/components/             componentes funcionais CRMApp e ViewNode
src/hooks/useCRM.ts         estado React, inicialização e ciclo de vida dos efeitos
src/lib/crm-controller.js   fluxos, modelos de apresentação e eventos migrados
src/lib/view-state.js       estado de apresentação e interface com APIs nativas
src/lib/domain.cjs          regras de domínio originais, Ficha 360° e interações
public/favicon.png          logo e favicon originais
tests/                      domínio, estado, integração PostgreSQL, fluxos no Chrome e comparação visual
docs/                       documentação técnica, guia de code review e cadernos de homologação QA/UX
source-manifest.json        hashes SHA-256 dos arquivos de origem
```

- `ViewNode` converte o modelo de apresentação em elementos React, atributos JSX, objetos de estilo e eventos React. O controlador ([src/lib/crm-controller.js](../src/lib/crm-controller.js)) consulta e atualiza apenas essa árvore de estado, sem alterar o DOM montado; o React faz a renderização e reconciliação preservando estrutura, textos e seletores originais.
- [scripts/import-source.cjs](../scripts/import-source.cjs) registra a transformação inicial e sua procedência em [source-manifest.json](../source-manifest.json); não faz parte do build, instalação ou execução e só deve ser usado para uma nova importação deliberada da fonte original.
- Base da estrutura Next.js: [documentação oficial de instalação e App Router](https://nextjs.org/docs/app/getting-started/installation).

---

## 5. Verificação e Testes

### Checagem estática (TypeScript)

Gere antes o Prisma Client (`src/generated/prisma`) e rode o compilador sem emissão:

```powershell
npm.cmd run db:generate
npx.cmd tsc --noEmit
```

### Suíte automatizada com PostgreSQL (`npm test`)

[scripts/test-with-postgres.cjs](../scripts/test-with-postgres.cjs) usa Docker Compose ([compose.test.yaml](../compose.test.yaml)) para iniciar um **PostgreSQL 16** temporário em `127.0.0.1:55432`, gera o Prisma Client, aplica todas as migrations (`prisma migrate deploy`), executa toda a suíte de testes e remove container e volume ao terminar.

- Requer **Docker Desktop ativo**.
- O banco `crm_test` é descartável e **não altera** a `DATABASE_URL` de desenvolvimento.
- Novos testes de integração devem usar `testWithDatabase` de [tests/helpers/postgres-test.cjs](../tests/helpers/postgres-test.cjs) (cada teste roda em transação com `ROLLBACK` ao final).

### Pipeline completo e testes de navegador / paridade visual

```powershell
npx.cmd tsc --noEmit
npm.cmd test
npm.cmd run build
npm.cmd run test:browser
npm.cmd run test:visual
node --test tests/losses-panel.browser.mjs
```

- Os testes de navegador usam o Chrome em `C:\Program Files\Google\Chrome\Application\chrome.exe` (personalizável via `$env:CHROME_PATH`), sobem servidores e navegadores isolados e não utilizam seu perfil pessoal.
- `test:browser` é independente do protótipo; `test:visual` compara com o protótipo na pasta superior ou em `$env:PROTOTYPE_ROOT`. Resultados e capturas vão para `test-results/` (portas `3108–3110`).
- `tests/losses-panel.browser.mjs` (`PB-014 T01`) é autossuficiente: inicia e encerra automaticamente `next start` em `127.0.0.1:3108` quando `CRM_BROWSER_URL` não está definida, validando em desktop e mobile a exibição da última etapa de captação no Funil de Perdas.
