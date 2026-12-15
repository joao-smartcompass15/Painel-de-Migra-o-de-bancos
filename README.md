# Painel de migração de dados

Ferramenta do dono para copiar dados de um banco Postgres (origem) para outro
(destino), por recorte (município, cliente, empresa...) e por tabela, com controle total do
que vai e quando. Roda local ou numa VPS (Dokploy), com **login por chave secreta** e
**origem/destino informados na própria tela**. Veja "Rodar no servidor" abaixo.

**É uma ferramenta só, para todos os serviços.** O código mora aqui; o que muda de um serviço para outro é o
`painel.config.mjs`, que fica **na pasta de cada serviço** (tabelas, recorte, tradução de nomes). O `.env` também
fica no serviço. Serviço novo = um arquivo de configuração novo, nenhuma linha de código aqui.

## Rodar no servidor (VPS / Dokploy)

O `Dockerfile` desta pasta gera a imagem (multi-stage, usuário não-root). O painel escuta em `0.0.0.0:4871` e
**deve ficar atrás do domínio no Dokploy (e do Kong)**: ele mesmo exige login e limita tentativas, mas não substitui TLS nem o gateway.

| Variável | Para quê |
|---|---|
| `PAINEL_HOSTS` | **Obrigatória.** Domínio(s) aceitos no cabeçalho Host (ex.: `migracao.exemplo.com.br`) |
| `PAINEL_DADOS` | Pasta persistente (padrão `/data`). **Monte um volume nela**: guarda o hash da chave |
| `PAINEL_CONFIAR_PROXY` | `1` na imagem (usa IP/protocolo repassados pelo proxy; cookie `Secure` em HTTPS) |
| `PAINEL_MAX_*`, `PAINEL_TIMEOUT_*` | Os mesmos freios descritos acima |

**Chave de acesso, jeito simples:** defina a variável `PAINEL_CHAVE` no Dokploy (16 a 200 caracteres, a que você quiser). Ela vale no lugar da gerada,
não depende de volume e não aparece em log. Trocar = mudar a variável e reiniciar.

**Chave gerada (sem `PAINEL_CHAVE`).** Na primeira execução o painel gera uma chave (`pmk_…`) e a imprime **uma única vez** no log de
inicialização (Dokploy → Logs). Só o hash (scrypt) fica no volume; a chave não é gravada. Sem o volume, cada novo deploy
gera outra chave. Perdeu a chave? Apague `chave.json` do volume e reinicie. Erros de login são limitados (5 por IP / 15 min).

**Perfis.** Cada serviço é um arquivo `configs/<nome>.config.mjs` (mesmo formato descrito em "Ligar um serviço novo").
Na tela você escolhe o perfil e cola as URLs de **origem** e **destino**. Elas ficam só na memória do processo (nunca em
disco, log ou resposta da API); reiniciar o painel desconecta. Serviço novo: pela tela (**Gerenciar perfis**, JSON validado, salvo em `/data/perfis/`, sem novo deploy) ou como arquivo em `configs/` (embutido na imagem). Perfil da tela é só configuração: não executa código, e não pode usar `migrations.pasta`.
O perfil `cda` é cópia autônoma de `servico-CDA/painel.config.mjs`; se o esquema do serviço mudar, atualize também
`configs/cda.mapeamento.mjs`.

**Histórico e auditoria.** Cada login (e login recusado, com o IP), conexão, cópia, sincronização e conferência vira uma linha em
`historico.jsonl` (no volume de dados), visível no card "Histórico e auditoria". Só quem, quando, perfil, hosts/bancos e
contagens: nunca URL, usuário, senha nem valores de linhas. Durante a cópia a tela mostra linhas/s e o tempo restante estimado.

Origem e destino precisam ser alcançáveis **do container**: nome interno do Dokploy só resolve se o painel estiver na mesma rede.

## Regras que valem para qualquer configuração

- **Origem somente leitura**: conexões com `default_transaction_read_only=on`, leituras em
  transação `READ ONLY`.
