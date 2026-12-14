---
description: Mostra se o painel está no ar e o andamento da cópia/sincronização
allowed-tools: Bash(node:*)
---

Rode `node "${CLAUDE_PLUGIN_ROOT}/scripts/painel.mjs" status` e resuma ao usuário: painel no ar ou não, município, estado do job e, por tabela, quanto já foi lido e inserido. Destaque qualquer tabela com erro e diga o que falta para terminar. Consulta somente leitura: não altere nada.
