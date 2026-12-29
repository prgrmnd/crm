# QA #101 — Entrega parcial de mensageria, calendário IANA e opt-out

Responsável: João Victor (Promenis). Rodadas em 24 e 29/12/2026. Referência: [issue #101](https://github.com/prgrmnd/crm/issues/101), CT-07.01, CT-07.02 e CT-07.03 do caderno de homologação.

[Evidências publicadas e manifesto](EVIDENCIAS.md) · [Registro dos checkpoints](REGISTRO.md) · [Achados para triagem](ACHADOS.md).

## Parecer

**Entrega documental parcial, sem aprovação integral dos três casos e sem encerramento da issue.** Reúne evidências manuais online e locais, análise do código e testes oficiais selecionados. Execução com abas do CRM fechadas e bloqueio por opt-out após aprovação foram comprovados localmente. A homologação online equivalente depende da ativação do cron informada por Josué.

Este documento substitui conclusões provisórias dos checkpoints anteriores. O registro de execução conserva as observações e dúvidas depois esclarecidas. Percentuais estimados na conversa não são critérios de aceite.

## Ambiente e rastreabilidade

- Online: URL indicada pelo repositório, https://crm-serejodev.vercel.app, Chrome, Operador Captação 1 (QA). SHA efetivamente publicado não confirmado.
- Local: http://127.0.0.1:3000, Chrome, administrador exclusivo Joao Victor QA local. PostgreSQL 16.16 isolado; banco da UI separado do banco dos testes, sem cópia do banco online.
- Código técnico executado: develop `65cbd2c5790eb3aa8c6fb080ef7acfc1441d7d4b`. Na preparação desta entrega, a API confirmou a mesma ponta de develop e a #101 aberta.
- Node 24.24.0, pnpm 11.25.0, Prisma Client 7.10.0, 19 migrations oficiais em cada banco. Instalação pnpm sem scripts automáticos e sem reprodução integral do package-lock npm; nenhuma dependência declarada alterada.
- CRM e worker em processos separados, transporte `dev`. Endereços `example.invalid` são fictícios; **nenhuma entrega externa de campanha foi validada**.
- Horários de captura/fechamento/reabertura informados pelo usuário. Horários de eventos confrontados com a UI. Não houve gravação contínua do navegador nem acesso aos logs do deploy.
- Campanhas identificadas pelos nomes QA101-R1/R2/L1, versão v1 e competência exibida na auditoria quando disponível. UUIDs internos não foram capturados nesta rodada; não foram inventados para completar o relatório.

R1 online: 24/12, 16h33–18h26 (1h53 decorridos). R2 online: 29/12, 08h30–09h27, mais recuperação às 09h44–09h48. L1 local: 29/12, 10h17–11h56 (1h39 decorridos). Intervalos incluem espera; tempo ativo não medido.

## CT-07.01 — Congelamento e ativação explícita

**Parcial; aceite final bloqueado pela confirmação ponta a ponta no ambiente publicado.**

R1: lista QA101-R1 criada e A/B importados (2 importados, 0 duplicados, 0 inválidos). Após opt-out de A, a revisão das 18h03 mostrou A bloqueado e B elegível. Não houve aprovação na R1. A seção vazia de campanhas não demonstrava ausência de persistência: o painel atualizado na R2 exibiu quatro registros R1 aguardando revisão. Essa evidência corrige a interpretação provisória anterior sobre rascunhos.

R2: aprovação às 08h36 de QA101-R2 — revisão do público, somente B congelado e A bloqueado. Agenda 09h05. C importado às 08h41; lista A/B/C às 08h43; painel manteve um destinatário às 08h46. A contagem ficou estável, mas o detalhe nominal pós-inclusão não foi reaberto e o envio online não ocorreu nessa rodada. Contagem sozinha não prova identidade nominal.

L1: lista QA101-L1 — Mensageria local criada às 10h27, A/B importados às 10h28. Revisão às 10h38: dois elegíveis. Aprovação registrada às 10h39, captura às 10h40: dois destinatários congelados. Execução posterior manteve esses destinatários e revalidou preferências.

As integrações PostgreSQL selecionadas cobriram congelamento, novo membro, rascunho inativo, ativação explícita, nova versão/substituição de agenda, rollback e concorrência. É prova técnica local vinculada ao commit; não substitui conferência manual integrada online.

Pendências: comparar relação nominal após inclusão e execução no deploy; conferir manualmente nova versão/substituição de agenda; retestar integração do editor Novo e-mail, que não ofereceu a lista existente. Nova campanha foi o fluxo que permitiu continuar.

## CT-07.02 — IANA, navegador fechado e opt-out

**Subcenários locais validados; homologação online bloqueada pelo cron.**

R2 online: execução prevista 09h05, fechamento das abas relatado às 08h50, reabertura às 09h09–09h10. Agenda ainda ativa/vencida às 09h16, histórico vazio mesmo após recarga às 09h15. Josué informou às 09h37 que o worker já entrou em develop, mas faltava ativar o cron com `CRM_WORKER_SECRET` no deploy. É bloqueio de infraestrutura confirmado, não defeito demonstrado no algoritmo do calendário. Pausa às 09h19, cancelamento às 09h25 e persistência às 09h27. Não retomar a R2 cancelada.

L1 local, seguindo orientação de Josué para executar o worker em terminal separado:

1. Aprovação às 10h39 com A/B congelados.
2. Opt-out de B às 10h43, após aprovação e antes da execução. Agenda às 10h44: ativa, execução 11h08.
3. Abas locais fechadas às 10h50, computador ligado. Reabertura anunciada às 11h17; painel às 11h20: Concluído.
4. Histórico/auditoria: execução às 11h08, `America/Sao_Paulo`, B bloqueado por `opt_out` e A com falha `aceite_nao_confirmado` no transporte dev. Dois registros, uma tentativa cada, zero aceitos e zero entregues.

A correlação comprova o cenário no ambiente local durante o intervalo relatado sem abas. A tentativa de B representa decisão de bloqueio, sem prova de chamada ao provedor. Agenda Concluído indica processamento encerrado; ocorrência Falhou indica resultado dos destinatários. Nenhuma dessas situações significa entrega bem-sucedida.

Calendário: 13/13 testes oficiais aprovados isoladamente e também dentro da seleção PostgreSQL. Meses 28/29/30/31 dias, bissexto, ordinais, última ocorrência, fronteiras, virada de ano e offsets históricos de São Paulo. Quinta ocorrência é caso da API, não oferecido no seletor observado. A sequência de 256 datas não equivale à recuperação de atrasos pelo worker.

As integrações selecionadas cobriram recuperação sem rajada, idempotência, revalidação de opt-out, pausa/retomada futura, cancelamento e reinício. Pausa/cancelamento manuais da R2 foram de envio único, não prova manual de recorrência.

Pendências: Josué ativar cron e confirmar versão/transporte; nova execução online com navegador fechado; recorrência/atrasos e retomada pela UI publicada. Não remover opt-outs nem usar endereços reais aleatórios para obter entrega.

## CT-07.03 — Histórico, privacidade e auditoria

**Parcial; faltam estados/origens e confirmação da proteção no deploy.**

Recuperação autorizada solicitada em janela anônima às 09h45, resposta genérica na UI; Josué encaminhou conteúdo recebido às 09h46, horário informado pelo usuário. Histórico QA vazio às 09h48 é evidência complementar, pois pode refletir escopo de acesso. Recebimento foi encaminhado pelo titular, sem cabeçalhos/ID do provedor. Nenhuma senha alterada por nós. Captura com link/token de redefinição excluída do conjunto publicável.

Código consultado aplica filtro operacional SQL e defesa em memória para PB-002, inclusive detalhe 404. Oito testes de serviço passaram isoladamente, com mocks da suíte e loader local da função UUID copiada do código oficial. Depois, a integração oficial de histórico passou com PostgreSQL real, incluindo exclusão de recuperação na listagem/detalhe. Isso não certifica o deploy nem a suíte de auditoria que falhou ao montar a massa.

Auditoria L1: competência/agendamento/execução 11h08 e fuso IANA; B Bloqueado, A Falha, motivos formais. Filtro Bloqueados somente B às 11h42; Falhas somente A às 11h43. Detalhes e tentativas de A às 11h45–11h46 e B às 11h49–11h50: uma tentativa e nenhum webhook. Reabertura às 11h56 preservou estados, motivos e horários.

Pendências: Aceito/Entregue e eventos com provedor/simulador controlado; consolidação de campanha/régua/recibo/manual; paginação com massa suficiente; exclusão PB-002 no deploy e escopo administrativo; correção/reteste da fixture de auditoria. A falha local `aceite_nao_confirmado` não foi atribuída à Resend nem convertida em entrega.

## Testes automatizados e ocorrências técnicas

Execução final selecionada: **87 testes, 85 aprovados, 2 falhas, 0 cancelados, 0 pulados**, exit 1, duração runner 62747,7073 ms. Não é a suíte completa do projeto e não está verde. Os 13 testes de calendário já estão incluídos nesses 87; não somar novamente. Os oito testes isolados de serviço são execução distinta.

Com conexão exclusiva ao banco descartável `crm_test`, `CRM_EMAIL_DRIVER=dev` e `TZ=UTC`, da raiz do clone:

```text
node --experimental-strip-types --import ./tests/test-setup.mjs --test --test-concurrency=1 --test-timeout=60000 --test-reporter=spec --test-reporter-destination=../../outputs/qa101/local-integracao-utc.log tests/recurrence-calendar.test.ts tests/campaigns.integration.test.ts tests/campaign-lifecycle.integration.test.cjs tests/campaign-execution.integration.test.cjs tests/gestao-envios.integration.test.cjs tests/historico-opt-out.integration.test.cjs tests/message-history.integration.test.ts tests/occurrence-audit.integration.test.ts tests/worker-scheduler.integration.test.ts
```

Primeira tentativa herdou fuso do Windows, foi interrompida e não compõe o total final. Banco/processo alinhados a UTC; regras institucionais mantidas em São Paulo, relógio do sistema não alterado. Código e testes oficiais não foram editados para obter aprovação.

- **AUD-01:** `tests/occurrence-audit.integration.test.ts:227` insere fixture PB-002 entregue sem campos exigidos por `envios_estado_consistente`; PostgreSQL 23514 interrompe preparação. Não prova exposição de recuperação no produto.
- **WRK-01:** `tests/worker-scheduler.integration.test.ts:555` usa `enviadoPorId` em ArquivoAnexo; schema atual usa `criadoPorId`. Prisma rejeita antes do teste de retomada de importação expirada. Não demonstra falha de campanhas; demais testes do worker têm resultados próprios no log.
- **ENV-01:** instalação pnpm por intervalos recebeu aviso de registry sobre argon2 0.45.1. Login local funcionou. Nenhuma versão trocada; avaliação pelo mantenedor pendente.

## Achados funcionais e encaminhamento

- **UI-01:** Novo e-mail não oferece lista do servidor. R1: lista/contatos existem na origem, seletor vazio após recarga, seleção por contato fora do filtro e rejeição de Salvar e revisar com “Selecione destinatários existentes”. R2 às 08h33 ainda sem lista. Código consultado mantém editor em estado local. Triar/retestar integração; o uso de Nova campanha não corrige esse achado.
- **UI-02:** datas duplicadas em avisos e seção Campanhas de relacionamento vazia apesar de registros no painel E-mails. Contrato/impacto a confirmar; não afirmar perda de dados.
- **INF-01:** cron online inativo confirmado por Josué. Não tratar como defeito do calendário nem aprovar online usando resultado local.

AUD-01, WRK-01 e UI-01 têm minutas de triagem na entrega. Até publicação, não possuem números de issue e não se afirma que foram abertas. Correção, prioridade, eventual transferência de sprint e aceite parcial cabem ao Tech Lead.

## Evidências e preservação

Registro detalhado e capturas originais no pacote para anexar à #101. Nomes distinguem R1/R2 online e L1 local; manifesto SHA-256 confere integridade. Binários, logs brutos, bancos e .env não entram no Git. O pacote não inclui captura com token, credenciais ou banco. Links de anexos só serão declarados publicados após confirmação no GitHub.

- Online: lista QA101-R1 com A/B/C, opt-out de A preservado. R2 cancelada/persistida; rascunhos R1 não aprovados nesta rodada.
- Local: lista QA101-L1 com A/B, opt-out de B preservado; agenda encerrada sem próxima execução; auditoria mantida.
- Antes de retomar, conferir processos locais: terem funcionado não garante que permaneçam ligados.

## Próxima rodada após revisão

1. Josué confirma cron, versão e transporte permitido, sem compartilhar segredos.
2. Triar UI-01/AUD-01/WRK-01; repetir testes afetados após ajustes, preservando resultados anteriores.
3. Campanha nova: comparação nominal pós-inclusão, nova versão, recorrência/atrasos e execução online sem navegador.
4. Completar estados/origens/paginação e privacidade no histórico publicado.
5. Atualizar o mesmo PR/caderno. Aprovação, merge e fechamento da #101 exclusivos do Tech Lead.
