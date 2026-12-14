---
description: Liga o painel de migração em segundo plano (não inicia nenhuma cópia)
allowed-tools: Bash(node:*)
---

Rode `node "${CLAUDE_PLUGIN_ROOT}/scripts/painel.mjs" iniciar` e informe o resultado ao usuário (endereço do painel ou o motivo de não ter subido).

Regras: isto só liga o painel. Não inicie cópia, sincronização nem conferência; quem confirma a gravação é o usuário, na tela do painel. Não mostre URLs de banco nem o token.
