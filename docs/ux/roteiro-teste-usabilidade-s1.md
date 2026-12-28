# Roteiro Prático — Teste Moderado de Usabilidade (Sprint 1)

| Ciclo | Issue | Responsável | Telas avaliadas |
| :--- | :---: | :---: | :--- |
| 1 — Homologação UX da Sprint 1 | `#64` (`UX-01.1`) | `UX-01` | Login, Recuperação de senha, Listagem de Contatos e Ficha 360° |

| Duração | Participantes | Versão do roteiro | Última atualização |
| :--- | :--- | :---: | :---: |
| 50–60 min, em 2 blocos de 25–30 min (ver §4) | Mínimo 2 operadores + 1 administrador por rodada | `1.0` | `08/12/2026` |

Este roteiro foi escrito a partir da implementação real (Next.js + PostgreSQL) e não do protótipo estático. Todos os textos entre aspas são os que a interface exibe hoje e servem de referência para o moderador conferir o que o participante viu.

---

## 1. Objetivo

Observar operadores reais executando as tarefas da Sprint 1 e responder a três perguntas:

1. O participante **entra no sistema e se recupera de uma senha esquecida** sem ajuda?
2. Ele **encontra um contato, entende a listagem e abre a ficha** sem se perder em abas, filtros ou paginação?
3. A **Ficha 360°** comunica dados, histórico, estado de opt-out e ações disponíveis com clareza?

O resultado alimenta o [Relatório de Usabilidade — Ciclo 1](./relatorio-usabilidade-s1.md) e as Issues de correção. Este roteiro **não** substitui a auditoria de responsividade e estados vazios (`UX-01.2` / `#65`), que cobre `768px`, `1280px`, textos longos e todos os *empty states*.

**Fora de escopo desta sessão:** cadastro completo em 2 etapas e regra Inbound (tratados no Anexo A, opcional), funis Kanban, financeiro, relatórios, impressão A4 e envio real de e-mail.

> **O que foi executado na rodada de 09/12/2026:** apenas o **Bloco A — Acesso** (`UX-01.01`: login, erro de credencial, bloqueio temporário, recuperação/redefinição de senha e navegação inicial por perfil), em desktop e mobile. O **Bloco B** (Listagem de Contatos e Ficha 360°) permanece como roteiro para as sessões de `UX-01.02`/`UX-01.03` e não produziu resultado no relatório do Ciclo 1.

---

## 2. Pré-requisitos

### 2.1 Ambiente

- [ ] Instância acessível: `https://crm-serejodev.vercel.app` **ou** ambiente local com `DATABASE_URL` ativo (`npm run dev` em `127.0.0.1:3000`).
- [ ] Migrations aplicadas e aplicação abrindo sem erro de console.
- [ ] Duas contas de teste ativas: `Administrador` e `Operador de Captação` (criadas via `bootstrap-admin` / tela **Usuários e acessos**).
- [ ] Uma terceira conta descartável para o teste de bloqueio por tentativas (evita travar a conta do participante).
- [ ] Console do servidor aberto para capturar o log `[DEV E-MAIL] Recuperação para: <email> | Token (link): <token>`.

> **Atenção:** não há envio SMTP real. No ambiente local o link só existe no log do servidor; na Vercel, no log da função. Avise o participante **antes** da tarefa de recuperação que o e-mail é simulado nesta rodada — caso contrário ele ficará esperando uma mensagem que nunca chega, e o atrito observado será do ambiente, não da interface.

### 2.2 Massa de dados mínima

Prepare com `QA-01` antes da sessão:

| Item | Para que serve |
| :--- | :--- |
| 12+ contatos, sendo ao menos 6 na primeira página | Paginação e seleção em lote |
| 1 contato com nome e e-mail muito longos | Quebra de linha na listagem e na ficha |
| 1 contato sem e-mail (só telefone) | Checkbox de e-mail desabilitado |
| 1 contato com opt-out ativo | Badge "Descadastrado" e aviso na ficha |
| 1 doador com plano e contribuições | Ações "Registrar doação", "Comprovante de adesão" |
| 1 contato com **zero** interações | Estado vazio da linha do tempo |
| 1 contato com histórico longo (10+ eventos) | Rolagem da linha do tempo |
| Contatos em origens diferentes (Indicação, Site, Instagram) | Filtro por origem e regra Inbound |

