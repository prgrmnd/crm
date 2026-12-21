# Homologação funcional — issue #86

**Estado:** execução registrada para revisão técnica. Homologação com falhas e pendências; não representa aceite integral nem encerramento da issue. Resultados sujeitos à avaliação do Tech Lead e a retestes após correções/complementos.

## Resumo

Execução manual pelo usuário, orientada nesta conversa. Sprint 3 homologando entregas de funis e adesões da Sprint 2. Nenhum teste automatizado, chamada direta de API ou consulta SQL executado pelo assistente nesta entrega.

**Endereço:** https://crm-serejodev.vercel.app/
**Navegador:** Google Chrome no Windows; perfil dedicado e, para concorrência, janela anônima.
**Versão/build publicado:** não informado/verificado.
**Período:** 15–16/12/2026, fuso de referência America/Sao_Paulo.
**Horários:** relatados pelo usuário, exceto quando explicitamente lidos no evento do CRM. Capturas sem relógio não certificam o horário por si.
**Tempo:** Parte A prática, 23h02–00h16, aproximadamente 1h15 conforme decisão do usuário; espera do ambiente separada. Parte B, 10h08–11h05, 57 minutos decorridos, sem presumir esforço ininterrupto.

## Índice de resultados

| Caso | Resultado registrado |
| --- | --- |
| CT-04.01 | PASSOU — cenários funcionais executados; ocorrência de histórico vinculada ao CT-04.02 |
| CT-04.02 | FALHOU — histórico imediatamente vazio; evento Outbox/atomicidade pendentes |
| CT-04.03 | BLOQUEADO — parte visual executada; cancelamento sem massa/comprovação |
| CT-04.04 | BLOQUEADO — fluxo visual executado; comportamento das mensagens pendente |
| CT-05.01 | BLOQUEADO — condições sem pagamento validadas; condição com recebimento não preparada |
| CT-05.02 | FALHOU — prévia exibe Invalid Date; PDF e fluxos executados descritos abaixo |
| CT-05.03 | BLOQUEADO — intervalos validados visualmente; efeitos sobre competências sem massa |

Casos bloqueados incluem partes funcionais concluídas; a classificação significa que faltou comprovar parte dos critérios. Um erro de UI não autoriza presumir corrupção do banco. O erro inicial de carregamento é preservado na cronologia, sem reaplicar bloqueio já superado aos testes posteriores.

## Ocorrência de ambiente antes dos testes

Em 15/12, usuário informou primeiro acesso às 21h53. Erro de carregamento em Funil e Contatos, também relatado no Admin; repetição sem recuperação. Tech Lead informou atualização do banco ainda não aplicada/publicada. Após sua orientação, usuário relatou recuperação às 23h02 e a captura confirmou Funil carregado. A causa e o ajuste são informações repassadas pelo usuário, sem inspeção técnica independente.

Evidências: [erro no funil](https://github.com/user-attachments/assets/e28e91b6-ef5e-45dd-9e66-3739825d683b), [erro em Contatos](https://github.com/user-attachments/assets/5dade473-671b-459b-a34d-cd24dc504507), [reteste do funil](https://github.com/user-attachments/assets/fa86a1ec-4b9b-4d48-a348-dfb24a69458d).

## CT-04.01 — Quadro, Lista, movimentação e concorrência

**Resultado registrado:** PASSOU — cenários funcionais executados; ocorrência de histórico vinculada ao CT-04.02

**Data e horários:** 15/12/2026: 23h08–23h37. 16/12/2026: 10h52–11h05. Horários de eventos da última movimentação: 11h03 na interface; resultado informado às 11h04 e conferência às 11h05.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA), conta 2; Operador Captação 2 (UX), conta 3, somente no cenário de concorrência. Uso da conta UX autorizado pelo usuário.

**Condição inicial e registro testado:** QA86 Teste Funil A, Site/Inbound, criado em Descoberta. Sessões QA normal e UX anônima preparadas segundo orientação; usuários distintos visíveis nos prints iniciais.

