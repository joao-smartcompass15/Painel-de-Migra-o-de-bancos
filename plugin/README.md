# Plugin painel-migracao (Claude Code)

Liga o painel (`../servidor.mjs`) em segundo plano e acompanha o andamento pelo chat. Vale para **qualquer serviço**:
roda na pasta do serviço em que você abriu o Claude Code (onde estão o `.env` e o `painel.config.mjs`).

## Uso

Abra o Claude Code na pasta do serviço (ex.: `servico-CDA`) carregando o plugin:

    claude --plugin-dir ../painel-migracao/plugin

| Comando | O que faz |
|---|---|
| `/painel-migracao:painel-iniciar` | Sobe o painel desligado do terminal (log em `.painel/painel.log`, na pasta do serviço) |
| `/painel-migracao:painel-status` | Mostra se está no ar e o andamento por tabela (somente leitura) |
| `/painel-migracao:painel-parar` | Desliga; recusa se há cópia rodando (`--forcar` interrompe, dá para retomar) |

Sem o Claude Code também funciona, na pasta do serviço: `node ../painel-migracao/plugin/scripts/painel.mjs iniciar|status|parar`.
Para outra pasta de serviço sem mudar de diretório: `PAINEL_RAIZ=caminho`.

## Regras

- O plugin **nunca inicia cópia, sincronização ou conferência**: isso é decisão de quem está na tela do painel (http://127.0.0.1:4871).
- Não imprime URL de banco, senha nem o token do painel.
- Usa o `.env` e o `painel.config.mjs` da pasta do serviço e a porta `PAINEL_PORT` (padrão 4871). O pid fica em
  `.painel/` (fora do git). **Dois serviços ao mesmo tempo precisam de portas diferentes** (`PAINEL_PORT` em cada `.env`).
- Só desliga o painel que ele mesmo subiu; um painel aberto à mão precisa ser fechado no terminal dele.