### 2.3 Dispositivos

- **Sessão moderada:** mobile real `375 × 812` e desktop `1280 × 800` (ou `1440 × 900`).
- **Auditoria separada (`#65`):** `768 × 1024` e `1440 × 900`.
- Navegador atualizado, zoom em 100%, sem extensões que alterem contraste.

### 2.4 Materiais

- Cronômetro e planilha de coleta (seção 12).
- Cartão com as credenciais de teste (não ditar senha em voz alta).
- Termo de consentimento (gravação de tela/voz, uso interno, anonimização).
- Nomenclatura de evidências: `s1-<tela>-<largura>-<participante>-<nn>.png` (ex.: `s1-contatos-375-p1-01.png`).

---

## 3. Papéis e condução

| Papel | Responsabilidade |
| :--- | :--- |
| **Moderador** | Lê os cenários, controla o tempo, não ensina o caminho |
| **Observador** | Cronometra, anota hesitações e falas literais, captura evidências |
| **Participante** | Executa as tarefas pensando em voz alta |

**Regras de neutralidade:**

1. Leia o cenário e pare. Não aponte elementos, não diga "clique em...".
2. Se o participante travar por **90 segundos** sem progresso, pergunte: "O que você está procurando agora?". Se ainda assim não avançar, ajude e registre **"ajuda do moderador"** — a tarefa deixa de contar como concluída sem ajuda.
3. Nunca diga que uma tela "está errada". Pergunte: "O que você esperava que acontecesse?".
4. Registre falas literais entre aspas; elas valem mais que a interpretação do moderador.
5. Não preencha dados reais de doadores. Use a massa de teste.