**Passos realmente executados:**
1. Conferiu o mesmo contato no Quadro e na Lista.
2. Combinou Site + Aprendizado e descoberta, obtendo o contato; alternou para Quadro mantendo filtros. Com Site + Reconhecimento, obteve zero resultados; limpou e recuperou os dois cadastros então existentes.
3. Conferiu janela estreita, com quatro etapas organizadas em duas linhas; usou Tab para foco e Enter para abrir ficha e ação de movimentação.
4. Percorreu Descoberta → Reconhecimento → Consideração → Decisão, com anotações.
5. Preparou UX para Decisão sem salvar; QA salvou antes para Consideração; UX tentou salvar o formulário anterior, sem recarga conforme sequência orientada. Ficha UX manteve Consideração e apresentou aviso vermelho parcialmente encoberto.
6. Conferiu estado e histórico preservados; na sessão QA atualizada, fez movimento válido final para Decisão e verificou após atualizar/reabrir.

**Resultado esperado:** Quadro/Lista e filtros coerentes; navegação em tela pequena e por teclado; movimentações nas quatro etapas; tratamento de estado antigo sem sobrescrita silenciosa.

**Resultado observado:** Resultados visuais atenderam aos cenários executados. Após a tentativa UX, a alteração QA foi preservada; depois da movimentação final, etapa Decisão e sete registros estavam presentes. O texto do aviso de concorrência ficou encoberto e não foi capturado por extenso.

**Defeito, dependência e limitações:** Janela estreita no desktop, sem teste em celular físico. Perfis das janelas são identificados por prints iniciais e relatos; Responsável do contato não identifica quem está logado. Histórico vazio imediatamente após movimentar é ocorrência separada. Não houve teste direto de banco/API.