- **Destino só recebe `INSERT ... ON CONFLICT (id) DO NOTHING`**, exceto no modo explícito
  **"Sincronizar alterações"** (abaixo), que também faz `UPDATE` só do que mudou. Nunca apaga;
  repetir é seguro. A cópia só vê o que falta; **valor alterado numa linha já copiada não é
  corrigido pela cópia** (use "Conferir conteúdo" para detectar).
- O navegador só recebe contagens e nomes de tabela. Nenhuma linha passa pelo painel.
- Exige login (chave) e sessão com expiração de 8 h; confere o Host (anti DNS rebinding) e um token anti-CSRF por sessão em toda chamada `/api`. Local, escuta só em `127.0.0.1`.
- Freios: orçamento de linhas por sessão, requisições por minuto e cópias por hora
  (variáveis `PAINEL_MAX_*` abaixo). O limite de linhas por tabela, na tela, é opcional (vazio =
  copia até terminar). Reiniciar o painel zera o orçamento, e só quem tem acesso ao `.env` libera mais.
- Cópia até o fim: roda no servidor, não na página. Pode fechar ou recarregar a aba: ao voltar, a
  cópia reaparece. Falha passageira (rede, timeout, conexão derrubada) é repetida sozinha, até 6 vezes
  com espera crescente, retomando de onde parou. Uma tabela que falha de vez não derruba as
  independentes; só as que dependem dela são puladas. Há botão para cancelar (para entre dois lotes).
- **Conferir conteúdo** (botão): compara, linha a linha e por hash, o texto de TODAS as colunas que existem nos
  dois bancos (fuso UTC nos dois lados), nos dois sentidos: o que falta no destino, o que tem conteúdo diferente
  (com o NOME das colunas que diferem) e o que sobra no destino. Só leitura nos dois bancos; aparecem só ids de
  exemplo e nomes de coluna, nunca valores. Gera relatório em JSON para baixar. Não roda junto com uma cópia.
  Ao copiar só uma amostra, é esperado que faltem linhas no destino.
- Tempo: toda consulta e toda conexão têm teto (nada fica "lendo" para sempre); a tela mostra o tempo decorrido e avisa se o painel não responder.
- Recusa iniciar se origem e destino forem o mesmo banco ou se a configuração for inválida.

## Origem e destino com nomes diferentes

Por padrão a tabela e a coluna têm o MESMO nome nos dois bancos. Quando o destino as batiza de outro jeito
(o monólito em português, o serviço em inglês), a configuração ganha `traducao`:

```js
traducao: { tabelas: { credito: "credit" }, colunas: { credito: { criado_em: "created_at" } } }
```

Toda a configuração (`tabelas`, `raiz`, `colunaMunicipio`…) fala os nomes da **origem**; o painel acha os do
destino por esse mapa, no SELECT da origem (`"criado_em" AS "created_at"`), no INSERT/UPDATE, na contagem e no hash da
conferência. Coluna sem tradução = mesmo nome. No servico-CDA o mapa vem de
`scripts/esquema-ingles/mapeamento.mjs` (a mesma fonte que gera a migration 004). **Depois de aplicar a 004 no
serviço, reinicie o painel**: um painel que já estava de pé segue com os nomes antigos.

## Rodar

No `.env` (nunca versionado):

```
DATABASE_URL=...          # DESTINO
ORIGEM_DATABASE_URL=...   # ORIGEM (somente leitura)
# opcionais
ORIGEM_SCHEMA=public                 # schema das tabelas na origem
PAINEL_CONFIG=caminho/da/config.mjs  # padrão: ./painel.config.mjs (relativo a onde você roda)
PAINEL_PORT=4871
PAINEL_MAX_LINHAS_SESSAO=2000000
PAINEL_MAX_REQUISICOES_POR_MINUTO=60
PAINEL_MAX_COPIAS_POR_HORA=20
PAINEL_TIMEOUT_CONSULTA_MS=60000   # teto de UMA consulta (estouro = erro claro, não trava)
PAINEL_TIMEOUT_CONEXAO_MS=10000    # teto para conectar no banco
PAINEL_MAX_LINHAS_DIGITAL=500000   # acima disso só compara contagem de linhas (não varre os ids)
```

```
cd ../painel-migracao && npm install     # uma vez: instala o `pg` (Node >= 20.6)
cd ../<servico>                         # a pasta do serviço: .env e painel.config.mjs estão nela
node --env-file=.env ../painel-migracao/servidor.mjs
```

