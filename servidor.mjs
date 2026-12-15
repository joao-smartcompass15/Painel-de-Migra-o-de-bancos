// Painel de migração de dados: um banco Postgres (origem) -> outro (destino), por recorte e tabela.
//
// Ferramenta do DONO. Roda local (127.0.0.1) ou numa VPS/Dokploy atrás de domínio + Kong.
// É UMA só para todos os serviços: cada serviço tem um PERFIL (arquivo *.config.mjs) com tabelas,
// recorte e tradução de nomes. Origem e destino são informados NA TELA, depois do login.
//
//   - Acesso: chave secreta gerada na primeira execução e mostrada uma única vez (veja autenticacao.mjs).
//     Sem login, nenhuma rota /api (exceto login/sessão) responde.
//   - Credenciais dos bancos: digitadas na tela, guardadas SÓ na memória do processo. Nunca vão para
//     disco, log ou resposta da API (a tela só recebe host, porta e nome do banco).
//   - ORIGEM: somente leitura. Toda conexão abre com default_transaction_read_only=on e cada leitura
//     roda em transação READ ONLY com o município publicado nas variáveis de sessão do perfil (RLS).
//   - DESTINO: só recebe INSERT ... ON CONFLICT (id) DO NOTHING, por clique, por município e por tabela.
//     Nunca apaga. UPDATE só no modo explícito "sincronizar". Repetir é seguro.
//   - O navegador só recebe CONTAGENS e nomes de tabela. Nenhuma linha passa pelo painel.
//
// Variáveis de ambiente:
//   PAINEL_HOST            interface de escuta (padrão 127.0.0.1; no Docker, 0.0.0.0)
//   PAINEL_PORT            porta (padrão 4871)
//   PAINEL_HOSTS           domínios aceitos no cabeçalho Host, separados por vírgula (obrigatório se PAINEL_HOST != 127.0.0.1)
//   PAINEL_DADOS           pasta de dados persistente, onde fica o hash da chave (padrão ./.painel)
//   PAINEL_CONFIGS         pasta dos perfis *.config.mjs (padrão ./configs, ao lado deste arquivo)
//   PAINEL_CONFIAR_PROXY   "1" quando há proxy na frente (Traefik/Kong): usa X-Forwarded-For/Proto
//   Uso local legado (opcional): DATABASE_URL + ORIGEM_DATABASE_URL + PAINEL_CONFIG conectam sozinhos ao subir.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { carregarConfiguracao, validarConfiguracao, converterNomesDoDestino, ConfiguracaoInvalida } from "./configuracao.mjs";
import { prepararChave, registroDaChaveFixa, chaveConfere, criarSessoes, lerCookie, validarUrlPostgres } from "./autenticacao.mjs";

const aqui = path.dirname(fileURLToPath(import.meta.url));

function falhar(msg) {
  console.error(`\n[painel] ${msg}\n`);
  process.exit(1);
}

