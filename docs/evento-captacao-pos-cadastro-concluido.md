# Evento `captacao.pos_cadastro_concluido`

## Contrato

- **Tipo:** `captacao.pos_cadastro_concluido`
- **Versão do esquema:** `1`
- **Agregado:** `Contato`
- **Agregado/contato:** `contatoId`
- **Autor:** `sistema` (`ator_id` nulo)
- **Chave de deduplicação:** `captacao.pos_cadastro_concluido:<contatoId>`
- **Correlação:** `correlacaoId` da requisição de cadastro

## Semântica

O evento representa a conclusão da triagem operacional pós-cadastro de um
contato recém-criado. Ele é inserido em `eventos_dominio` somente depois de
todas as ações obrigatórias da triagem terem sido aplicadas na mesma transação
do cadastro:

1. contato criado e auditado;
2. etapa inicial aplicada, com histórico apenas em mudança real;
3. responsável validado/aplicado;
4. vínculo vigente com a lista garantido de forma idempotente;
5. tarefa operacional criada com `chave_origem` determinística;
6. execução da triagem persistida;
7. auditoria da triagem registrada;
8. evento e mensagem da Outbox criados pelo trigger da PB-068.

Qualquer falha antes do commit desfaz contato, ações, execução, auditoria e
evento. Se a publicação da Outbox falhar depois do commit, a recuperação é de
responsabilidade da própria Outbox; a triagem não deve ser reexecutada.

## Payload

| Campo | Tipo | Descrição |
|---|---|---|
| `contatoId` | UUID | Contato triado |
| `situacao` | string | `concluida` ou `sem_regra` |
| `regraId` | UUID \| null | Regra ativa aplicada; nulo em `sem_regra` |
| `versaoRegra` | number \| null | Versão da regra aplicada; nulo em `sem_regra` |
| `etapaFinal` | string | Código da etapa de captação após a triagem |
| `responsavelId` | UUID | Responsável final do contato |
| `listaId` | UUID \| null | Lista vinculada, quando configurada |
| `tarefaId` | UUID \| null | Tarefa operacional criada, quando configurada |

O payload contém apenas identificadores e códigos operacionais, sem dados
pessoais como e-mail, telefone ou documento.

## Regras de idempotência

- `execucoes_pos_cadastro.contato_id` é único: uma segunda execução para o mesmo
  contato retorna sem reaplicar ações nem emitir novo evento.
- `tarefas_operacionais.chave_origem` é única e determinística:
  `pos_cadastro:<contatoId>:<regraId>:<versaoRegra>:acompanhamento`.
- O vínculo de lista usa o índice parcial de vínculo vigente e
  `ON CONFLICT DO NOTHING`, preservando vínculos históricos encerrados.
- O evento usa `chave_deduplicacao` única por contato.
- A triagem é chamada somente em `createContactInDatabase`; edição, movimentação
  de etapa, importação e vínculos manuais não a executam.

## Ausência de regra ativa

Sem regra ativa para a origem/classificação do contato, a triagem persiste uma
execução com `situacao = 'sem_regra'` e emite o evento de conclusão com
`situacao = 'sem_regra'` e demais ações nulas. Ausência de regra não é tratada
como falha.