No servico-CDA: `npm run painel` (já aponta para cá). Em dúvida sobre conexão ou tabelas, use o botão
**Diagnóstico** na tela.

## Retomar do último id

A cópia anda em ordem de `id`, então o destino guarda um prefixo da origem. Com **"Retomar do
último id"** (marcado por padrão), cada tabela começa depois do maior `id` que o destino já tem, em
vez de reler tudo desde o início. Ao final, as contagens dos dois lados são comparadas: se sobrou
linha da origem **antes** desse ponto (ids novos que nasceram "no meio"), a tabela termina como
`concluída (faltam N linhas...)`. Nesse caso copie de novo **desmarcando** a opção. Não vale para
`tipoId: "text"` (a ordenação depende da collation de cada banco): lá sempre relê do início.
Desmarcada, a opção relê a tabela inteira e ignora o que já existe (mais lento, sempre completo).

## Sincronizar alterações (origem → destino)

O botão **⟳ Sincronizar alterações** serve para manter o destino fresco enquanto a origem ainda
recebe gravação (e para a cópia final antes de um corte). Ele relê a tabela inteira do município em
ordem de `id`, compara o hash de cada linha com o do destino e, por lote, **insere o que falta** e
**atualiza o que mudou** (só colunas em comum, menos `id` e município; o `UPDATE` leva o município na
condição). **Nunca apaga**: linha que sumiu da origem só gera um aviso ("o destino tem N linhas a mais").
A origem continua somente leitura. Não aceita limite de linhas, não usa "Retomar" (precisa ver tudo) e
exige a tabela-raiz completa. Usa o mesmo orçamento de linhas (inseridas + atualizadas), os mesmos
timeouts e retentativas, e pode ser cancelado. É idempotente: rodar de novo sem mudança na origem não
altera nada. Escopo: só o sentido origem → destino; o que for gravado no serviço não volta à origem.
No fim, rode "✔ Conferir conteúdo".

## Ligar um serviço novo

1. Na pasta do **serviço**, crie `painel.config.mjs` (parta do `servico-CDA/painel.config.mjs`) e ajuste os campos:

| Campo | Para quê |
|---|---|
| `textos` | título e rótulos da tela (origem, destino, "município") |
| `municipios` | de onde vem a lista do recorte (tabela, colunas, tipo `uuid` ou `integer`) |
| `colunaMunicipio` | coluna que isola o recorte em todas as tabelas |
| `colunaId` / `tipoId` | chave primária copiada (uma coluna) e seu tipo |
| `raiz` | tabela-raiz para copiar **amostras** (filhas copiam só as linhas dos registros presentes). `null` = sem amostra: o pai precisa estar completo |
| `tabelas` | tabelas com destino, **em ordem de dependência**; `pais` só cita tabelas anteriores |
| `semDestino` | tabelas da origem que ainda não têm destino (só contagem) |
| `migrations` | controle de migrations do destino (`null` = esconde o card); `pasta` é relativa ao `painel.config.mjs` |
| `traducao` | só se o destino batiza tabelas/colunas de outro jeito |
| `contextoOrigem` | variáveis de sessão publicadas em cada leitura (RLS); `{}` se não há |

2. No `.env` do serviço: `DATABASE_URL` (destino) e `ORIGEM_DATABASE_URL` (origem, somente leitura).
   Use `PAINEL_PORT` diferente por serviço se for abrir dois painéis ao mesmo tempo.
3. No `package.json` do serviço: `"painel": "node --env-file=.env ../painel-migracao/servidor.mjs"`.
4. `npm run painel`. Todo nome de tabela, coluna e variável é validado antes de subir (só letras minúsculas, dígitos
   e `_`); config errada = o painel não inicia, e a mensagem diz o que corrigir.

Só copia colunas que existem **nos dois lados**; coluna obrigatória do destino ausente na
origem bloqueia a tabela em vez de inventar valor.

## Plugin do Claude Code

`plugin/` liga, consulta e desliga o painel em segundo plano, na pasta do serviço onde o Claude Code estiver aberto.
Veja `plugin/README.md`.
