---
description: Desliga o painel de migração em segundo plano
allowed-tools: Bash(node:*)
---

Rode `node "${CLAUDE_PLUGIN_ROOT}/scripts/painel.mjs" parar`. Se o script recusar porque há cópia rodando, explique ao usuário que desligar interrompe a cópia (dá para retomar do último id depois) e só repita com `--forcar` se ele confirmar.