**Evidências selecionadas:**
- [CT-04.01_03_lista-filtros-site-descoberta.png](https://github.com/user-attachments/assets/ce625ac1-962e-45f3-b493-8f32fb4c264a)
- [CT-04.01_04_quadro-filtros-site-descoberta.png](https://github.com/user-attachments/assets/db35f35f-c3d3-415d-9a8e-95e2a4b75008)
- [CT-04.01_05_quadro-filtros-sem-resultados.png](https://github.com/user-attachments/assets/c4b928db-f5db-4074-8f25-0acc32e67502)
- [CT-04.01_08_janela-estreita-quatro-etapas.png](https://github.com/user-attachments/assets/155af44f-f5fb-4d88-ad7c-8f96006d39b9)
- [CT-04.01_09_foco-teclado-quadro.png](https://github.com/user-attachments/assets/229154d1-36c7-4810-b45b-55de9873883a)
- [CT-04.01_11_teclado-abre-mover-etapa.png](https://github.com/user-attachments/assets/21cf5e0a-3e45-474d-8157-5e3d0968d093)
- [CT-04.01_14_concorrencia-ux-formulario-preparado.png](https://github.com/user-attachments/assets/76a97ba4-4325-46dd-a7ba-696c6905992f)
- [CT-04.01_15_concorrencia-qa-primeira-alteracao-consideracao.png](https://github.com/user-attachments/assets/3fd01f68-4753-4732-93c2-5186859fb0df)
- [CT-04.01_16_ux-apos-tentativa-estado-qa-preservado.png](https://github.com/user-attachments/assets/c7dec2fe-7c59-4eb1-bedf-0bd1349c8e37)
- [CT-04.01_20_decisao-persistida-historico-sete-registros.png](https://github.com/user-attachments/assets/36ee4e1c-44f0-4180-8acc-ad346e981ff5)

## CT-04.02 — Anotação, repetição, histórico e evento único

**Resultado registrado:** FALHOU — histórico imediatamente vazio; evento Outbox/atomicidade pendentes

**Data e horários:** 15/12/2026: 23h38–23h47. Recorrências do histórico vazio em 16/12 às 10h57 e 11h04, com conferência posterior até 11h05.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador QA para movimentação; Admin Homologação, conta 1, para auditoria.

**Condição inicial e registro testado:** Mesmo contato Funil A, inicialmente em Descoberta; depois nas etapas registradas no CT-04.01.

**Passos realmente executados:**
1. Tentou mover para Reconhecimento sem anotação; formulário exigiu preenchimento.
2. Preencheu anotação e relatou dois cliques rápidos na mesma confirmação às 23h41; número de requisições efetivamente enviadas/aceitas não foi inspecionado.
3. Ficha mudou de etapa, mas exibiu zero registros. Após atualizar/reabrir, mostrou cadastro e uma movimentação.
4. Consultou auditoria no Admin; vazia às 23h46 e ainda vazia após cerca de duas recargas relatadas às 23h47.
5. Nas novas movimentações de concorrência/final de percurso, voltou a observar histórico vazio imediatamente após salvar e recuperação em consulta posterior.

**Resultado esperado:** Anotação obrigatória; preservação e gravação do histórico; confirmação repetida sem efeitos duplicados e exatamente um evento Outbox, gravado junto à operação.

**Resultado observado:** Anotação vazia foi bloqueada. Alterações e histórico foram recuperados após recarga, sem duplicidade visível na timeline da primeira operação repetida. A ficha imediatamente após salvar omitiu o histórico. Auditoria vazia impediu a confirmação interna pelo caminho sugerido pelo Tech Lead.

**Defeito, dependência e limitações:** [#155](https://github.com/prgrmnd/crm/issues/155): histórico vazio até recarregar. DEP-01: obter comprovação de evento único/atomicidade. Não declarar falha de GiST/SQL, perda definitiva ou ausência de eventos no banco. O período verde/carregando do botão foi relato, não gravação técnica.

**Evidências selecionadas:**
- [CT-04.02_01_anotacao-obrigatoria.png](https://github.com/user-attachments/assets/8f3e81f0-e3a8-4dd5-bea2-20b93050bd6e)
- [CT-04.02_03_apos-duplo-clique-etapa-alterada-historico-vazio.png](https://github.com/user-attachments/assets/1112ccb9-7fe4-4827-a823-eb1e727ed7e0)
- [CT-04.02_04_apos-atualizar-historico-dois-registros.png](https://github.com/user-attachments/assets/e655183e-a84b-48c5-88a9-1cc19cfaad61)
- [CT-04.02_06_admin-auditoria-vazia-apos-recarregar.png](https://github.com/user-attachments/assets/38e81e05-51bc-46d8-9be2-304dbdc86df7)
- [CT-04.01_19_movimentacao-final-decisao-historico-vazio.png](https://github.com/user-attachments/assets/f9130062-a948-4c4c-ac06-93bc0964a308)
- [CT-04.01_20_decisao-persistida-historico-sete-registros.png](https://github.com/user-attachments/assets/36ee4e1c-44f0-4180-8acc-ad346e981ff5)

## CT-04.03 — Perdas, última etapa e cancelamento

**Resultado registrado:** BLOQUEADO — parte visual executada; cancelamento sem massa/comprovação

**Data e horários:** 15/12/2026: 23h50–23h53.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA).

**Condição inicial e registro testado:** Contato Funil A em Reconhecimento, sem mensagens agendadas identificadas/preparadas.

**Passos realmente executados:**
1. Abriu Registrar perda; motivo Sem interesse veio pré-selecionado.
2. Escolheu Outros, tentou confirmar sem observação e recebeu Preencha este campo.
3. Preencheu observação, confirmou saída e conferiu ficha/histórico.
4. Abriu Funil de perdas, conferiu cinco etapas, contato em Perda registrada e última etapa Reconhecimento do problema.

**Resultado esperado:** Motivo obrigatório, texto exigido em Outros, preservação da última etapa/histórico e cancelamento dos envios agendados.

**Resultado observado:** Outros sem texto foi recusado; saída, painel, última etapa e três eventos de histórico preservados foram demonstrados.

**Defeito, dependência e limitações:** DEP-02: sem mensagens agendadas não se comprova cancelamento. Tentativa sem motivo não executada: seletor trouxe valor inicial. Não assumir que a mera saída cancelou mensagens inexistentes.

**Evidências selecionadas:**
- [CT-04.03_02_outros-exige-observacao.png](https://github.com/user-attachments/assets/1416c92a-8954-49f4-8a00-113c859584bc)
- [CT-04.03_03_perda-registrada-historico-preservado.png](https://github.com/user-attachments/assets/f83adf60-4fe2-4a5a-bd4a-d94f134d74fb)
- [CT-04.03_04_painel-perdas-ultima-etapa-preservada.png](https://github.com/user-attachments/assets/644acd88-8cbe-4db3-9d27-d45eaef760ea)

## CT-04.04 — Agendamento e retorno à captação

**Resultado registrado:** BLOQUEADO — fluxo visual executado; comportamento das mensagens pendente

**Data e horários:** 15/12/2026: 23h55–23h59; 16/12/2026: 00h05–00h16. Evento de retomada às 00h13; usuário informou o resultado às 00h14.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA).

**Condição inicial e registro testado:** Contato Funil A em Perda registrada, última captação Reconhecimento.

**Passos realmente executados:**
1. Selecionou Retomada agendada. Campo de data obrigatório apareceu, com valor inicial 16/12.
2. Data vazia recebeu Preencha este campo. Depois, com 04/12/2026, tentativa recebeu O valor deve ser 16/12/2026 ou posterior.
3. Selecionou 17/12/2026 pelo calendário e salvou; reabriu após recarga e conferiu data/etapa preservadas.
4. Acionou Retomar cadência, manteve Reconhecimento e informou motivo.
5. Conferiu saída da situação Fora da cadência, evento de retorno, histórico preservado e cartão novamente em Reconhecimento no funil ativo.

**Resultado esperado:** Exigir data futura, persistir sem disparo automático e retornar à captação sem reativar mensagens canceladas.

**Resultado observado:** Data ausente/passada bloqueadas e data futura aceita. Agendamento e retorno foram preservados visualmente. O histórico continha cinco eventos após retorno.

**Defeito, dependência e limitações:** DEP-02: envio automático e não reativação sem comprovação de mensagens. Formulário aberto antes da meia-noite; o mínimo nativo 16/12 foi observado depois da virada. Igualdade com o dia atual não foi testada; não concluir teste estritamente futuro no limite hoje/amanhã. Digitação de data teve dificuldade relatada, sem causa diagnosticada.

**Evidências selecionadas:**
- [CT-04.04_05_retomada-data-vazia-validacao.png](https://github.com/user-attachments/assets/a58741cd-4e83-4f98-afdb-a0654b2d58f6)
- [CT-04.04_08_data-passada-recusada.png](https://github.com/user-attachments/assets/6075f779-86e3-4e6a-b29a-1aa7e6b3c7be)
- [CT-04.04_10_retomada-agendada-ficha-apos-salvar.png](https://github.com/user-attachments/assets/9b51bf3d-595c-40a0-b83c-eed568ffafc4)
- [CT-04.04_12_retomada-data-preservada-apos-reabrir.png](https://github.com/user-attachments/assets/db91bd37-0e98-40bf-bbbe-96500d58313b)
- [CT-04.04_14_retorno-confirmado-ficha-historico.png](https://github.com/user-attachments/assets/8fad022b-f991-453d-a6e7-21a9850add6e)
- [CT-04.04_16_retorno-no-quadro-captacao.png](https://github.com/user-attachments/assets/e31659a9-73eb-482e-8401-7195ee5a96e5)

## CT-05.01 — Sócio Inscrito e consulta de doadores

**Resultado registrado:** BLOQUEADO — condições sem pagamento validadas; condição com recebimento não preparada

**Data e horários:** 16/12/2026: 10h24 e 10h34–10h44; observação adicional no contato B às 10h49.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA).

**Condição inicial e registro testado:** Contato Adesão A com plano Recorrente R$50/dia28, sem recebimento; depois Suspenso. Contato B Pontual R$25 também sem pagamento.

**Passos realmente executados:**
1. Conferiu A em Doadores como Ativo e Sócio Inscrito, recebido R$0 e texto Nenhuma doação financeira registrada.
2. Após suspensão, conferiu manutenção da tag na ficha.
3. Reabriu consulta, filtrou Suspenso e conferiu A como Suspenso/Sócio Inscrito, recebido R$0.

**Resultado esperado:** Adesão sem pagamento recebe tag, inclusive quando suspensa; doador com pagamento anterior não recebe tag, com remoção dinâmica no primeiro recebimento.

**Resultado observado:** Tag correta nas condições Ativo sem pagamento e Suspenso sem pagamento. Filtro Suspenso retornou A e preservou os dados.

**Defeito, dependência e limitações:** DEP-03: não havia massa identificada com pagamento anterior e nenhum pagamento foi criado neste roteiro. Não testadas remoção após primeiro pagamento nem exclusão da tag em antigo doador com recebimento.

**Evidências selecionadas:**
- [CT-05.01_01_doador-sem-pagamento-socio-inscrito.png](https://github.com/user-attachments/assets/87ad103e-6233-4f58-925b-c7b6ddc85a70)
- [CT-05.03_03_suspensao-registrada-tag-socio-inscrito.png](https://github.com/user-attachments/assets/9e953fba-f245-4caa-a2cf-5826498721d0)
- [CT-05.01_02_filtro-suspenso-mantem-socio-inscrito.png](https://github.com/user-attachments/assets/564d22e7-4fc9-4168-bb4d-693c8e2fbd7b)

## CT-05.02 — Adesão, vencimento, receita e PDF

**Resultado registrado:** FALHOU — prévia exibe Invalid Date; PDF e fluxos executados descritos abaixo

**Data e horários:** 16/12/2026: 10h08–10h30 (Recorrente/PDF); 10h48–10h51 (Pontual). Eventos: conversão A 10h21, emissão PDF 10h29, conversão B 10h49.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA).

**Condição inicial e registro testado:** QA86 Teste Adesão A e B, PF, Indicação/Inbound, Decisão de doação, e-mails sintéticos distintos. Comparação financeira visual antes às 10h10 e depois às 10h23/10h51.

**Passos realmente executados:**
1. Criou contato A e registrou linha de base dos indicadores financeiros zerados.
2. Abriu adesão, inspecionou Recorrente e seletor de dias com opções 1 a 28 e placeholder. Alternou Pontual, conferiu ausência de vencimento e recusa de valor zero (mínimo 0,01).
3. Em Recorrente/R$50 sem vencimento, confirmação exigiu seleção do dia. Depois confirmou no dia28; ficha mostrou plano e tag.
4. Consultou financeiro: recebido continuou R$0,00.
5. Abriu prévia do comprovante: dados do plano corretos, mas Adesão: Invalid Date. Aviso legal presente.
6. Baixou PDF, download concluído às 10h29; abriu documento de uma página às 10h30. Data da adesão válida 16/12/2026 10h21, valor/modalidade/vencimento corretos e aviso expresso de não comprovar pagamento.
7. Criou contato B separado e confirmou Pontual R$25, sem vencimento; financeiro continuou zerado.

**Resultado esperado:** Suporte Pontual/Recorrente, vencimento recorrente de 1 a 28, adesão sem receita fictícia e PDF com dados corretos e aviso de não comprovar liquidação.

**Resultado observado:** Duas modalidades válidas salvas. Restrições visuais e vencimento obrigatório observados. Indicador recebido não aumentou. Download/PDF de uma página com dados e aviso corretos. A prévia HTML exibiu data inválida, enquanto o PDF trouxe data válida.

**Defeito, dependência e limitações:** [#156](https://github.com/prgrmnd/crm/issues/156): Invalid Date na prévia. Não atribuir esse erro ao PDF. Limite1 apenas inspecionado como opção; plano foi salvo no limite28. Vencimentos0/29 não foram submetidos pela UI restrita. Comparação de caixa é visual; storage/hash do servidor não auditados. Hash local, quando calculado, não comprova hash armazenado no servidor.

**Evidências selecionadas:**
- [CT-05.02_03_financeiro-antes-adesao.png](https://github.com/user-attachments/assets/f75e6c4c-91ff-4d3d-b055-246669d1725b)
- [CT-05.02_05_seletor-vencimento-limite28.png](https://github.com/user-attachments/assets/3a76fa44-a1b2-4dac-9b0b-c2ce738c85b6)
- [CT-05.02_06_seletor-vencimento-inicio1-placeholder.png](https://github.com/user-attachments/assets/02c9cd62-202a-4300-9ed9-aba8d7fd75dd)
- [CT-05.02_08_pontual-valor-zero-recusado.png](https://github.com/user-attachments/assets/00700481-75ce-4683-bf7f-066e9e1380ff)
- [CT-05.02_09_recorrente-vencimento-obrigatorio.png](https://github.com/user-attachments/assets/3f50bedb-70ba-4935-809d-66be552ed38c)
- [CT-05.02_10_adesao-recorrente50-dia28-confirmada.png](https://github.com/user-attachments/assets/2864a9c9-6f0e-4d8a-a4ad-28cc9cd2fa10)
- [CT-05.02_11_financeiro-apos-adesao-recebido-zero.png](https://github.com/user-attachments/assets/e87fd33e-f0e4-4605-989d-fbc66785abce)
- [CT-05.02_13_comprovante-adesao-invalid-date.png](https://github.com/user-attachments/assets/03a0d93d-39a9-41ce-9209-be385c824ab7)
- [CT-05.02_17_pdf-plano-data-valida-aviso-legal.png](https://github.com/user-attachments/assets/b7622b47-f1c4-47fd-8871-b577b6335c07)
- [CT-05.02_19_adesao-pontual25-confirmada.png](https://github.com/user-attachments/assets/56147d22-a373-415b-b183-69488264eb49)
- [CT-05.02_20_financeiro-apos-pontual-recebido-zero.png](https://github.com/user-attachments/assets/550f8368-4a07-45e7-894a-6f41bf4a0b95)

## CT-05.03 — Suspensões e integridade temporal/financeira

**Resultado registrado:** BLOQUEADO — intervalos validados visualmente; efeitos sobre competências sem massa

**Data e horários:** 16/12/2026: 10h32–10h44. Evento de suspensão às 10h34; tentativa sobreposta 10h37 e mensagem vista após rolar às 10h41.

**Ambiente:** endereço/navegador/versão conforme cabeçalho.

**Perfil utilizado, sem senha:** Operador Captação 1 (QA).

**Condição inicial e registro testado:** Plano Recorrente do contato A: R$50/dia28, inicialmente Ativo, sem suspensão nem recebimento. Não havia competências/cobranças antigas preparadas; indicadores financeiros exibiam zero.

**Passos realmente executados:**
1. Abriu Alterar status e conferiu nenhuma suspensão existente.
2. Registrou intervalo 16/12/2026 a 30/12/2026 com motivo, obtendo Suspenso e tag mantida.
3. Reabriu histórico, que continha um intervalo persistido. Tentou 20/12 a 31/12, parcialmente sobreposto.
4. Mensagem superior: Já existe uma suspensão sobreposta para este plano. Histórico manteve um intervalo.
5. Tentou início16/12 e fim15/12; mensagem O fim da suspensão deve ser posterior ao início.
6. Após orientação de recarga, consulta filtrada Suspenso mostrou o contato/tag/recebido0.

**Resultado esperado:** Bloquear sobreposição e intervalos inválidos; inativar competências agendadas no período; preservar débitos anteriores, pagamentos e histórico.

**Resultado observado:** Suspensão válida aceita, sobreposição parcial e fim anterior recusados; único intervalo original preservado; situação e tag coerentes na consulta.

**Defeito, dependência e limitações:** DEP-04: sem competências agendadas e débitos anteriores, não foi possível provar os efeitos financeiros. GiST não foi inspecionado diretamente. Intervalos adjacentes, totalmente contidos e fim igual ao início não testados. Não atribuir falha a ausência inicial de popup: a mensagem existia acima do recorte.

**Evidências selecionadas:**
- [CT-05.03_01_formulario-suspensao-sem-historico.png](https://github.com/user-attachments/assets/a34b4b34-902c-493e-8da0-ac5e506547a7)
- [CT-05.03_03_suspensao-registrada-tag-socio-inscrito.png](https://github.com/user-attachments/assets/9e953fba-f245-4caa-a2cf-5826498721d0)
- [CT-05.03_04_sobreposicao-preenchida-antes-confirmar.png](https://github.com/user-attachments/assets/3b46b423-99c1-4802-a76d-5e362a7a28fd)
- [CT-05.03_06_sobreposicao-recusada-mensagem.png](https://github.com/user-attachments/assets/2e9ef9f3-acdf-4c43-84f7-a8d868e57385)
- [CT-05.03_07_fim-anterior-inicio-recusado.png](https://github.com/user-attachments/assets/1742837f-2a64-4295-b7da-ed7b493a1393)
- [CT-05.01_02_filtro-suspenso-mantem-socio-inscrito.png](https://github.com/user-attachments/assets/564d22e7-4fc9-4168-bb4d-693c8e2fbd7b)

## Pendências para avaliação do Tech Lead

- DEP-01: auditoria Admin vazia; comprovação de evento Outbox único e atomicidade.
- DEP-02: preparar mensagens agendadas/consulta para cancelamento, ausência de envio na retomada agendada e não reativação no retorno.
- DEP-03: massa com pagamento anterior para verificar tag e remoção no primeiro recebimento. Não foi criado pagamento para fabricar cenário.
- DEP-04: plano com competência agendada no intervalo e débitos anteriores para conferir inativação/preservação.

A pendência de executar dois operadores foi superada na parte prática: conta UX identificada, autorizada pelo usuário e utilizada. O texto exato do aviso de conflito não foi capturado; a alteração QA permaneceu no estado final.

## Evidências e encaminhamento

As evidências selecionadas foram anexadas em comentários da issue #86: 45 imagens e um PDF, hospedados fora do histórico Git. Os links abaixo apontam para esses anexos. Esta entrega altera somente Markdown. Merge e fechamento da issue ficam com o Tech Lead.

PDF gerado e anexado: [comprovante de adesão A](https://github.com/user-attachments/files/36444987/CT-05.02_comprovante-adesao-a.pdf).
A cronologia detalhada de preparação, execução e retestes foi consolidada nos casos acima; as capturas originais e o registro de trabalho permanecem preservados localmente.
Defeitos registrados: [#155 — histórico vazio até recarregar](https://github.com/prgrmnd/crm/issues/155) e [#156 — Invalid Date na prévia](https://github.com/prgrmnd/crm/issues/156). As issues incluem passos, esperado, observado, impacto e evidências. As correções exigem reteste; nenhuma correção de aplicação foi implementada nesta entrega documental.

## Fontes

- [Issue #86](https://github.com/prgrmnd/crm/issues/86), escopo e critérios reconferidos em 15/12/2026.
- [Caderno QA — Ciclo 2](https://github.com/prgrmnd/crm/blob/develop/docs/homologacao-qa.md), mesma consulta.
- [Documentação técnica](https://github.com/prgrmnd/crm/blob/develop/docs/documentacao-tecnica.md), dependências PB-012 a PB-021 consultadas durante preparação.
- POP fornecido pelo usuário e preservado localmente; orientações posteriores do Tech Lead: commit em inglês, referência neutra à issue, anexos fora do histórico Git; fechamento e merge pelo Tech Lead. Respostas do Josué fornecidas pelo usuário e evidências da sessão.

## Comentários de evidências na issue

- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773684594)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773743929)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773748003)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773755816)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773760404)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773771545)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773775685)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773785099)
- [Grupo de evidências](https://github.com/prgrmnd/crm/issues/86#issuecomment-7773789377)
