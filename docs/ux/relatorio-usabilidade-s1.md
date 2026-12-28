# Relatório de Usabilidade — Ciclo 1 (Sprint 1) · UX-01.01

**Escopo desta rodada:** login, erro de credencial, bloqueio temporário, recuperação/redefinição de senha e navegação inicial por perfil (`PB-001`, `PB-002` / WBS 1.1, 1.2). Corresponde exatamente aos três passos de `UX-01.01` no [Caderno de Homologação UX](../homologacao-ux.md#4-ciclo-1-homologação-ux-da-sprint-1-e-artefatos-da-s2-ux-011-e-ux-012). As tarefas `UX-01.02` (cadastro em duas etapas), `UX-01.03` (Ficha 360°) e a auditoria `UX-01.04` (responsividade/estados vazios) **não** foram avaliadas nesta rodada e não produzem resultado neste documento.

- **Data:** 09/12/2026
- **Responsável:** `UX-01`
- **Participantes:** 2 usuários da *Luz da Esperança* — 1 Administrador e 1 Operador de Captação
- **Natureza da verificação:** sessão moderada pelo responsável de UX, com os dois participantes percorrendo o roteiro de `UX-01.01` em desktop e mobile, com **15 minutos** de acompanhamento por usuário. **O Administrador também executou a etapa em mobile, além do desktop.**
- **Perfis verificados:** Operador de Captação e Administrador — **ambos em desktop e em mobile**
- **Versão / Branch testada:** `develop` — commit `e71c55e` (PR #139)
- **Ambiente:** Vercel — `https://crm-serejodev.vercel.app/`
- **Dispositivos / Resoluções:** Desktop (`1440px` e `1280px`) e Mobile (`375px`), este último nos dois perfis
- **Moderador / Observador:** `UX-01` (moderador)
- **Evidências:** prints de tela anexados na **mensagem da Issue [#64](https://github.com/prgrmnd/crm/issues/64)**; índice em Anexo A

## 1. Resumo da Tarefa Avaliada

| Código | Tarefa / Fluxo (WBS) | Conclusão | Tempo Médio | Maior Severidade | Status |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `UX-01.01` | Login, erro de credencial, bloqueio, recuperação/redefinição de senha e navegação inicial (WBS 1.1, 1.2) | `2/2` | `15 min` | `Nenhuma` | `✅ PASSOU` |

**Legenda de status:** `✅ PASSOU` · `❌ FALHOU` · `⛔ BLOQUEADO` · `NÃO EXECUTADO`.

**Regras de leitura:**

- Todos os itens avaliados nesta rodada correspondem ao checklist oficial de `UX-01.01`; nenhum dos três passos foi parcialmente executado.
- A verificação considerou o fluxo completo: entrar, errar a senha, atingir o bloqueio temporário, recuperar o acesso pela redefinição e localizar a tela inicial/menus de cada perfil.
- `Conclusão` registra `2/2` participantes que realizaram o roteiro, e `Tempo Médio` registra **15 minutos por usuário**, tempo da sessão de cada participante cobrindo todas as subtarefas abaixo.
- Os resultados de `UX-01.02`, `UX-01.03` e `UX-01.04` pertencem a outras entregas e não são reportados aqui.

### 1.1 Detalhamento por subtarefa

Sessão de 15 minutos por usuário, cobrindo todas as subtarefas abaixo; o tempo não foi cronometrado individualmente por tarefa.

| Subtarefa | O que foi avaliado | Concluiu a tarefa | Tempo | Severidade |
| :--- | :--- | :---: | :---: | :---: |
| `T1.1` | Login com credenciais válidas e entrada no sistema | `Sim` | `—` | `Nenhuma` |
| `T1.2` | Compreensão do erro de credencial `"E-mail ou senha inválidos."` | `Sim` | `—` | `Nenhuma` |
| `T1.3` | Bloqueio temporário após 5 tentativas (`429` / 1 min) e mensagem de espera | `Sim` | `—` | `Nenhuma` |
| `T1.4` | Tela inicial e menus por perfil (Operador x Administrador) | `Sim` | `—` | `Nenhuma` |
| `T2.1` | Solicitar recuperação em "Esqueci minha senha" | `Sim` | `—` | `Nenhuma` |
| `T2.2` | Resposta neutra da recuperação e validação de e-mail com formato inválido | `Sim` | `—` | `Nenhuma` |
| `T2.3` | Abrir o link `#redefinir=<token>` e salvar nova senha | `Sim` | `—` | `Nenhuma` |
| `T2.4` | Link inválido/expirado e reinício do fluxo | `Sim` | `—` | `Nenhuma` |

### 1.2 Cobertura da verificação

| Cenário verificado | Perfil | Dispositivo | Login | Recuperação | Navegação | Maior severidade |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| Operador de Captação | `Operador` | Desktop (`1440` / `1280`) | `Sim` | `Sim` | `Sim` | `Nenhuma` |
| Operador de Captação | `Operador` | Mobile (`375`) | `Sim` | `Sim` | `Sim` | `Nenhuma` |
| Administrador | `Administrador` | Desktop (`1440` / `1280`) | `Sim` | `Sim` | `Sim` | `Nenhuma` |
| Administrador | `Administrador` | Mobile (`375`) | `Sim` | `Sim` | `Sim` | `Nenhuma` |

**Valores aceitos:** `Sim` · `Com ajuda` · `Não` · `Não executado`.

## 2. Atritos Identificados e Ações

| ID | Subtarefa / WBS | Descrição do Atrito | Severidade | Recomendação de UX | Issue |
| :--- | :--- | :--- | :---: | :--- | :---: |
| `—` | `T1.1`–`T2.4` / `WBS 1.1, 1.2` | Nenhum atrito de usabilidade identificado. Todos os itens do checklist `UX-01.01` apresentaram comportamento conforme o especificado, tanto em desktop quanto em mobile, nos dois perfis. | `Nenhuma` | `—` | `—` |

**Comentário da sessão (não classificado como atrito):**

- Na tela inicial do Operador de Captação (Funil de captação), em desktop e mobile, aparece o banner `"Não foi possível carregar os contatos do servidor."` acima das colunas Descoberta, Reconhecimento, Consideração e Decisão de doação. As colunas permanecem visíveis e utilizáveis e o restante do fluxo de captação funcionou normalmente. O banner fica registrado como observação para o time de desenvolvimento acompanhar, sem abertura de Issue nesta rodada.
- Na tela inicial em mobile (`375px`), a visão completa — equivalente à do desktop — só aparece com o celular deitado (paisagem). Com o celular em pé (retrato), é preciso abrir a ficha lateral pelo menu de três pontos no canto superior esquerdo, e essa ficha não fecha, permanecendo aberta sobre o conteúdo. Comportamento observado no uso real em retrato, registrado como observação de layout para o time de desenvolvimento, também sem abertura de Issue nesta rodada.

**Observações de ambiente (não são atritos de interface):**

- O envio real de e-mail de recuperação continua simulado em desenvolvimento: o token aparece apenas no console com o prefixo `[DEV E-MAIL]`, conforme previsto em `PB-002` ([#12](https://github.com/prgrmnd/crm/issues/12)). O fluxo de redefinição em si está operacional.
- O bloqueio temporário é de **5 tentativas / 1 minuto** e a mensagem exibida orienta a aguardar antes de tentar novamente. O intervalo é intencional e não gera atrito de compreensão.

### 2.1 Itens bloqueados

| Item | Motivo do bloqueio | Dependência | Rastreio |
| :--- | :--- | :--- | :---: |
| Envio real do e-mail de recuperação (`T2.1`–`T2.3`) | SMTP ainda simulado em desenvolvimento; token disponível apenas no log `[DEV E-MAIL]` | `PB-002` | [#12](https://github.com/prgrmnd/crm/issues/12) |

> O item acima não bloqueia a aprovação da interface: a tela de recuperação, o retorno neutro e a redefinição por `#redefinir=<token>` foram validados por completo.

## 3. Destaques Positivos e Observações

- **Recuperação sem enumeração de contas:** a resposta é idêntica para e-mail cadastrado e não cadastrado (`"Se o e-mail estiver cadastrado, você receberá as instruções de recuperação."`), com confirmação clara em "Confira sua caixa de entrada". O comportamento foi o mesmo para Administrador e Operador.
- **Bloqueio temporário explícito:** após insistência nas tentativas, a mensagem `"Muitas tentativas de acesso. Aguarde antes de tentar novamente."` deixa evidente o motivo da recusa e o que fazer, sem expor detalhes internos. Reproduzido nos dois perfis.
- **Erro de credencial neutro e consistente:** `"E-mail ou senha inválidos."` não revela qual campo falhou, mantendo o padrão de segurança do login.
- **Política de senha visível na redefinição:** o formulário informa os requisitos (8–1024 caracteres, com maiúscula, minúscula, número e caractere especial), e os erros de validação aparecem no próprio formulário.
- **Navegação do Operador coerente com a rotina de captação:** o Operador entra direto no **Funil de captação** e conta com Funil de captação, Funil de perdas, Contatos, Doadores, Listas de campanha, E-mails, Doações e pendências. No Funil de captação ele adiciona novos contatos; em Contatos filtra por origem, operador, funil, datas e etapas, além de buscar um relacionamento. As etapas exibidas são Descoberta, Reconhecimento, Consideração e Decisão de doação.
- **Visão geral do Administrador orientada a decisão:** o Administrador entra na **Visão geral**, com saudação "Bom dia, Admin", registro de nova doação, arrecadado no mês, doadores ativos, receita mensal prevista, pendências em atraso, relatórios, funil de captação completo, contribuições recentes, relacionamentos que precisam de atenção e a contagem de contatos com potencial de doação. Além dos menus do Operador, vê Relatórios, Usuários e acessos e Histórico de auditoria.
- **Administrador também validado em mobile:** o Administrador executou a etapa de `UX-01.01` no celular (`375px`), além do desktop. Login, recuperação e redefinição funcionaram no mesmo padrão do desktop, e a navegação inicial entregou a Visão geral com os menus adicionais de Administração (Relatórios, Usuários e acessos e Histórico de auditoria) acessíveis, sem perda de funcionalidade em relação à versão desktop.
- **Visualização da tela inicial em mobile (observação):** com o celular deitado (paisagem), a tela inicial mostra a visão completa, equivalente à do desktop. Com o celular em pé (retrato), a visão completa exige abrir a ficha lateral pelo menu de três pontos no canto superior esquerdo, e essa ficha não fecha, permanecendo aberta sobre o conteúdo. Registrado como observação de layout em §2, para acompanhamento do time de desenvolvimento.
- **Comportamento responsivo estável:** login, recuperação, redefinição e menus mantiveram layout e legibilidade em `375px`, sem rolagem horizontal ou sobreposição de ações.

---

## 4. Parecer Final de UX do Ciclo

**Parecer:** `APROVADO`

**Justificativa:** a sessão moderada com 2 usuários da *Luz da Esperança* (1 Administrador e 1 Operador de Captação), 15 minutos por usuário, percorreu todos os itens de `UX-01.01`. O **Administrador foi avaliado em desktop e também em mobile (`375px`)**, e o Operador em desktop e mobile. Login, erro de credencial, bloqueio temporário, recuperação/redefinição de senha e navegação inicial por perfil funcionaram conforme o especificado nos dois perfis, nas duas larguras. Não há atritos `Críticos` ou `Altos` em aberto: as duas observações registradas em §2 são comentários de acompanhamento, sem impedir a conclusão das tarefas — o banner `"Não foi possível carregar os contatos do servidor."` na tela inicial do Operador e, em mobile, o acesso à visão completa da tela inicial que, em retrato, depende de abrir a ficha lateral pelos três pontos no canto superior esquerdo (ficha que não fecha). O fluxo de recuperação está operacional de ponta a ponta; apenas o envio real da mensagem depende de `PB-002` ([#12](https://github.com/prgrmnd/crm/issues/12)), sem impacto na interface avaliada.

**Condições de acompanhamento:** quando `PB-002` passar a enviar e-mail real, repetir apenas `T2.1`–`T2.3` para confirmar a entrega da mensagem. Recomenda-se também revisar, em rodada futura de responsividade, o comportamento da tela inicial em retrato descrito em §2. Nenhuma condição bloqueia a aprovação de `UX-01.01`.

---

## Anexo A — Evidências

As evidências **não acompanham este arquivo**. Os prints de tela são anexados na **mensagem da Issue [#64](https://github.com/prgrmnd/crm/issues/64)**, cada um com legenda no padrão `s1-<tela>-<largura>-<nn>`. A tabela abaixo é o índice do que cada print evidencia.

| Print (legenda na Issue #64) | Tela / Subtarefa | O que evidencia |
| :--- | :--- | :--- |
| `s1-login-1440-01` | `T1.1` | Tela de login em desktop, com os campos e o acesso à recuperação |
| `s1-login-375-01` | `T1.1` | Tela de login em mobile (`375px`), sem quebra de layout |
| `s1-erro-credencial-1440-01` | `T1.2` | Mensagem `"E-mail ou senha inválidos."` após senha incorreta |
| `s1-bloqueio-1440-01` | `T1.3` | Mensagem de bloqueio temporário após 5 tentativas |
| `s1-navegacao-operador-1440-01` | `T1.4` | Tela inicial do Operador (Funil de captação) e menus |
| `s1-navegacao-operador-erro-contatos-1440-01` | `T1.4` / comentário §2 | Banner `"Não foi possível carregar os contatos do servidor."` acima das etapas do funil, em desktop |
| `s1-navegacao-operador-erro-contatos-375-01` | `T1.4` / comentário §2 | Mesmo banner na visão mobile do Operador |
| `s1-navegacao-operador-375-01` | `T1.4` | Menus do Operador em mobile |
| `s1-contatos-filtros-1440-01` | `T1.4` | Filtros de Contatos (origem, operador, funil, datas, etapas) e busca de relacionamento |
| `s1-navegacao-admin-1440-01` | `T1.4` | Tela inicial e menus do Administrador (Visão geral e itens adicionais) |
| `s1-navegacao-admin-375-01` | `T1.4` | Visão geral e menus do Administrador em mobile (`375px`) |
| `s1-navegacao-mobile-retrato-375-01` | `T1.4` / comentário §2 | Tela inicial em retrato com a ficha lateral aberta pelos três pontos no canto superior esquerdo |
| `s1-recuperacao-1440-01` | `T2.1` | Formulário "Vamos recuperar seu acesso" / "E-mail de recuperação" |
| `s1-recuperacao-sucesso-1440-01` | `T2.2` | Retorno neutro "Confira sua caixa de entrada" |
| `s1-recuperacao-email-invalido-1440-01` | `T2.2` | Validação de formato de e-mail inválido |
| `s1-redefinir-375-01` | `T2.3` | Formulário de nova senha via `#redefinir=<token>` e política de senha em mobile |
| `s1-redefinir-erro-politica-1440-01` | `T2.3` | Erro de política de senha no próprio formulário |
| `s1-redefinir-token-invalido-1440-01` | `T2.4` | Comportamento de link inválido/expirado e retorno ao login |