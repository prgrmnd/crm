# QA #101 — Minutas para triagem, ainda não publicadas

Não são números de issues existentes. Relacionar a #101 após publicação. Não modificar produto/testes para ocultar resultados nesta entrega documental.

## AUD-01 — Fixture de auditoria viola envios_estado_consistente

Título sugerido: test: align occurrence audit fixture with delivery constraint

Base: develop 65cbd2c5790eb3aa8c6fb080ef7acfc1441d7d4b; PostgreSQL 16.16; 19 migrations; Node 24.24.0; Prisma 7.10.0; TZ=UTC.

Reprodução: executar tests/occurrence-audit.integration.test.ts com o setup oficial e DATABASE_URL_TEST exclusiva de teste. A inserção em torno da linha 227 prepara PB-002 com estado entregue sem os campos exigidos pela constraint envios_estado_consistente.

Esperado: fixture válida permite exercer a exclusão de PB-002/auditoria. Observado: PostgreSQL 23514 na preparação da massa; suíte não conclui. A linha bloqueada da fixture também deve ser conferida contra as constraints vigentes. Não comprova vazamento de recuperação.

Impacto: impede aprovação automatizada completa da auditoria no ambiente usado. Anexar trecho sanitizado do log e referência ao relatório da #101. Solicitação: adequar fixture ao schema oficial, reproduzir no ambiente de referência e retestar sem enfraquecer constraints.

## WRK-01 — Fixture de worker usa enviadoPorId inexistente

Título sugerido: test: update worker attachment fixture field

Mesmo ambiente. Executar tests/worker-scheduler.integration.test.ts com setup oficial. Na criação de ArquivoAnexo (linha 555), fixture usa enviadoPorId; Prisma atual expõe criadoPorId.

Esperado: massa válida permite testar retomada de importação com lease expirado. Observado: Unknown argument enviadoPorId antes do comportamento pretendido. Outros cenários do worker rodaram, inclusive execução de campanhas. Não atribuir essa falha a disparo de campanhas.

Solicitação: adequar fixture ao schema e retestar importação/worker, mantendo os resultados anteriores rastreáveis.

## UI-01 — Novo e-mail não oferece lista persistida do servidor

Título sugerido: bug: investigate server contact lists missing from email composer

Online na URL oficial do repositório, Operador Captação 1 (QA), Chrome, R1 em 24/12 e contraprova R2 em 29/12. SHA do deploy desconhecido; código consultado na base acima. Listas e campanhas comprova QA101-R1 com A/B, depois A/B/C.

Reprodução: E-mails > Novo e-mail > Lista de contatos. Observado apenas Todas as listas e zero disponíveis, inclusive após recarga. Pelo fluxo Contatos > redigir, seleção aparece fora do filtro; Salvar e revisar rejeitado com Selecione destinatários existentes. Contraprovas nas capturas R1_24 a R1_31 e R2_02. Nova campanha permitiu executar outro fluxo; não corrige este.

Esperado a confirmar pelo contrato do editor: disponibilizar a lista persistida e permitir revisão de público elegível. Código consultado mantém estado local; triagem deve confirmar se a migração desse editor está no escopo previsto e qual versão foi publicada.

Solicitação: confirmar contrato/integração, registrar versão e retestar com massa exclusiva. Não atribuir a rejeição a example.invalid, pois o erro observado é de existência dos destinatários.

## Pendência de infraestrutura, sem defeito de calendário presumido

INF-01: Josué confirmou cron online inativo às 09h37 de 29/12. Solicitar somente confirmação de ativação, versão e modo de teste permitido; nunca solicitar o valor do segredo. Nova campanha para reteste; R2 permanece cancelada.