**Escala de severidade (idêntica à de [`docs/homologacao-ux.md`](../homologacao-ux.md#1-instruções-de-uso-severidade-e-critérios-de-aprovação)):**

| Severidade | Critério prático |
| :--- | :--- |
| `Crítico` | Impede concluir a tarefa, esconde ação essencial ou sugere interpretação financeira errada |
| `Alto` | Exige ajuda do moderador, quebra layout em `375`/`768` ou inviabiliza teclado |
| `Médio` | Gera hesitação, clique extra ou microcopy confusa, mas a tarefa é concluída |
| `Cosmético` | Espaçamento, alinhamento ou contraste secundário |

---

## 4. Agenda da sessão

| Bloco | Tema | Tempo |
| :--- | :--- | :---: |
| 0 | Abertura, consentimento e aquecimento | 5 min |
| 1 | Login e navegação inicial | 8 min |
| 2 | Recuperação e redefinição de senha | 10 min |
| 3 | Listagem de Contatos | 12 min |
| 4 | Ficha 360° | 12 min |
| 5 | Fechamento e perguntas abertas | 5 min |
| A | Anexo opcional — cadastro em 2 etapas | +10 min |

O padrão oficial de [`docs/homologacao-ux.md`](../homologacao-ux.md#3-pré-requisitos-de-ambiente-participantes-e-dispositivos) prevê **15–30 min por participante**. Como esta rodada cobre quatro telas em duas resoluções, ela é dividida em dois encontros de 25–30 min, cortando entre os blocos 2 e 3:

- **Bloco A — Acesso:** abertura, login, navegação inicial, recuperação e redefinição.
- **Bloco B — Relacionamento:** listagem de contatos e Ficha 360°.

Se a instituição exigir o limite de 30 min em sessão única, execute apenas o Bloco B com o participante e valide o Bloco A em outro horário.

---

## 5. Bloco 0 — Abertura (5 min)

**Fala sugerida:**

> "Obrigado por participar. Vamos testar o sistema, não você: não existe resposta errada. Por favor, use o sistema como usaria no seu dia e vá falando em voz alta o que está pensando, o que procura e o que não entendeu. Eu não vou poder ajudar durante as tarefas; se eu ficar quieto, é para não atrapalhar. Podemos gravar a tela e o áudio? O material é interno, e seu nome não aparece no relatório."

Checklist:

- [ ] Consentimento registrado.
- [ ] Participante sabe que o e-mail de recuperação é simulado hoje.
- [ ] Participante sabe que pode desistir a qualquer momento.
- [ ] Áudio/vídeo e cronômetro prontos.

---

## 6. Bloco 1 — Login e navegação inicial (8 min)

### T1.1 — Entrar no sistema

**Cenário para ler:** "Você acabou de receber suas credenciais de acesso. Entre no sistema."

**Referência da tela:** eyebrow "Bem-vindo ao nosso espaço", título "Que bom ter você aqui.", campos "Seu e-mail" e "Sua senha", botão "Entrar no nosso espaço", link "Esqueci minha senha".

**Observar:**

- Encontra os campos sem procurar? Usa `Tab` ou o mouse?
- Entende que "Entrar no nosso espaço" é o botão de ação?
- A tela de login deixa claro que **não existe autocadastro** (não há link "Criar conta")? Pergunte depois: "Como você pediria acesso se fosse uma pessoa nova?"
- No mobile `375`: o painel institucional (lado esquerdo) some ou empurra o formulário para baixo? O formulário cabe sem rolagem excessiva?

**Critério de sucesso:** login concluído sem ajuda e sem erro de digitação não corrigido.

### T1.2 — Erro de credencial

**Cenário:** "Saia do sistema e entre novamente, mas digite a senha errada de propósito."

**Referência:** mensagem `"E-mail ou senha inválidos."` no bloco de erro (`role="alert"`).

**Observar:**

- A mensagem aparece perto dos campos ou fora do campo de visão?
- O participante entende que o problema é a credencial e não uma falha do sistema?
- A mensagem revela se o e-mail existe? (**deve ser neutra**)
- O foco volta para o campo de senha? A senha digitada é limpa?
- Há opção de mostrar/ocultar a senha? (observar; se não houver, registrar como candidato a `Médio` no mobile)

### T1.3 — Bloqueio por tentativas (conta descartável)

**Cenário:** "Tente entrar mais algumas vezes com a senha errada até o sistema bloquear."

**Referência:** após **5 tentativas** em **1 minuto**, a API responde `429` e a tela exibe `"Muitas tentativas de acesso. Aguarde antes de tentar novamente."`

**Observar:**

- O participante entende **quanto tempo** precisa esperar? A tela mostra contagem regressiva ou apenas o texto?
- Ele tenta novamente imediatamente e se frustra?
- A mensagem diferencia bloqueio de credencial inválida?

> Este teste **não** deve ser feito na conta que será usada nos blocos seguintes.

### T1.4 — Navegação inicial por perfil

**Cenário (operador):** "Mostre onde você começaria o trabalho de hoje e explique o que cada item do menu significa para você."

**Cenário (administrador):** "Faça o mesmo. Depois compare o seu menu com o de um operador."

**Referência:**

- Operador cai em **Funil de captação** e vê: Funil de captação, Funil de perdas, Contatos, Doadores, Listas e campanhas, E-mails, Doações e pendências.
- Administrador vê também: Visão geral, Relatórios, Usuários e acessos, Histórico de auditoria — e cai em **Visão geral**.
- No mobile, o menu fica atrás do botão de hambúrguer (`aria-label="Abrir ou fechar menu"`).

**Observar:**

- O participante encontra **Contatos** rapidamente?
- Algum item do menu é interpretado errado ("Funil de perdas" como relatório? "Listas e campanhas" como e-mail?)? Registre a fala literal.
- O item ativo (`aria-current="page"`) é perceptível?
- Ao abrir o menu no mobile, ele fecha sozinho ao navegar? O conteúdo fica acessível atrás do menu?
- Existe alguma opção "morta" ou que leve a uma tela vazia inesperada?

**Critério de sucesso:** identifica a tela inicial e chega a Contatos em menos de 20 s, sem ajuda, explicando os menus sem confundi-los.

---

## 7. Bloco 2 — Recuperação e redefinição de senha (10 min)

### T2.1 — Solicitar recuperação

**Cenário:** "Você esqueceu a sua senha e precisa voltar a acessar o sistema. Resolva isso sem a minha ajuda."

**Referência:** link "Esqueci minha senha" → modal "Vamos recuperar seu acesso" → texto "Informe o e-mail cadastrado para receber as instruções." → campo "E-mail de recuperação" → botão "Enviar instruções" → modal "Confira sua caixa de entrada" com "Se o e-mail estiver cadastrado, você receberá as instruções de recuperação." e botão "Voltar ao acesso".

**Observar:**

- Encontra o link na tela de login?
- Entende que precisa informar **o e-mail cadastrado**, e não criar uma conta nova?
- O modal sobrepõe o login sem esconder o contexto?
- Entende a mensagem final? Pergunte: "O que essa mensagem está te dizendo?"
- A mensagem deixa claro que o envio é **condicional** ("Se o e-mail estiver cadastrado") sem revelar se a conta existe?
- No mobile `375`, o modal cabe na tela e o botão "Enviar instruções" fica alcançável?

### T2.2 — E-mail inexistente e e-mail inválido

**Cenário A:** "Agora tente recuperar com um e-mail que não está cadastrado."

**Cenário B:** "Tente com um texto que não é e-mail (ex.: `maria`)."

**Referência:**

- E-mail inexistente → mesma mensagem neutra de sucesso.
- Formato inválido → `"Informe um e-mail válido."`

**Observar:**

- O participante percebe que a resposta é a mesma nos dois casos de existência? (proteção contra enumeração)
- A mensagem de formato inválido diz **como corrigir**?
- Ele tenta novamente no lugar certo?

**Critério de sucesso:** conclui a solicitação e explica com as próprias palavras que "se o e-mail existir, chegará uma mensagem".

### T2.3 — Abrir o link e definir nova senha

**Preparação:** copie o token do log do servidor e abra `#redefinir=<token>` em uma aba, ou entregue o link ao participante.

**Cenário:** "Este é o link que chegou no seu e-mail. Use-o para voltar a acessar o sistema."

**Referência:** título "Uma nova senha", texto "Escolha uma senha para voltar a cuidar dos nossos laços.", campos "Nova senha" e "Confirme a nova senha", botão "Salvar nova senha", link "Voltar ao acesso".

**Observar:**

- O link abre direto na tela de redefinição, sem passar pelo login?
- Enquanto valida, aparece "Validando seu link" / "Validando o link de redefinição…" e o botão fica desabilitado?
- A política de senha (8–1024, maiúscula, minúscula, número e especial) está **visível antes** do erro? (hoje ela só aparece na mensagem de erro — candidato a atrito `Médio`)
- O erro de confirmação `"As senhas precisam ser iguais."` é compreensível?
- Após salvar, a mensagem `"Senha redefinida. Você já pode entrar."` aparece e o participante consegue entrar com a nova senha?
- O link antigo deixa de funcionar? (teste rápido: recarregar)

### T2.4 — Link inválido ou expirado

**Cenário:** "Abra este outro link, que já expirou."

**Referência:** a tela volta ao login e exibe um aviso terminando em "Solicite um novo link na tela de acesso."

**Observar:**

- O participante entende que precisa **pedir um novo link**?
- Consegue reiniciar o fluxo sozinho?
- A mensagem aparece como *toast* (temporária) e pode passar despercebida? Registre se ele a perdeu.

**Critério de sucesso:** redefine a senha e entra novamente sem ajuda; se o link for inválido, entende o próximo passo.

---

## 8. Bloco 3 — Listagem de Contatos (12 min)

### T3.1 — Encontrar um contato

**Cenário:** "Encontre o contato `<nome>` e abra a ficha dele."

**Referência da tela:** título "Cada contato, uma nova possibilidade", subtítulo "Pessoas e organizações que fazem parte da nossa rede de esperança.", botões "Exportar" e "Novo contato", busca com placeholder "Buscar um relacionamento.".

**Observar:**

- Usa a busca, as abas, a paginação ou a rolagem? (registre o primeiro caminho escolhido)
- Entende que a busca cobre nome, e-mail, telefone e documento? (o `aria-label` diz isso, mas não há texto visível)
- Acha o contato em menos de 30 s?
- No mobile, percebe que a tabela rola na horizontal? O cabeçalho permanece visível?
- A coluna "Relacionamento" corta nomes longos? O e-mail longo quebra a linha ou empurra a tabela?

### T3.2 — Alternar abas e filtros

**Cenário A:** "Mostre apenas os doadores. Depois volte para todos e mostre apenas os potenciais."

**Cenário B:** "Filtre por origem `Instagram` e pelo status `<status>`."

**Referência:** abas "Todos", "Potenciais", "Doadores"; selects "Todas as origens", "Todos os operadores", "Todos os status"; botão "Limpar filtros" (só aparece quando há filtro ativo).

**Observar:**

- A aba ativa é visualmente óbvia?
- "Potenciais" é interpretado como "potenciais doadores"?
- O filtro de origem é encontrado sem abrir os selects um a um?
- "Limpar filtros" é descoberto? O participante sabe que os filtros continuam aplicados ao trocar de aba?
- Ao filtrar, o contador "N relacionamentos · Página X de Y" muda corretamente?
- O estado vazio aparece quando o filtro não retorna nada? (registrar o texto e se orienta o próximo passo)

### T3.3 — Seleção em lote

**Cenário:** "Você precisa enviar um e-mail para todos os contatos que atendem a este filtro. Prepare o envio."

**Referência:** barra de seleção com "Selecionar todos do filtro (n)", "Selecionar página atual (n)", "0 selecionados", "Limpar seleção" e "Redigir e-mail".

**Observar:**

- Distingue "selecionar todos do filtro" de "selecionar página atual"?
- Entende por que algumas linhas estão desabilitadas? (o motivo só aparece em `title`: "Sem e-mail válido" / "Contato descadastrado de e-mails"; no mobile não há *hover*)
- O contador "N selecionados" confirma a ação?
- Ao mudar de página ou de filtro, a seleção permanece? Isso é compreensível ou surpreendente?
- O botão "Redigir e-mail" fica claro como próxima etapa? Ele é habilitado só com seleção?

### T3.4 — Exportar

**Cenário:** "Exporte a lista que está na tela para conferir no Excel."

**Observar:**

- O participante entende o que será exportado: **todos os resultados do filtro** ou apenas os selecionados? (hoje a regra é: se houver seleção, exporta os selecionados; senão, o filtro inteiro — e isso não está escrito na tela)
- O arquivo baixa com nome compreensível?
- A ação dá algum feedback visual?

### T3.5 — Estado vazio

**Cenário:** "Faça uma busca que não encontre ninguém."

**Referência:** "Nenhum relacionamento encontrado para estes filtros."

**Observar:**

- O texto explica **por que** está vazio (busca vs. filtro vs. base sem contatos)?
- Oferece próximo passo (limpar filtros, cadastrar contato)?
- No mobile, o vazio aparece no lugar certo, sem parecer erro do sistema?

**Critério de sucesso do bloco:** encontra o contato, alterna abas/filtros, seleciona ao menos dois contatos elegíveis e reconhece o estado vazio — tudo sem ajuda.

---

## 9. Bloco 4 — Ficha 360° (12 min)

### T4.1 — Ler a ficha

**Cenário:** "Abra a ficha do contato `<nome>` e me diga quem é essa pessoa, de onde veio, em que etapa está e quem é o responsável."

**Referência:** modal "Ficha de relacionamento", com e-mail, telefone, CPF/CNPJ, origem, responsável, "Desde", etapa atual e histórico em "Uma história de relacionamento".

**Observar:**

- O modal abre com rolagem no topo ou no meio do conteúdo?
- O foco vai para o título/fechar ou fica atrás do modal? (`Esc` fecha?)
- Os rótulos "Origem", "Etapa atual", "Responsável" são compreendidos?
- "Não informado" é lido como ausência de dado ou como erro?
- No mobile `375`, a grade de duas colunas vira uma coluna? Os botões de ação continuam visíveis sem rolagem infinita?

### T4.2 — Registrar uma interação

**Cenário:** "Registre a conversa que você acabou de ter com essa pessoa por telefone."

**Referência:** ação "Registrar interação" → modal "Cultive esse relacionamento" → "Como foi o contato?" (Telefone, WhatsApp, Reunião presencial, E-mail), "Data e hora do contato *", "Resumo/detalhes *" com contador "0 / 3000", aviso "Este registro preserva o histórico e identifica o operador responsável."

**Observar:**

- Encontra o botão entre muitas ações?
- O canal é obrigatório? A mensagem "Selecione o canal do contato." aparece onde?
- Entende que a data não pode ser futura?
- O contador de caracteres ajuda ou distrai?
- **O participante entende que o registro é imutável?** O aviso atual fala em "preservar o histórico", não em "não pode ser editado". Pergunte: "Depois de salvar, você conseguiria corrigir esse texto?" (candidato a atrito `Médio`/`Alto` conforme a resposta)
- Após salvar, a linha do tempo atualiza sem recarregar a página?

### T4.3 — Linha do tempo vazia e linha do tempo longa

**Cenário:** "Abra a ficha de um contato que nunca teve contato registrado."

**Referência:** título "Uma história de relacionamento" com "0 registros" e coluna vazia.

**Observar:**

- O vazio tem explicação e ação ("Registrar interação") ou fica um espaço em branco?
- Na ficha com 10+ eventos, a rolagem interna é percebida? O último evento fica acessível?
- Datas e autores são legíveis? O texto longo quebra a linha?

### T4.4 — Opt-out

**Cenário:** "Esta pessoa pediu para não receber mais e-mails. Registre o pedido."

**Referência:** ação "Registrar opt-out"; depois, aviso vermelho "Contato com opt-out ativo" com data, autor e motivo; na listagem, badge "Descadastrado" e checkbox de e-mail desabilitado.

**Observar:**

- O participante entende o que é opt-out ou precisa do termo em português ("descadastro")?
- O aviso vermelho é interpretado como alerta ou como erro?
- Fica claro que o contato **continua** na base, apenas inelegível para e-mail?
- A mudança é visível imediatamente na listagem?

### T4.5 — Exclusão (somente Administrador)

**Cenário:** "Você precisa remover este contato da base."

**Referência:** ação "Excluir contato" → modal "Excluir este relacionamento?" com "Manter cadastro" e "Confirmar exclusão".

**Observar:**

- A ação destrutiva é distinguível das demais?
- O texto explica a consequência (cadastro removido, histórico preservado)?
- **Se o contato tiver vínculo financeiro**, o sistema bloqueia com orientação para cancelar o plano? Se o bloqueio ainda não existir nesta versão, registre `BLOQUEADO` citando `PB-060`/`PB-061` — não `FALHOU`.

**Critério de sucesso do bloco:** lê os dados principais, registra uma interação, entende o estado de opt-out e localiza as ações administrativas sem ajuda.

---

## 10. Anexo A — Cadastro em 2 etapas e regra Inbound (opcional, +10 min)

Executar apenas se houver tempo e se `UX-01.02` estiver no escopo da rodada (WBS 3.2). Este anexo **não** substitui a auditoria de responsividade e estados vazios de `#65`.

### T5.1 — Cadastro PF com apenas telefone

**Cenário:** "Cadastre uma nova pessoa física que só tem telefone."

**Referência:** botão "Novo contato" → etapa "1 de 2 · Conhecer a pessoa" → "Nome completo / razão social *", "Tipo de pessoa", "E-mail", "Telefone / WhatsApp", "CPF / CNPJ (opcional)", aviso "Informe pelo menos um e-mail ou telefone para mantermos esse laço.", botão "Continuar".

**Observar:**

- Entende que e-mail **ou** telefone bastam?
- O telefone é formatado automaticamente? A mensagem "Informe um telefone com DDD." aparece de forma clara?
- Consegue avançar sem preencher ambos? Qual mensagem recebe?

### T5.2 — Tentar avançar sem contato

**Cenário:** "Tente continuar sem preencher e-mail nem telefone."

**Referência:** `"Informe pelo menos um e-mail ou telefone."`

**Observar:**

- A mensagem aparece no topo do modal (onde o erro é renderizado hoje) e o campo que falhou continua visível na tela?
- O erro é compreendido na primeira leitura?

### T5.3 — Origem Site/Instagram e bloqueio Inbound

**Cenário:** "Cadastre uma pessoa que chegou pelo Instagram. Explique o que aconteceu com a classificação."

**Referência:** etapa "2 de 2 · Origem e relacionamento"; ao escolher Site ou Instagram, a classificação é **travada em Inbound** (select desabilitado).

**Observar:**

- O participante percebe **por que** o campo ficou desabilitado? Há explicação textual? (hoje não há — candidato a atrito)
- Ele tenta mudar e entende o bloqueio?
- A etapa 2 deixa claro que ainda falta um passo ("Voltar aos dados" + "Salvar contato")?

### T5.4 — Duplicidade

**Cenário:** "Cadastre alguém com um e-mail que já existe na base."

**Referência:** `"Já existe um contato com este e-mail ou CPF/CNPJ."`

**Observar:**

- A mensagem identifica **qual** campo duplicou?
- O participante sabe como corrigir (buscar o contato existente em vez de criar outro)?

---

## 11. Checagens transversais (registrar em todas as telas)

| Checagem | Como observar | Registro |
| :--- | :--- | :--- |
| Teclado | `Tab`/`Shift+Tab` até todos os controles; `Enter` envia; `Esc` fecha modal | Foco visível? Ordem lógica? |
| Modal | Abrir/fechar a ficha e o modal de recuperação | Foco entra no modal? Volta ao botão de origem? |
| Contraste | Texto secundário (`small`, `.muted`), badges `gold`/`red`, aviso de opt-out | Legível em `375` e no desktop? |
| Mobile | Menu hambúrguer, tabela com rolagem, modais, barra de seleção | Algo cortado ou inalcançável? |
| Texto longo | Nome/e-mail com 60+ caracteres, resumo com 3.000 caracteres | Quebra ou sobrepõe? |
| Mensagens | Todo erro diz o que aconteceu e como corrigir | Alguma mensagem técnica/crua? |

---

## 12. Planilha de coleta

### 12.1 Por tarefa e participante

| Campo | Valores |
| :--- | :--- |
| Participante | `P1`, `P2`, `P3` |
| Perfil | `Operador` / `Administrador` |
| Tarefa | `T1.1` … `T4.5` / `T5.1` … `T5.4` (anexo) |
| Dispositivo | `375` / `1280` / `1440` |
| Concluiu a tarefa | `Sim` / `Não` |
| Ajuda do moderador | `Não` / `Sim (o quê)` |
| Tempo | `mm:ss` |
| Hesitações | Nº de pausas > 5 s |
| Severidade | `Nenhuma` / `Cosmético` / `Médio` / `Alto` / `Crítico` |
| Fala literal | "..." |
| Evidência | `s1-...png` |

### 12.2 Modelo de anotação rápida

```text
P1 · Operador · T3.3 · 375px
Concluiu: Sim
Ajuda: Não
Tempo: 01:42
Hesitou em: diferenciar "Selecionar todos do filtro" de "Selecionar página atual"
Fala: "esse aqui pega todo mundo ou só essa página?"
Severidade: Médio
Evidência: s1-contatos-375-p1-03.png
```

### 12.3 Perguntas de fechamento (5 min)

1. "Qual parte foi mais fácil? Por quê?"
2. "Qual parte foi mais confusa? O que você esperava que acontecesse?"
3. "Se você pudesse mudar uma coisa hoje, qual seria?"
4. "Você usaria este sistema no celular no dia a dia? O que te impediria?"
5. "De 1 a 5, quanto você confiaria que o sistema registrou o que você fez?"

---

## 13. Consolidação e próximos passos

1. Preencher [`relatorio-usabilidade-s1.md`](./relatorio-usabilidade-s1.md) em até **1 dia útil** após a última sessão.
2. Agrupar atritos repetidos em um único `AT-nn`; citar quantos participantes atingiu.
3. Classificar severidade **antes** de discutir solução.
4. Para cada `Crítico`/`Alto`, abrir Issue vinculada e referenciar `#64` (ou `#65` quando for responsividade/estado vazio).
5. Publicar as evidências como **comentários na Issue [#64](https://github.com/prgrmnd/crm/issues/64)**, com legenda `s1-<tela>-<largura>-<participante>-<nn>`; não anexar imagens ao relatório nem ao repositório.
6. Atualizar o status do Ciclo 1 em [`docs/homologacao-ux.md`](../homologacao-ux.md) via Pull Request.
7. Critério de aprovação: **0 atritos Críticos ou Altos em aberto**.

---

## 14. Checklist do dia

- [ ] Ambiente no ar e massa de dados conferida
- [ ] Contas de teste funcionando (admin, operador, descartável)
- [ ] Console do servidor aberto para capturar o token
- [ ] Participante avisado sobre o e-mail simulado
- [ ] Consentimento e gravação
- [ ] Cronômetro e planilha abertos
- [ ] Dispositivos em `375` e `1280/1440`
- [ ] Evidências nomeadas e postadas como comentários na Issue #64
- [ ] Relatório agendado para até 1 dia útil