const PORTA = Number(process.env.PAINEL_PORT ?? 4871);
const ESCUTA = process.env.PAINEL_HOST ?? "127.0.0.1";
const PASTA_DADOS = path.resolve(process.cwd(), process.env.PAINEL_DADOS ?? ".painel");
const PASTA_CONFIGS = path.resolve(process.env.PAINEL_CONFIGS ?? path.join(aqui, "configs"));
const CONFIAR_PROXY = process.env.PAINEL_CONFIAR_PROXY === "1";
const REMOTO = ESCUTA !== "127.0.0.1" && ESCUTA !== "localhost";
const HOSTS_EXTRAS = (process.env.PAINEL_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
if (REMOTO && !HOSTS_EXTRAS.length) falhar("PAINEL_HOST expõe o painel para fora: informe PAINEL_HOSTS com o(s) domínio(s) permitido(s) (ex.: migracao.exemplo.com.br).");

/**
 * Freios contra uso em massa (robô, loop, clique repetido). Tudo ajustável no ambiente, e o
 * contador de linhas zera ao reiniciar o painel, ou seja, só o dono libera mais.
 */
const inteiro = (nome, padrao) => {
  const n = Number(process.env[nome] ?? padrao);
  return Number.isInteger(n) && n > 0 ? n : padrao;
};
/** Teto de tempo de UMA consulta (ms) e da conexão. Sem isso, banco lento ou porta fechada = tela "lendo" para sempre. */
const TIMEOUT_CONSULTA_MS = inteiro("PAINEL_TIMEOUT_CONSULTA_MS", 60_000);
const TIMEOUT_CONEXAO_MS = inteiro("PAINEL_TIMEOUT_CONEXAO_MS", 10_000);
/** Acima disso o painel não calcula a digital dos ids (varre a tabela inteira): só compara contagem. */
const MAX_LINHAS_PARA_DIGITAL = inteiro("PAINEL_MAX_LINHAS_DIGITAL", 500_000);
const LIMITES = {
  totalSessao: inteiro("PAINEL_MAX_LINHAS_SESSAO", 2_000_000), // teto de linhas inseridas desde que o painel subiu
  requisicoesPorMinuto: inteiro("PAINEL_MAX_REQUISICOES_POR_MINUTO", 120), // /api, exceto o acompanhamento do job
  copiasPorHora: inteiro("PAINEL_MAX_COPIAS_POR_HORA", 20), // cliques de cópia por hora
};
/** Amostra máxima da tabela-raiz (config `raiz`) para as filhas copiarem só os registros presentes (lista vai no SQL). */
const MAX_ESCOPO = 20_000;
let gastoDaSessao = 0;
const janelaReq = [];
const janelaCopias = [];
/** true se ainda cabe; registra a tentativa. */
function dentroDoLimite(janela, max, msJanela) {
  const agora = Date.now();
  while (janela.length && agora - janela[0] > msJanela) janela.shift();
  if (janela.length >= max) return false;
  janela.push(agora);
  return true;
}

// ---------------------------------------------------------------------------
// Histórico e auditoria: uma linha JSON por evento em PAINEL_DADOS/historico.jsonl.
// Guarda só quem/quando/o quê e contagens (hosts e nomes de banco, nunca URL, usuário, senha nem valores de linhas).
// ---------------------------------------------------------------------------
const ARQ_HISTORICO = path.join(PASTA_DADOS, "historico.jsonl");
function registrar(tipo, dados = {}) {
  try {
    fs.mkdirSync(PASTA_DADOS, { recursive: true });
    fs.appendFileSync(ARQ_HISTORICO, JSON.stringify({ em: new Date().toISOString(), tipo, ...dados }) + "\n", { mode: 0o600 });
  } catch {
    /* histórico é conveniência: falha de disco não derruba o painel */
  }
}
function lerHistorico(max = 100) {
  try {
    const linhas = fs.readFileSync(ARQ_HISTORICO, "utf8").split("\n").filter(Boolean).slice(-max);
    return linhas.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}
const resumoDoJob = (j) => ({ id: j.id, modo: j.modo ?? "copiar", tenant: j.tenant, status: j.status, inicio: j.inicio, fim: j.fim,
  origem: infoOrigem, destino: infoDestino, perfil: PERFIL,
  tabelas: j.tabelas.map((t) => ({ nome: t.nome, status: t.status, inseridas: t.inseridas, atualizadas: t.atualizadas ?? 0, jaExistiam: t.jaExistiam, erro: t.erro })) });

// ---------------------------------------------------------------------------
// Perfil (configuração do serviço) e conexões: trocados em tempo de execução pela tela
// ---------------------------------------------------------------------------
let PERFIL = null; // nome do perfil ativo
let CFG = null;
let TABELAS = [];
let SEM_DESTINO = [];
let RAIZ = null;
let COL_MUN = null;
let COL_ID = null;
let TIPO_ID = null;
let TRAD = { tabelas: {}, colunas: {} };
/** Formato aceito para o id do município (recorte), conforme a configuração. */
let PADRAO_MUNICIPIO = /^$/;
let SCHEMA_ORIGEM = "public";
let origem = null;
let destino = null;
let infoOrigem = null;
let infoDestino = null;

// Origem e destino podem batizar tabelas e colunas de outro jeito (o monólito em português, o serviço
// em inglês). Toda a configuração fala os nomes da ORIGEM; estes dois acham o nome do lado pedido.
const tabDe = (lado, nome) => (lado === "origem" ? nome : (TRAD.tabelas[nome] ?? nome));
const colDe = (lado, tabela, nome) => (lado === "origem" ? nome : (TRAD.colunas[tabela]?.[nome] ?? nome));
const ladoDe = (pool) => (pool === origem ? "origem" : "destino");
const esquemaDe = (pool) => (pool === origem ? SCHEMA_ORIGEM : "public");
const conectado = () => !!(origem && destino && CFG);

function aplicarConfig(cfg) {
  CFG = cfg;
  TABELAS = cfg.tabelas;
  SEM_DESTINO = cfg.semDestino;
  RAIZ = cfg.raiz?.tabela ?? null;
  COL_MUN = cfg.colunaMunicipio;
  COL_ID = cfg.colunaId;
  TIPO_ID = cfg.tipoId;
  TRAD = cfg.traducao;
  PADRAO_MUNICIPIO = cfg.municipios.tipoId === "integer" ? /^[0-9]{1,18}$/ : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
}

/** Uso local legado: PAINEL_CONFIG aponta para um arquivo fora da pasta de perfis; ele aparece como o perfil "local". */
const CONFIG_LOCAL = process.env.PAINEL_CONFIG ? path.resolve(process.cwd(), process.env.PAINEL_CONFIG) : null;
/** Perfis cadastrados pela tela: JSON validado (nunca código) no volume de dados. */
const PASTA_PERFIS = path.join(PASTA_DADOS, "perfis");
const NOME_PERFIL = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const arquivoJson = (p) => path.join(PASTA_PERFIS, `${p}.json`);
const perfisJson = () => (fs.existsSync(PASTA_PERFIS) ? fs.readdirSync(PASTA_PERFIS).map((f) => /^([a-z0-9][a-z0-9_-]{0,39})\.json$/.exec(f)?.[1]).filter(Boolean) : []);
const caminhoDoPerfil = (p) => (p === "local" && CONFIG_LOCAL ? CONFIG_LOCAL : path.join(PASTA_CONFIGS, `${p}.config.mjs`));

/** Perfis disponíveis: arquivos `<nome>.config.mjs` na pasta de perfis. O nome só tem letras minúsculas, dígitos, - e _. */
function listarPerfis() {
  const nomes = fs.existsSync(PASTA_CONFIGS)
    ? fs.readdirSync(PASTA_CONFIGS).map((f) => /^([a-z0-9][a-z0-9_-]*)\.config\.mjs$/.exec(f)?.[1]).filter(Boolean)
    : [];
  if (CONFIG_LOCAL && fs.existsSync(CONFIG_LOCAL)) nomes.push("local");
  for (const n of perfisJson()) if (!nomes.includes(n)) nomes.push(n);
  return nomes.sort();
}

// Mesmo fuso e mesma formatação de data/número nos dois lados, para a conferência de conteúdo não
// acusar diferença que é só de apresentação do texto.
const FORMATOS_IGUAIS = "-c TimeZone=UTC -c DateStyle=ISO,MDY -c IntervalStyle=iso_8601 -c extra_float_digits=3";

function criarPools(urlOrigem, urlDestino, schema) {
  const o = new pg.Pool({
    connectionString: urlOrigem,
    max: 4,
    connectionTimeoutMillis: TIMEOUT_CONEXAO_MS,
    options: `-c default_transaction_read_only=on -c statement_timeout=${TIMEOUT_CONSULTA_MS} -c search_path=${schema},public ${FORMATOS_IGUAIS}`,
  });
  const d = new pg.Pool({
    connectionString: urlDestino,
    max: 4,
    connectionTimeoutMillis: TIMEOUT_CONEXAO_MS,
    options: `-c statement_timeout=${TIMEOUT_CONSULTA_MS} ${FORMATOS_IGUAIS}`,
  });
  o.on("error", () => {});
  d.on("error", () => {});
  return { o, d };
}

class ErroDeConexao extends Error {
  constructor(msg, dica = null) {
    super(msg);
    this.dica = dica;
  }
}

/**
 * Liga o painel a um perfil + origem + destino. Valida tudo ANTES de trocar o que está ativo e só
 * troca se os dois bancos responderem. Nada disso é gravado em disco; as URLs ficam só nos pools.
 */
async function conectar({ perfil, urlOrigem, urlDestino, schema }) {
  if (job?.status === "rodando" || conf?.status === "rodando") throw new ErroDeConexao("há uma cópia ou conferência rodando; aguarde terminar ou cancele antes de trocar as conexões");
  if (!listarPerfis().includes(perfil)) throw new ErroDeConexao("perfil desconhecido");
  const esquema = schema || "public";
  if (!/^[a-z_][a-z0-9_]*$/.test(esquema)) throw new ErroDeConexao("schema da origem inválido (use só letras minúsculas, dígitos e _)");
  const vo = validarUrlPostgres(urlOrigem);
  if (!vo.ok) throw new ErroDeConexao("origem: " + vo.erro);
  const vd = validarUrlPostgres(urlDestino);
  if (!vd.ok) throw new ErroDeConexao("destino: " + vd.erro);
  if (vo.info.host === vd.info.host && vo.info.porta === vd.info.porta && vo.info.banco === vd.info.banco) {
    throw new ErroDeConexao("origem e destino apontam para o MESMO banco; recusado para não escrever na origem");
  }
  let cfg;
  try {
    const ehEmbutido = fs.existsSync(caminhoDoPerfil(perfil));
    cfg = ehEmbutido ? await carregarConfiguracao(caminhoDoPerfil(perfil)) : validarConfiguracao(JSON.parse(fs.readFileSync(arquivoJson(perfil), "utf8")), PASTA_PERFIS);
  } catch (e) {
    if (e instanceof SyntaxError) throw new ErroDeConexao("perfil inválido: JSON quebrado");
    if (e instanceof ConfiguracaoInvalida) throw new ErroDeConexao("perfil inválido: " + e.message);
    throw e;
  }
  const novos = criarPools(vo.url, vd.url, esquema);
  try {
    for (const [pool, rotulo] of [[novos.o, "origem"], [novos.d, "destino"]]) {
      try {
        await pool.query("SELECT 1");
      } catch (e) {
        throw new ErroDeConexao(`${rotulo}: não conectou (${erroSeguro(e)})`, dicaDoErro(e));
      }
    }
  } catch (e) {
    await Promise.allSettled([novos.o.end(), novos.d.end()]);
    throw e;
  }
  const antigos = [origem, destino];
  job = null;
  conf = null;
  aplicarConfig(cfg);
  PERFIL = perfil;
  SCHEMA_ORIGEM = esquema;
  origem = novos.o;
  destino = novos.d;
  infoOrigem = vo.info;
  infoDestino = vd.info;
  await Promise.allSettled(antigos.filter(Boolean).map((p) => p.end()));
}

/** Valida e grava um perfil cadastrado pela tela. Nome de perfil embutido (arquivo .mjs) não pode ser sobrescrito. */
function salvarPerfil(nome, config, formato = "origem") {
  if (!NOME_PERFIL.test(nome)) throw new ErroDeConexao("nome do perfil: use letras minúsculas, dígitos, - e _ (até 40, começando por letra ou dígito)");
  if (fs.existsSync(caminhoDoPerfil(nome))) throw new ErroDeConexao("já existe um perfil embutido com esse nome; escolha outro");
  if (config === null || typeof config !== "object" || Array.isArray(config)) throw new ErroDeConexao("a configuração precisa ser um objeto JSON");
  if (config.migrations && config.migrations.pasta != null) throw new ErroDeConexao("perfil cadastrado pela tela não usa migrations.pasta (deixe null ou omita)");
  try {
    // "destino": modelo escrito com os nomes do destino (docs/migracao-painel.json); grava já convertido para o formato do painel.
    if (formato === "destino") config = converterNomesDoDestino(config);
    validarConfiguracao(config, PASTA_PERFIS);
  } catch (e) {
    if (e instanceof ConfiguracaoInvalida) throw new ErroDeConexao("configuração inválida: " + e.message);
    throw e;
  }
  fs.mkdirSync(PASTA_PERFIS, { recursive: true });
  fs.writeFileSync(arquivoJson(nome), JSON.stringify(config, null, 2), { mode: 0o600 });
}
function lerPerfil(nome) {
  if (!NOME_PERFIL.test(nome) || fs.existsSync(caminhoDoPerfil(nome)) || !perfisJson().includes(nome)) return null;
  return JSON.parse(fs.readFileSync(arquivoJson(nome), "utf8"));
}
function removerPerfil(nome) {
  if (!NOME_PERFIL.test(nome) || !perfisJson().includes(nome)) throw new ErroDeConexao("perfil não encontrado (só os cadastrados pela tela podem ser removidos)");
  if (conectado() && PERFIL === nome) throw new ErroDeConexao("este perfil está em uso; desconecte antes de remover");
  fs.rmSync(arquivoJson(nome));
}

async function desconectar() {
  if (job?.status === "rodando" || conf?.status === "rodando") throw new ErroDeConexao("há uma cópia ou conferência rodando; cancele antes de desconectar");
  const antigos = [origem, destino];
  origem = destino = infoOrigem = infoDestino = CFG = PERFIL = null;
  job = null;
  conf = null;
  await Promise.allSettled(antigos.filter(Boolean).map((p) => p.end()));
}


const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

/**
 * Empresta uma conexão do pool COM um ouvinte de erro. Sem ele, se o banco derrubar a conexão
 * enquanto ela está emprestada, o Node trata como erro não capturado e MATA o painel.
 * Ao devolver com erro, a conexão é descartada (não volta quebrada para o pool).
 */
async function emprestar(pool) {
  const c = await pool.connect();
  const ouvinte = () => {};
  c.on("error", ouvinte);
  const devolver = (comErro) => {
    c.off("error", ouvinte);
    c.release(comErro ? true : undefined);
  };
  return { c, devolver };
}

/** Lê da ORIGEM como o município, em transação READ ONLY (o RLS do monólito exige). */
async function lerOrigem(tenant, fn) {
  const { c, devolver } = await emprestar(origem);
  let falhou = false;
  try {
    await c.query("BEGIN READ ONLY");
    for (const [guc, valor] of Object.entries(CFG.contextoOrigem)) {
      await c.query("SELECT set_config($1, $2, true)", [guc, valor === "{municipio}" ? tenant : valor]);
    }
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    falhou = true;
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    devolver(falhou);
  }
}

async function existe(pool, tabela) {
  const r = await pool.query("SELECT to_regclass($1) IS NOT NULL AS ok", [`${esquemaDe(pool)}.${tabDe(ladoDe(pool), tabela)}`]);
  return r.rows[0].ok;
}

/**
 * As colunas de uma tabela, com o nome no vocabulário do DESTINO (`nome`) e o nome de verdade no banco
 * lido (`real`). No destino os dois são iguais; na origem, `nome` é a tradução.
 */
async function colunas(pool, tabela) {
  const lado = ladoDe(pool);
  const r = await pool.query(
    `SELECT a.attname AS nome,
            format_type(a.atttypid, a.atttypmod) AS tipo,
            a.attnotnull AS obrigatoria,
            a.atthasdef AS tem_padrao,
            a.attgenerated <> '' AS gerada
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [`${esquemaDe(pool)}.${tabDe(lado, tabela)}`],
  );
  const traduz = TRAD.colunas[tabela] ?? {};
  return r.rows.map((c) => ({ ...c, real: c.nome, nome: lado === "origem" ? (traduz[c.nome] ?? c.nome) : c.nome }));
}

/** O que dá para copiar: colunas do destino que a origem também tem. Nada é inventado. */
async function plano(tabela) {
  const [cd, co] = await Promise.all([colunas(destino, tabela), colunas(origem, tabela)]);
  const nomesOrigem = new Set(co.map((c) => c.nome));
  const nomesDestino = new Set(cd.map((c) => c.nome));
  const realNaOrigem = new Map(co.map((c) => [c.nome, c.real]));
  // `real` = o nome da coluna na ORIGEM (o SELECT de lá usa ele; o INSERT daqui usa `nome`).
  const comuns = cd.filter((c) => !c.gerada && nomesOrigem.has(c.nome)).map((c) => ({ ...c, real: realNaOrigem.get(c.nome) }));
  return {
    comuns,
    soOrigem: co.filter((c) => !nomesDestino.has(c.nome)).map((c) => c.nome),
    soDestino: cd.filter((c) => !nomesOrigem.has(c.nome)).map((c) => c.nome),
    // Obrigatória no destino, sem padrão e ausente na origem: a cópia não consegue preencher.
    faltando: cd.filter((c) => c.obrigatoria && !c.tem_padrao && !c.gerada && !nomesOrigem.has(c.nome)).map((c) => c.nome),
  };
}

/**
 * `escopo` = ids da tabela-raiz já presentes no destino (amostra). Com ele, conta só as linhas
 * dos registros da amostra; a própria raiz nunca é filtrada.
 */
function filtroDeEscopo(tabela, escopo, posicao, lado) {
  return escopo && RAIZ && tabela !== RAIZ ? ` AND ${ident(colDe(lado, tabela, CFG.raiz.colunaNaFilha))} = ANY($${posicao}::${TIPO_ID}[])` : "";
}

/** Só contagem por padrão. A digital dos ids (md5 da tabela inteira) é cara: só com `comDigital`. */
function sqlContagem(tabela, f, comDigital, lado) {
  const dig = comDigital
    ? `, md5(coalesce(string_agg(${ident(COL_ID)}::text, ',' ORDER BY ${ident(COL_ID)}), '')) AS digital`
    : "";
  return `SELECT count(*)::bigint AS n${dig} FROM ${ident(tabDe(lado, tabela))} WHERE ${ident(COL_MUN)} = $1${f}`;
}

async function contarOrigem(tenant, tabela, escopo = null, comDigital = false) {
  const f = filtroDeEscopo(tabela, escopo, 2, "origem");
  return lerOrigem(tenant, async (c) => {
    const r = await c.query(sqlContagem(tabela, f, comDigital, "origem"), f ? [tenant, escopo] : [tenant]);
    return { n: Number(r.rows[0].n), digital: r.rows[0].digital };
  });
}

async function contarDestino(tenant, tabela, escopo = null, comDigital = false) {
  const f = filtroDeEscopo(tabela, escopo, 2, "destino");
  const r = await destino.query(sqlContagem(tabela, f, comDigital, "destino"), f ? [tenant, escopo] : [tenant]);
  return { n: Number(r.rows[0].n), digital: r.rows[0].digital };
}

// ---------------------------------------------------------------------------
// Estado (só leitura)
// ---------------------------------------------------------------------------
async function municipios() {
  const m = CFG.municipios;
  const r = await origem.query(
    `SELECT ${ident(m.colunaId)}::text AS id, ${ident(m.colunaRotulo)}::text AS municipio,
            ${m.colunaComplemento ? `${ident(m.colunaComplemento)}::text` : "NULL::text"} AS uf
       FROM ${ident(m.tabela)} ORDER BY ${ident(m.colunaRotulo)}`,
  );
  return r.rows;
}

/** Dica em português para os erros de conexão/permissão mais comuns. Só códigos, nunca valores. */
function dicaDoErro(e) {
  const c = e?.code;
  if (c === "57014") return "o banco demorou demais; aumente PAINEL_TIMEOUT_CONSULTA_MS ou rode fora do horário de pico";
  if (/timeout exceeded when trying to connect|connection timeout/i.test(e?.message ?? "")) return "o painel não alcança o banco: confira host, porta, firewall e se o banco está exposto";
  if (c === "ECONNREFUSED") return "conexão recusada: host/porta errados ou o banco não está exposto para fora do Dokploy";
  if (c === "ENOTFOUND") return "host não encontrado: o nome interno do Dokploy só resolve dentro dele; use host/porta públicos";
  if (c === "ETIMEDOUT") return "tempo esgotado: a porta do banco não está alcançável da sua máquina";
  if (c === "28P01" || c === "28000") return "usuário ou senha recusados";
  if (c === "3D000") return "o banco informado na URL não existe";
  if (c === "42P01") return "tabela não existe neste banco/schema";
  if (c === "42501") return "o usuário não tem permissão de leitura nesta tabela";
  return null;
}

/**
 * Raio-X de um dos lados: a que banco o painel se conectou, com qual usuário, e onde estão
 * (em QUALQUER schema) as tabelas que ele procura. Só nomes, schemas e permissões.
 */
async function diagnosticoDe(pool, lado) {
  // Cada lado só é cobrado pelo que deveria ter: o serviço não tem prefeitura nem as tabelas "sem destino".
  const procuradas =
    lado === "origem"
      ? [CFG.municipios.tabela, ...TABELAS.map((t) => t.nome), ...SEM_DESTINO]
      : [...(CFG.migrations ? [CFG.migrations.tabela] : []), ...TABELAS.map((t) => tabDe("destino", t.nome))];
  const r = { lado, conectou: false };
  try {
    const b = await pool.query(
      "SELECT current_database() AS banco, current_user AS usuario, current_setting('server_version') AS versao, current_setting('search_path') AS search_path",
    );
    Object.assign(r, b.rows[0], { conectou: true });
  } catch (e) {
    return { ...r, erro: erroSeguro(e), dica: dicaDoErro(e) };
  }
  const priv = lado === "destino" ? "INSERT" : "SELECT";
  const t = await pool.query(
    `SELECT n.nspname AS schema, c.relname AS tabela,
            has_table_privilege(current_user, c.oid, 'SELECT') AS pode_ler,
            has_table_privilege(current_user, c.oid, '${priv}') AS pode_escrever
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p') AND c.relname = ANY($1)
      ORDER BY c.relname, n.nspname`,
    [procuradas],
  );
  r.tabelas = t.rows;
  r.faltando = procuradas.filter((p) => !t.rows.some((x) => x.tabela === p));
  r.foraDoPublic = t.rows.filter((x) => x.schema !== "public").map((x) => x.schema + "." + x.tabela);
  if (lado === "origem" && t.rows.some((x) => x.tabela === CFG.municipios.tabela)) {
    try {
      r.prefeituras = Number((await pool.query(`SELECT count(*)::int AS n FROM ${ident(CFG.municipios.tabela)}`)).rows[0].n);
    } catch (e) {
      r.prefeituras = null;
      r.erroPrefeitura = erroSeguro(e);
      r.dica = dicaDoErro(e);
    }
  }
  return r;
}

async function migrations() {
  const cfg = CFG.migrations;
  if (!cfg) return { ativo: false };
  const arquivos = cfg.pasta && fs.existsSync(cfg.pasta) ? fs.readdirSync(cfg.pasta).filter((f) => f.endsWith(".sql")).sort() : [];
  let aplicadas = [];
  const tabelaExiste = await existe(destino, cfg.tabela);
  if (tabelaExiste) {
    aplicadas = (
      await destino.query(`SELECT ${ident(cfg.colunaNome)} AS nome FROM ${ident(cfg.tabela)} ORDER BY ${ident(cfg.colunaNome)}`)
    ).rows.map((r) => r.nome);
  }
  return {
    ativo: true,
    tabelaExiste,
    arquivos,
    aplicadas,
    pendentes: arquivos.filter((a) => !aplicadas.includes(a)),
  };
}

/** O que a tela precisa saber da configuração (rótulos e regras de formato; nada de SQL). */
function infoDoPainel() {
  return {
    titulo: CFG.textos.titulo,
    rotuloOrigem: CFG.textos.rotuloOrigem,
    rotuloDestino: CFG.textos.rotuloDestino,
    rotuloMunicipio: CFG.textos.rotuloMunicipio,
    comandoMigrations: CFG.textos.comandoMigrations,
    raiz: RAIZ,
    padraoMunicipio: PADRAO_MUNICIPIO.source,
  };
}

async function estadoDaTabela(tenant, t) {
  const [eo, ed] = await Promise.all([existe(origem, t.nome), existe(destino, t.nome)]);
  const linha = { nome: t.nome, pais: t.pais, existeOrigem: eo, existeDestino: ed };
  const [co, cd] = await Promise.all([eo ? contarOrigem(tenant, t.nome) : null, ed ? contarDestino(tenant, t.nome) : null]);
  if (co) linha.origem = { n: co.n };
  if (cd) linha.destino = { n: cd.n };
  if (eo && ed) {
    const p = await plano(t.nome);
    linha.colunas = { copiadas: p.comuns.length, soOrigem: p.soOrigem, soDestino: p.soDestino, faltando: p.faltando };
    if (co.n !== cd.n) {
      linha.idsIguais = false;
      linha.idsConferidos = true;
    } else if (co.n === 0 || co.n > MAX_LINHAS_PARA_DIGITAL) {
      // Vazia dos dois lados, ou grande demais para varrer: vale a contagem.
      linha.idsIguais = true;
      linha.idsConferidos = co.n === 0;
    } else {
      const [d1, d2] = await Promise.all([contarOrigem(tenant, t.nome, null, true), contarDestino(tenant, t.nome, null, true)]);
      linha.idsIguais = d1.digital === d2.digital;
      linha.idsConferidos = true;
    }
  }
  return linha;
}

async function estado(tenant) {
  const [mig, tabelas, semDestino] = await Promise.all([
    migrations(),
    Promise.all(TABELAS.map((t) => estadoDaTabela(tenant, t))),
    Promise.all(
      SEM_DESTINO.map(async (nome) => {
        const eo = await existe(origem, nome);
        return { nome, existeOrigem: eo, origem: eo ? { n: (await contarOrigem(tenant, nome)).n } : null };
      }),
    ),
  ]);
  return { origem: infoOrigem, destino: infoDestino, migrations: mig, tabelas, semDestino };
}

// ---------------------------------------------------------------------------
// Cópia (única escrita do painel)
// ---------------------------------------------------------------------------
let job = null; // um de cada vez

function novoJob(tenant, nomes, limite, retomar = false, modo = "copiar") {
  return {
    id: crypto.randomUUID(),
    tenant,
    limite,
    retomar,
    modo,
    status: "rodando",
    inicio: new Date().toISOString(),
    fim: null,
    cancelar: false,
    tabelas: nomes.map((nome) => ({ nome, status: "na fila", total: 0, lidas: 0, inseridas: 0, atualizadas: 0, jaExistiam: 0, erro: null, detalhe: null })),
  };
}

/** Só código e constraint: o `detail` do Postgres traz VALORES da linha. */
function erroSeguro(e) {
  if (e?.code === "57014") return `consulta passou de ${TIMEOUT_CONSULTA_MS >= 1000 ? Math.round(TIMEOUT_CONSULTA_MS / 1000) + "s" : TIMEOUT_CONSULTA_MS + "ms"} e foi cancelada (código 57014)`;
  if (/timeout exceeded when trying to connect|connection timeout/i.test(e?.message ?? "")) {
    return `sem conexão em ${Math.round(TIMEOUT_CONEXAO_MS / 1000)}s (host/porta inalcançável?)`;
  }
  const partes = [e?.code ? `código ${e.code}` : "erro"];
  if (e?.constraint) partes.push(`constraint ${e.constraint}`);
  if (e?.column) partes.push(`coluna ${e.column}`);
  return partes.join(", ");
}

// Falhas passageiras (rede, timeout, banco reiniciando) são repetidas sozinhas, com espera
// crescente, retomando de onde parou. Erro de dado/regra (constraint, coluna) NÃO se repete.
const ESPERAS_MS = [1000, 2000, 4000, 8000, 15000, 30000];
const CODIGOS_TRANSITORIOS = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EAI_AGAIN",
  "57014", "57P01", "57P02", "57P03", "53300", "40001", "40P01",
  "08000", "08001", "08003", "08004", "08006",
]);
class Cancelado extends Error {}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function transitorio(e) {
  if (e?.amigavel) return false;
  if (e?.code && CODIGOS_TRANSITORIOS.has(e.code)) return true;
  // Outro código de 5 caracteres do Postgres = erro de dado/regra: repetir não adianta.
  if (e?.code && /^[0-9A-Z]{5}$/.test(e.code)) return false;
  return /timeout|terminated|ECONN|socket|connection/i.test(e?.message ?? "");
}

async function tentar(j, item, fn) {
  for (let i = 0; ; i++) {
    if (j.cancelar) throw new Cancelado();
    try {
      const r = await fn();
      item.detalhe = null;
      return r;
    } catch (e) {
      if (e instanceof Cancelado || !transitorio(e) || i >= ESPERAS_MS.length) throw e;
      item.detalhe = `tentando de novo (${i + 1}/${ESPERAS_MS.length}) em ${ESPERAS_MS[i] / 1000}s: ${erroSeguro(e)}`;
      await dormir(ESPERAS_MS[i]);
    }
  }
}

async function prepararTabela(j, item, t) {
  return tentar(j, item, async () => {
    const [eo, ed] = await Promise.all([existe(origem, t.nome), existe(destino, t.nome)]);
    if (!eo) throw Object.assign(new Error("origem"), { amigavel: "tabela não existe na origem" });
    if (!ed) throw Object.assign(new Error("destino"), { amigavel: "tabela não existe no destino (migrations pendentes?)" });

    // Escopo: se a tabela-raiz está incompleta (amostra), as filhas copiam só as linhas dos
    // registros que já estão no destino.
    let esc = null;
    if (RAIZ && t.nome !== RAIZ) {
      const [co, cd] = await Promise.all([contarOrigem(j.tenant, RAIZ), contarDestino(j.tenant, RAIZ)]);
      if (cd.n === 0) throw Object.assign(new Error("pai"), { amigavel: `copie "${RAIZ}" antes (destino vazio)` });
      if (cd.n < co.n) {
        if (cd.n > MAX_ESCOPO) {
          throw Object.assign(new Error("escopo"), {
            amigavel: `amostra de ${RAIZ} grande demais (${cd.n}); complete "${RAIZ}" ou use o painel só com amostras de até ${MAX_ESCOPO}`,
          });
        }
        esc = (
          await destino.query(`SELECT ${ident(COL_ID)} AS id FROM ${ident(tabDe("destino", RAIZ))} WHERE ${ident(COL_MUN)} = $1`, [j.tenant])
        ).rows.map((r) => r.id);
      }
    }
    for (const pai of t.pais.filter((x) => x !== RAIZ)) {
      const [po, pd] = await Promise.all([contarOrigem(j.tenant, pai, esc), contarDestino(j.tenant, pai, esc)]);
      if (pd.n < po.n) {
        throw Object.assign(new Error("pai"), {
          amigavel: `copie "${pai}" antes (origem ${po.n}, destino ${pd.n}${esc ? ", dentro da amostra" : ""})`,
        });
      }
    }
    const plan = await plano(t.nome);
    if (plan.faltando.length) {
      throw Object.assign(new Error("colunas"), {
        amigavel: `destino exige coluna que a origem não tem: ${plan.faltando.join(", ")}`,
      });
    }
    if (!plan.comuns.some((c) => c.nome === COL_ID) || !plan.comuns.some((c) => c.nome === COL_MUN)) {
      throw Object.assign(new Error("chave"), { amigavel: `${COL_ID}/${COL_MUN} ausentes` });
    }
    item.total = (await contarOrigem(j.tenant, t.nome, esc)).n;
    return { escopo: esc, p: plan };
  });
}

async function copiarTabela(j, item) {
  const t = TABELAS.find((x) => x.nome === item.nome);
  item.status = "preparando";

  // Tudo o que vem antes da primeira linha: existência, pais, colunas e total.
  const { escopo, p } = await prepararTabela(j, item, t);

  item.limite = j.limite;
  item.status = "copiando";
  const filtro = filtroDeEscopo(t.nome, escopo, 3, "origem");
  const lote = Math.max(1, Math.min(500, Math.floor(60000 / p.comuns.length)));
  const listaOrigem = p.comuns.map((c) => `${ident(c.real)}::text AS ${ident(c.nome)}`).join(", ");
  const listaDestino = p.comuns.map((c) => ident(c.nome)).join(", ");
  const tabelaDestino = ident(tabDe("destino", t.nome));

  let ultimo = null;
  let retomou = false;
  // Retomar: começa DEPOIS do maior id que o destino já tem (a cópia anda em ordem de id, então o
  // destino guarda um prefixo). Ids novos que apareceram na origem ANTES desse ponto ficam de fora;
  // por isso, ao final, as contagens são comparadas e a falta é avisada. Texto não: a ordenação
  // depende da collation de cada banco, então volta a ler do início.
  if (j.retomar && TIPO_ID !== "text") {
    const ult = await tentar(j, item, async () => {
      const r = await destino.query(
        `SELECT ${ident(COL_ID)}::text AS id FROM ${tabelaDestino} WHERE ${ident(COL_MUN)} = $1 ORDER BY ${ident(COL_ID)} DESC LIMIT 1`,
        [j.tenant],
      );
      return r.rows[0]?.id ?? null;
    });
    if (ult != null) {
      const jaTem = await tentar(j, item, async () => (await contarDestino(j.tenant, t.nome, escopo)).n);
      ultimo = ult;
      retomou = true;
      item.lidas = jaTem;
      item.jaExistiam = jaTem;
      item.detalhe = "retomada do último id copiado (" + jaTem + " já estavam no destino)";
    }
  }
  item.iniciouEm = Date.now();
  item.baseLidas = item.lidas;
  for (;;) {
    if (j.cancelar) throw new Cancelado();
    // Nunca passa do limite pedido (se houver) nem do orçamento de linhas da sessão.
    const folgaDoLimite = j.limite == null ? Infinity : j.limite - item.inseridas;
    const restante = Math.min(folgaDoLimite, LIMITES.totalSessao - gastoDaSessao);
    if (restante <= 0) {
      if (folgaDoLimite > 0) {
        throw Object.assign(new Error("orcamento"), {
          amigavel: "orçamento de linhas da sessão esgotado; aumente PAINEL_MAX_LINHAS_SESSAO no .env e reinicie o painel",
        });
      }
      item.status = "concluída (limite atingido)";
      return;
    }
    const linhas = await tentar(j, item, () =>
      lerOrigem(j.tenant, async (c) => {
        const r = await c.query(
          `SELECT ${listaOrigem} FROM ${ident(t.nome)}
            WHERE ${ident(COL_MUN)} = $1 AND ($2::${TIPO_ID} IS NULL OR ${ident(COL_ID)} > $2::${TIPO_ID})${filtro}
            ORDER BY ${ident(t.nome)}.${ident(COL_ID)} LIMIT ${Math.min(lote, restante)}`,
          filtro ? [j.tenant, ultimo, escopo] : [j.tenant, ultimo],
        );
        return r.rows;
      }),
    );
    if (!linhas.length) break;

    const valores = [];
    const params = [];
    for (const linha of linhas) {
      const marcas = p.comuns.map((c) => {
        params.push(linha[c.nome]);
        return `$${params.length}::${c.tipo}`;
      });
      valores.push(`(${marcas.join(", ")})`);
    }
    const r = await tentar(j, item, async () => {
      const { c: cli, devolver } = await emprestar(destino);
      let falhou = false;
      try {
        await cli.query("BEGIN");
        const ins = await cli.query(
          `INSERT INTO ${tabelaDestino} (${listaDestino}) VALUES ${valores.join(", ")} ON CONFLICT (${ident(COL_ID)}) DO NOTHING`,
          params,
        );
        await cli.query("COMMIT");
        return ins;
      } catch (e) {
        falhou = true;
        await cli.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        devolver(falhou);
      }
    });
    item.inseridas += r.rowCount ?? 0;
    gastoDaSessao += r.rowCount ?? 0;
    item.lidas += linhas.length;
    item.jaExistiam = item.lidas - item.inseridas;
    ultimo = linhas[linhas.length - 1][COL_ID];
  }
  if (retomou) {
    const [co, cd] = await tentar(j, item, () => Promise.all([contarOrigem(j.tenant, t.nome, escopo), contarDestino(j.tenant, t.nome, escopo)]));
    if (cd.n < co.n) {
      item.status = `concluída (faltam ${co.n - cd.n} linhas antes do ponto de retomada; copie de novo sem "retomar")`;
      return;
    }
  }
  item.status = "concluída";
}

/**
 * SINCRONIZAR ALTERAÇÕES (origem → destino): relê a tabela inteira do município em ordem de id, compara
 * o hash de cada linha com o do destino e, por lote, INSERE o que falta e ATUALIZA o que mudou na origem.
 * Nunca apaga: linha que sumiu da origem só é avisada. O UPDATE é restrito ao município e só mexe nas
 * colunas em comum (menos id e município). A origem continua somente leitura.
 */
async function sincronizarTabela(j, item) {
  const t = TABELAS.find((x) => x.nome === item.nome);
  item.status = "preparando";
  const { escopo, p } = await prepararTabela(j, item, t);
  if (escopo) {
    throw Object.assign(new Error("escopo"), {
      amigavel: `"${RAIZ}" está incompleta no destino; complete a cópia antes de sincronizar`,
    });
  }
  item.status = "sincronizando";
  const cols = p.comuns.map((c) => c.nome);
  const editaveis = p.comuns.filter((c) => c.nome !== COL_ID && c.nome !== COL_MUN);
  // O mesmo md5 nos dois lados: a mesma ordem de colunas, cada lado com os NOMES que tem.
  const hash = `md5(ROW(${p.comuns.map((c) => `${ident(c.real)}::text`).join(", ")})::text)`;
  const hashDestino = `md5(ROW(${cols.map((n) => `${ident(n)}::text`).join(", ")})::text)`;
  const tabelaDestino = ident(tabDe("destino", t.nome));
  const id = ident(COL_ID);
  const mun = ident(COL_MUN);
  const lote = Math.max(1, Math.min(500, Math.floor(60000 / p.comuns.length)));
  const listaOrigem = p.comuns.map((c) => `${ident(c.real)}::text AS ${ident(c.nome)}`).join(", ");
  const listaDestino = cols.map((n) => ident(n)).join(", ");
  const celulas = (linha, params) => cols.map((n, i) => {
    params.push(linha[n]);
    return `$${params.length}::${p.comuns[i].tipo}`;
  });

  let ultimo = null;
  item.iniciouEm = Date.now();
  item.baseLidas = 0;
  for (;;) {
    if (j.cancelar) throw new Cancelado();
    if (LIMITES.totalSessao - gastoDaSessao <= 0) {
      throw Object.assign(new Error("orcamento"), {
        amigavel: "orçamento de linhas da sessão esgotado; aumente PAINEL_MAX_LINHAS_SESSAO no .env e reinicie o painel",
      });
    }
    const linhas = await tentar(j, item, () =>
      lerOrigem(j.tenant, async (c) => {
        const r = await c.query(
          `SELECT ${listaOrigem}, ${hash} AS "__h" FROM ${ident(t.nome)}
            WHERE ${mun} = $1 AND ($2::${TIPO_ID} IS NULL OR ${id} > $2::${TIPO_ID})
            ORDER BY ${ident(t.nome)}.${id} LIMIT ${lote}`,
          [j.tenant, ultimo],
        );
        return r.rows;
      }),
    );
    if (!linhas.length) break;
    const noDestino = await tentar(j, item, async () =>
      (await destino.query(
        `SELECT ${id}::text AS id, ${hashDestino} AS h FROM ${tabelaDestino} WHERE ${mun} = $1 AND ${id} = ANY($2::${TIPO_ID}[])`,
        [j.tenant, linhas.map((l) => l[COL_ID])],
      )).rows,
    );
    const mapa = new Map(noDestino.map((r) => [r.id, r.h]));
    const novos = linhas.filter((l) => !mapa.has(l[COL_ID]));
    const mudados = linhas.filter((l) => mapa.has(l[COL_ID]) && mapa.get(l[COL_ID]) !== l.__h);

    if (novos.length || (mudados.length && editaveis.length)) {
      const r = await tentar(j, item, async () => {
        const { c: cli, devolver } = await emprestar(destino);
        let falhou = false;
        try {
          await cli.query("BEGIN");
          let ins = 0;
          let atu = 0;
          if (novos.length) {
            const params = [];
            const valores = novos.map((l) => `(${celulas(l, params).join(", ")})`);
            const q = await cli.query(
              `INSERT INTO ${tabelaDestino} (${listaDestino}) VALUES ${valores.join(", ")} ON CONFLICT (${id}) DO NOTHING`,
              params,
            );
            ins = q.rowCount ?? 0;
          }
          if (mudados.length && editaveis.length) {
            const params = [];
            const valores = mudados.map((l) => `(${celulas(l, params).join(", ")})`);
            const sets = editaveis.map((c) => `${ident(c.nome)} = v.${ident(c.nome)}`).join(", ");
            const q = await cli.query(
              `UPDATE ${tabelaDestino} AS d SET ${sets}
                 FROM (VALUES ${valores.join(", ")}) AS v(${listaDestino})
                WHERE d.${id} = v.${id} AND d.${mun} = $${params.push(j.tenant)}::${p.comuns.find((c) => c.nome === COL_MUN).tipo}`,
              params,
            );
            atu = q.rowCount ?? 0;
          }
          await cli.query("COMMIT");
          return { ins, atu };
        } catch (e) {
          falhou = true;
          await cli.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          devolver(falhou);
        }
      });
      item.inseridas += r.ins;
      item.atualizadas += r.atu;
      gastoDaSessao += r.ins + r.atu;
    }
    item.lidas += linhas.length;
    item.jaExistiam = item.lidas - item.inseridas - item.atualizadas;
    ultimo = linhas[linhas.length - 1][COL_ID];
  }
  const [co, cd] = await tentar(j, item, () => Promise.all([contarOrigem(j.tenant, t.nome), contarDestino(j.tenant, t.nome)]));
  if (cd.n > co.n) item.detalhe = `o destino tem ${cd.n - co.n} linhas a mais que a origem (apagadas lá?). Nada é removido pelo painel.`;
  item.status = "concluída";
}

/**
 * Roda o job até o fim. Uma tabela que falha NÃO derruba as outras: só as que dependem dela
 * são puladas. Cancelar para entre dois lotes.
 */
async function rodarJob(j) {
  let falhas = 0;
  try {
    for (const item of j.tabelas) {
      if (j.cancelar) {
        item.status = "cancelada";
        continue;
      }
      const t = TABELAS.find((x) => x.nome === item.nome);
      const bloqueadora = t.pais.find((p) => j.tabelas.some((x) => x.nome === p && (x.status === "parou" || x.status === "pulada")));
      if (bloqueadora) {
        item.status = "pulada";
        item.erro = `depende de "${bloqueadora}", que não terminou`;
        falhas++;
        continue;
      }
      try {
        await (j.modo === "sincronizar" ? sincronizarTabela(j, item) : copiarTabela(j, item));
      } catch (e) {
        if (e instanceof Cancelado) {
          item.status = "cancelada";
          continue;
        }
        item.status = "parou";
        item.erro = e?.amigavel ?? erroSeguro(e);
        falhas++;
      }
    }
    j.status = j.cancelar ? "cancelado" : falhas ? "concluído com erros" : "concluído";
  } finally {
    j.fim = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// Conferência de conteúdo (só leitura nos DOIS bancos)
// ---------------------------------------------------------------------------
// Compara linha a linha por hash (md5 do texto de todas as colunas que existem nos dois lados).
// O painel só guarda ids de exemplo e NOMES de colunas que diferem; nenhum valor sai dos bancos.
// Passo A: origem -> destino (faltando e diferentes). Passo B: destino -> origem (sobrando).
const LOTE_CONFERENCIA = 2000;
const MAX_EXEMPLOS = 5;
const MAX_AMOSTRA_COLUNAS = 20;
let conf = null;

function novaConferencia(tenant, nomes) {
  return {
    id: crypto.randomUUID(),
    tenant,
    status: "rodando",
    inicio: new Date().toISOString(),
    fim: null,
    cancelar: false,
    tabelas: nomes.map((nome) => ({
      nome, status: "na fila", fase: null, total: 0, lidas: 0,
      faltando: 0, diferentes: 0, sobrando: 0,
      exemplos: { faltando: [], diferentes: [], sobrando: [] },
      colunasDiferentes: {}, colunasIgnoradas: [], erro: null, detalhe: null,
    })),
  };
}

async function conferirTabela(c, item) {
  const t = TABELAS.find((x) => x.nome === item.nome);
  item.status = "preparando";
  const plan = await tentar(c, item, async () => {
    const [eo, ed] = await Promise.all([existe(origem, t.nome), existe(destino, t.nome)]);
    if (!eo) throw Object.assign(new Error("origem"), { amigavel: "tabela não existe na origem" });
    if (!ed) throw Object.assign(new Error("destino"), { amigavel: "tabela não existe no destino" });
    const p = await plano(t.nome);
    if (!p.comuns.some((x) => x.nome === COL_ID) || !p.comuns.some((x) => x.nome === COL_MUN)) {
      throw Object.assign(new Error("chave"), { amigavel: `${COL_ID}/${COL_MUN} ausentes` });
    }
    item.total = (await contarOrigem(c.tenant, t.nome)).n;
    return p;
  });
  const cols = plan.comuns.map((x) => x.nome);
  item.colunasIgnoradas = [
    ...plan.soOrigem.map((n) => "só na origem: " + n),
    ...plan.soDestino.map((n) => "só no destino: " + n),
  ];
  const hash = `md5(ROW(${plan.comuns.map((x) => `${ident(x.real)}::text`).join(", ")})::text)`;
  const hashDestino = `md5(ROW(${cols.map((n) => `${ident(n)}::text`).join(", ")})::text)`;
  const tabelaDestino = ident(tabDe("destino", t.nome));
  const id = ident(COL_ID);
  const mun = ident(COL_MUN);
  const doLote = (lado) => (lado === "origem"
    ? (sql, params) => lerOrigem(c.tenant, async (cl) => (await cl.query(sql, params)).rows)
    : async (sql, params) => (await destino.query(sql, params)).rows);
  const naOrigem = doLote("origem");
  const noDestino = doLote("destino");
  const amostraDif = [];

  // Passo A: cada linha da origem existe no destino, com o mesmo conteúdo?
  item.status = "conferindo";
  item.fase = "origem → destino";
  let ultimo = null;
  for (;;) {
    if (c.cancelar) throw new Cancelado();
    const lote = await tentar(c, item, () =>
      naOrigem(
        `SELECT ${id}::text AS id, ${hash} AS h FROM ${ident(t.nome)}
          WHERE ${mun} = $1 AND ($2::${TIPO_ID} IS NULL OR ${id} > $2::${TIPO_ID})
          ORDER BY ${ident(t.nome)}.${id} LIMIT ${LOTE_CONFERENCIA}`,
        [c.tenant, ultimo],
      ),
    );
    if (!lote.length) break;
    const achados = await tentar(c, item, () =>
      noDestino(
        `SELECT ${id}::text AS id, ${hashDestino} AS h FROM ${tabelaDestino} WHERE ${mun} = $1 AND ${id} = ANY($2::${TIPO_ID}[])`,
        [c.tenant, lote.map((r) => r.id)],
      ),
    );
    const mapa = new Map(achados.map((r) => [r.id, r.h]));
    for (const r of lote) {
      if (!mapa.has(r.id)) {
        item.faltando++;
        if (item.exemplos.faltando.length < MAX_EXEMPLOS) item.exemplos.faltando.push(r.id);
      } else if (mapa.get(r.id) !== r.h) {
        item.diferentes++;
        if (item.exemplos.diferentes.length < MAX_EXEMPLOS) item.exemplos.diferentes.push(r.id);
        if (amostraDif.length < MAX_AMOSTRA_COLUNAS) amostraDif.push(r.id);
      }
    }
    item.lidas += lote.length;
    ultimo = lote[lote.length - 1].id;
  }

  // Passo B: sobra alguma linha no destino que não existe na origem?
  item.fase = "destino → origem";
  ultimo = null;
  for (;;) {
    if (c.cancelar) throw new Cancelado();
    const lote = await tentar(c, item, () =>
      noDestino(
        `SELECT ${id}::text AS id FROM ${tabelaDestino}
          WHERE ${mun} = $1 AND ($2::${TIPO_ID} IS NULL OR ${id} > $2::${TIPO_ID})
          ORDER BY ${tabelaDestino}.${id} LIMIT ${LOTE_CONFERENCIA}`,
        [c.tenant, ultimo],
      ),
    );
    if (!lote.length) break;
    const achados = await tentar(c, item, () =>
      naOrigem(`SELECT ${id}::text AS id FROM ${ident(t.nome)} WHERE ${mun} = $1 AND ${id} = ANY($2::${TIPO_ID}[])`, [c.tenant, lote.map((r) => r.id)]),
    );
    const existem = new Set(achados.map((r) => r.id));
    for (const r of lote) {
      if (!existem.has(r.id)) {
        item.sobrando++;
        if (item.exemplos.sobrando.length < MAX_EXEMPLOS) item.exemplos.sobrando.push(r.id);
      }
    }
    ultimo = lote[lote.length - 1].id;
  }

  // Quais colunas diferem? Só os NOMES, e só para uma amostra de linhas diferentes.
  if (amostraDif.length) {
    item.fase = "colunas";
    const listaOrigem = plan.comuns.map((x) => `${ident(x.real)}::text AS ${ident(x.nome)}`).join(", ");
    const listaDestino = cols.map((n) => `${ident(n)}::text AS ${ident(n)}`).join(", ");
    const doOnde = `WHERE ${mun} = $1 AND ${id} = ANY($2::${TIPO_ID}[])`;
    const sqlOrigem = `SELECT ${listaOrigem} FROM ${ident(t.nome)} ${doOnde}`;
    const sqlDestino = `SELECT ${listaDestino} FROM ${tabelaDestino} ${doOnde}`;
    const [ro, rd] = await tentar(c, item, () => Promise.all([naOrigem(sqlOrigem, [c.tenant, amostraDif]), noDestino(sqlDestino, [c.tenant, amostraDif])]));
    const porId = new Map(rd.map((r) => [String(r[COL_ID]), r]));
    for (const a of ro) {
      const b = porId.get(String(a[COL_ID]));
      if (!b) continue;
      for (const n of cols) {
        if ((a[n] ?? null) !== (b[n] ?? null)) item.colunasDiferentes[n] = (item.colunasDiferentes[n] ?? 0) + 1;
      }
    }
  }
  item.fase = null;
  item.status = "concluída";
}

async function rodarConferencia(c) {
  let falhas = 0;
  try {
    for (const item of c.tabelas) {
      if (c.cancelar) { item.status = "cancelada"; continue; }
      try {
        await conferirTabela(c, item);
      } catch (e) {
        if (e instanceof Cancelado) { item.status = "cancelada"; continue; }
        item.status = "parou";
        item.erro = e?.amigavel ?? erroSeguro(e);
        falhas++;
      }
    }
    c.status = c.cancelar ? "cancelado" : falhas ? "concluído com erros" : "concluído";
  } finally {
    c.fim = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const CABECALHOS_SEGUROS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function responder(res, status, corpo, tipo = "application/json; charset=utf-8", extras = {}) {
  res.writeHead(status, { "content-type": tipo, ...CABECALHOS_SEGUROS, ...extras });
  res.end(typeof corpo === "string" ? corpo : JSON.stringify(corpo));
}

function lerCorpo(req, max = 10_000) {
  return new Promise((ok, erro) => {
    let buf = "";
    req.on("data", (d) => {
      buf += d;
      if (buf.length > max) {
        erro(new Error("grande"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        ok(buf ? JSON.parse(buf) : {});
      } catch (e) {
        erro(e);
      }
    });
  });
}

/** Acrescenta velocidade (linhas/s) e tempo restante estimado às tabelas em andamento. */
function jobComRitmo(j) {
  if (!j) return j;
  return { ...j, tabelas: j.tabelas.map((t) => {
    if (!t.iniciouEm || (t.status !== "copiando" && t.status !== "sincronizando")) return t;
    const seg = (Date.now() - t.iniciouEm) / 1000;
    const feitas = t.lidas - (t.baseLidas ?? 0);
    const lps = seg >= 2 && feitas > 0 ? feitas / seg : null;
    const falta = t.total ? Math.max(0, t.total - t.lidas) : null;
    return { ...t, linhasPorSegundo: lps ? Math.round(lps) : null, etaSegundos: lps && falta != null ? Math.round(falta / lps) : null };
  }) };
}

function limitesAtuais() {
  return {
    sessaoRestante: Math.max(0, LIMITES.totalSessao - gastoDaSessao),
    sessaoTotal: LIMITES.totalSessao,
    copiasPorHora: LIMITES.copiasPorHora,
  };
}

const HOSTS_OK = new Set([`127.0.0.1:${PORTA}`, `localhost:${PORTA}`, ...HOSTS_EXTRAS]);
const hostPermitido = (h) => {
  const x = String(h ?? "").toLowerCase();
  return HOSTS_OK.has(x) || HOSTS_OK.has(x.replace(/:\d+$/, ""));
};

// Acesso: chave mostrada uma vez + sessões em memória.
// PAINEL_CHAVE (opcional) define a chave de acesso; sem ela, uma chave é gerada e mostrada uma única vez no log.
let chave;
try {
  chave = process.env.PAINEL_CHAVE ? { arquivo: null, novaChave: null, registro: registroDaChaveFixa(process.env.PAINEL_CHAVE), fixa: true } : prepararChave(PASTA_DADOS);
} catch (e) {
  falhar(e.message);
}
const sessoes = criarSessoes();
const NOME_COOKIE = "painel_sessao";

function ipDe(req) {
  if (CONFIAR_PROXY) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress ?? "?";
}
const viaHttps = (req) => process.env.PAINEL_COOKIE_SEGURO === "1" || (CONFIAR_PROXY && req.headers["x-forwarded-proto"] === "https");

function sessaoDe(req) {
  return sessoes.obter(lerCookie(req.headers.cookie, NOME_COOKIE));
}

function exigirConexao(res) {
  if (conectado()) return true;
  responder(res, 409, { erro: "conecte a origem e o destino primeiro" });
  return false;
}

const servidor = http.createServer(async (req, res) => {
  try {
    if (!hostPermitido(req.headers.host)) return responder(res, 403, { erro: "host não permitido" });
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/") {
      return responder(res, 200, fs.readFileSync(path.join(aqui, "pagina.html"), "utf8"), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/saude") return responder(res, 200, { ok: true });

    if (!url.pathname.startsWith("/api/")) return responder(res, 404, { erro: "não encontrado" });

    // --- rotas sem sessão: estado do login e o próprio login ---
    if (req.method === "GET" && url.pathname === "/api/sessao") {
      const s = sessaoDe(req);
      return responder(res, 200, s ? { autenticado: true, csrf: s.csrf, conectado: conectado(), perfil: PERFIL } : { autenticado: false });
    }
    if (req.method === "POST" && url.pathname === "/api/login") {
      const ip = ipDe(req);
      if (sessoes.bloqueado(ip)) return responder(res, 429, { erro: "muitas tentativas erradas; aguarde alguns minutos" });
      const b = await lerCorpo(req);
      if (!chaveConfere(chave.registro, b.chave)) {
        sessoes.registrarFalha(ip);
        registrar("login_falhou", { ip });
        return responder(res, 401, { erro: "chave inválida" });
      }
      const s = sessoes.abrir(ip);
      registrar("login", { ip });
      const cookie = `${NOME_COOKIE}=${s.id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(s.duracaoMs / 1000)}${viaHttps(req) ? "; Secure" : ""}`;
      return responder(res, 200, { autenticado: true, csrf: s.csrf, conectado: conectado(), perfil: PERFIL }, undefined, { "set-cookie": cookie });
    }

    // --- tudo o que sobra exige sessão válida + token anti-CSRF da sessão ---
    const sessao = sessaoDe(req);
    if (!sessao) return responder(res, 401, { erro: "faça login com a chave de acesso" });
    if (req.headers["x-painel-token"] !== sessao.csrf) return responder(res, 403, { erro: "token inválido" });
    // O acompanhamento do job (a cada ~1 s) não entra na conta; o resto sim.
    if (url.pathname !== "/api/job" && !dentroDoLimite(janelaReq, LIMITES.requisicoesPorMinuto, 60_000)) {
      return responder(res, 429, { erro: `limite de ${LIMITES.requisicoesPorMinuto} requisições por minuto; aguarde` });
    }

    if (req.method === "POST" && url.pathname === "/api/logout") {
      sessoes.fechar(lerCookie(req.headers.cookie, NOME_COOKIE));
      return responder(res, 200, { ok: true }, undefined, { "set-cookie": `${NOME_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }

    if (req.method === "GET" && url.pathname === "/api/perfil") {
      const nome = url.searchParams.get("nome") ?? "";
      const cfg = lerPerfil(nome);
      return cfg ? responder(res, 200, { nome, config: cfg }) : responder(res, 404, { erro: "perfil embutido ou inexistente (só os cadastrados pela tela podem ser editados)" });
    }
    if (req.method === "POST" && url.pathname === "/api/perfis") {
      const b = await lerCorpo(req, 200_000);
      try {
        salvarPerfil(String(b.nome ?? ""), b.config, b.formato === "destino" ? "destino" : "origem");
      } catch (e) {
        if (e instanceof ErroDeConexao) return responder(res, 400, { erro: e.message });
        throw e;
      }
      registrar("perfil_salvo", { perfil: String(b.nome) });
      return responder(res, 200, { perfis: listarPerfis() });
    }
    if (req.method === "POST" && url.pathname === "/api/perfis/remover") {
      const b = await lerCorpo(req);
      try {
        removerPerfil(String(b.nome ?? ""));
      } catch (e) {
        if (e instanceof ErroDeConexao) return responder(res, 400, { erro: e.message });
        throw e;
      }
      registrar("perfil_removido", { perfil: String(b.nome) });
      return responder(res, 200, { perfis: listarPerfis() });
    }

    if (req.method === "GET" && url.pathname === "/api/historico") return responder(res, 200, { eventos: lerHistorico(100) });

    if (req.method === "GET" && url.pathname === "/api/conexao") {
      return responder(res, 200, { conectado: conectado(), perfil: PERFIL, perfis: listarPerfis(), origem: infoOrigem, destino: infoDestino, schema: conectado() ? SCHEMA_ORIGEM : null });
    }

    if (req.method === "POST" && url.pathname === "/api/conectar") {
      const b = await lerCorpo(req);
      try {
        await conectar({ perfil: String(b.perfil ?? ""), urlOrigem: b.urlOrigem, urlDestino: b.urlDestino, schema: b.schema ? String(b.schema) : "" });
      } catch (e) {
        if (e instanceof ErroDeConexao) return responder(res, 400, { erro: e.message, dica: e.dica });
        throw e;
      }
      registrar("conectou", { perfil: PERFIL, origem: infoOrigem, destino: infoDestino });
      return responder(res, 200, { conectado: true, perfil: PERFIL, origem: infoOrigem, destino: infoDestino });
    }

    if (req.method === "POST" && url.pathname === "/api/desconectar") {
      try {
        await desconectar();
      } catch (e) {
        if (e instanceof ErroDeConexao) return responder(res, 409, { erro: e.message });
        throw e;
      }
      registrar("desconectou");
      return responder(res, 200, { conectado: false });
    }

    // --- daqui para baixo, só com origem e destino conectados ---
    if (req.method === "GET" && url.pathname === "/api/municipios") {
      if (!exigirConexao(res)) return;
      // Nunca 500 aqui: a tela precisa conseguir mostrar POR QUE a lista veio vazia.
      let lista = [];
      let erroLista = null;
      try {
        lista = await municipios();
      } catch (e) {
        erroLista = { erro: erroSeguro(e), dica: dicaDoErro(e) };
      }
      return responder(res, 200, { painel: infoDoPainel(), municipios: lista, erroLista, origem: infoOrigem, destino: infoDestino, limites: limitesAtuais() });
    }

    if (req.method === "GET" && url.pathname === "/api/diagnostico") {
      if (!exigirConexao(res)) return;
      const [o, d] = await Promise.all([diagnosticoDe(origem, "origem"), diagnosticoDe(destino, "destino")]);
      return responder(res, 200, { origem: o, destino: d });
    }

    if (req.method === "GET" && url.pathname === "/api/estado") {
      if (!exigirConexao(res)) return;
      const tenant = url.searchParams.get("tenant") ?? "";
      if (!PADRAO_MUNICIPIO.test(tenant)) return responder(res, 400, { erro: "município inválido" });
      return responder(res, 200, await estado(tenant));
    }

    if (req.method === "GET" && url.pathname === "/api/job") {
      return responder(res, 200, { job: jobComRitmo(job), limites: limitesAtuais() });
    }

    if (req.method === "POST" && url.pathname === "/api/copiar") {
      if (!exigirConexao(res)) return;
      const b = await lerCorpo(req);
      if (!PADRAO_MUNICIPIO.test(String(b.tenant ?? ""))) return responder(res, 400, { erro: "município inválido" });
      const pedidas = Array.isArray(b.tabelas) ? b.tabelas.map(String) : [];
      if (!pedidas.length || pedidas.some((n) => !TABELAS.some((t) => t.nome === n))) {
        return responder(res, 400, { erro: "tabela inválida" });
      }
      // Limite por tabela é opcional (vazio = até terminar); o teto real é o orçamento da sessão.
      const limite = b.limite == null || b.limite === "" ? null : b.limite;
      if (limite !== null && (!Number.isInteger(limite) || limite < 1)) {
        return responder(res, 400, { erro: "o limite precisa ser um número inteiro maior que zero (ou vazio)" });
      }
      if (job?.status === "rodando") return responder(res, 409, { erro: "já há uma cópia rodando" });
      if (conf?.status === "rodando") return responder(res, 409, { erro: "há uma conferência rodando; aguarde terminar" });
      if (gastoDaSessao >= LIMITES.totalSessao) {
        return responder(res, 429, { erro: "orçamento de linhas da sessão esgotado; reinicie o painel" });
      }
      if (!dentroDoLimite(janelaCopias, LIMITES.copiasPorHora, 3_600_000)) {
        return responder(res, 429, { erro: `limite de ${LIMITES.copiasPorHora} cópias por hora` });
      }
      // Sempre na ordem de dependência, não na ordem pedida.
      const ordenadas = TABELAS.map((t) => t.nome).filter((n) => pedidas.includes(n));
      const sincronizar = b.modo === "sincronizar";
      if (sincronizar && limite !== null) {
        return responder(res, 400, { erro: "sincronizar relê a tabela inteira; não aceita limite de linhas" });
      }
      job = novoJob(b.tenant, ordenadas, limite, !sincronizar && b.retomar === true, sincronizar ? "sincronizar" : "copiar");
      registrar("copia_iniciada", { modo: job.modo, tenant: job.tenant, tabelas: ordenadas, limite, perfil: PERFIL, origem: infoOrigem, destino: infoDestino });
      const jobDaVez = job;
      void rodarJob(jobDaVez).then(() => registrar("copia_finalizada", resumoDoJob(jobDaVez)));
      return responder(res, 202, { job: jobComRitmo(job) });
    }

    if (req.method === "GET" && url.pathname === "/api/conferencia") {
      return responder(res, 200, { conferencia: conf });
    }

    if (req.method === "POST" && url.pathname === "/api/conferir") {
      if (!exigirConexao(res)) return;
      const b = await lerCorpo(req);
      if (!PADRAO_MUNICIPIO.test(String(b.tenant ?? ""))) return responder(res, 400, { erro: "município inválido" });
      const pedidas = Array.isArray(b.tabelas) ? b.tabelas.map(String) : [];
      if (!pedidas.length || pedidas.some((n) => !TABELAS.some((t) => t.nome === n))) {
        return responder(res, 400, { erro: "tabela inválida" });
      }
      if (job?.status === "rodando") return responder(res, 409, { erro: "há uma cópia rodando; aguarde terminar" });
      if (conf?.status === "rodando") return responder(res, 409, { erro: "já há uma conferência rodando" });
      conf = novaConferencia(b.tenant, TABELAS.map((t) => t.nome).filter((n) => pedidas.includes(n)));
      const confDaVez = conf;
      registrar("conferencia_iniciada", { tenant: confDaVez.tenant, tabelas: confDaVez.tabelas.map((t) => t.nome), origem: infoOrigem, destino: infoDestino });
      void rodarConferencia(confDaVez).then(() => registrar("conferencia_finalizada", { id: confDaVez.id, tenant: confDaVez.tenant, status: confDaVez.status,
        tabelas: confDaVez.tabelas.map((t) => ({ nome: t.nome, status: t.status, faltando: t.faltando, diferentes: t.diferentes, sobrando: t.sobrando })) }));
      return responder(res, 202, { conferencia: conf });
    }

    if (req.method === "POST" && url.pathname === "/api/cancelar") {
      if (conf?.status === "rodando") {
        conf.cancelar = true;
        return responder(res, 202, { conferencia: conf });
      }
      if (job?.status !== "rodando") return responder(res, 409, { erro: "não há cópia nem conferência rodando" });
      job.cancelar = true;
      return responder(res, 202, { job });
    }

    return responder(res, 404, { erro: "não encontrado" });
  } catch (e) {
    return responder(res, 500, { erro: erroSeguro(e) });
  }
});

// Uso local legado: se o ambiente já traz as URLs e o arquivo de configuração, conecta sozinho ao subir.
async function conectarDoAmbiente() {
  if (!process.env.DATABASE_URL || !process.env.ORIGEM_DATABASE_URL || !process.env.PAINEL_CONFIG) return;
  try {
    await conectar({ perfil: "local", urlOrigem: process.env.ORIGEM_DATABASE_URL, urlDestino: process.env.DATABASE_URL, schema: process.env.ORIGEM_SCHEMA ?? "public" });
    console.log(`[painel] conectado pelo ambiente: ${infoOrigem.host}/${infoOrigem.banco} -> ${infoDestino.host}/${infoDestino.banco}`);
  } catch (e) {
    console.error(`[painel] não conectei pelo ambiente: ${e.message}. Conecte pela tela.`);
  }
}

servidor.listen(PORTA, ESCUTA, async () => {
  console.log(`\n[painel] http://${ESCUTA === "0.0.0.0" ? "127.0.0.1" : ESCUTA}:${PORTA}  (escutando em ${ESCUTA})`);
  console.log(`[painel] perfis    : ${listarPerfis().join(", ") || "nenhum em " + PASTA_CONFIGS}`);
  if (chave.novaChave) {
    console.log("\n[painel] ============================================================");
    console.log("[painel]  CHAVE DE ACESSO (aparece SOMENTE agora; guarde-a):");
    console.log(`[painel]  ${chave.novaChave}`);
    console.log("[painel]  Só o hash fica gravado. Para trocar: apague chave.json do volume e reinicie.");
    console.log("[painel] ============================================================\n");
  } else if (chave.fixa) {
    console.log("[painel] chave de acesso definida pela variável PAINEL_CHAVE.");
  } else {
    console.log(`[painel] chave de acesso já existe (${path.relative(process.cwd(), chave.arquivo) || chave.arquivo}); ela não é mostrada de novo.`);
  }
  await conectarDoAmbiente();
});
