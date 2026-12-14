// Painel local de migração de dados: um banco Postgres (origem) -> outro (destino), por recorte e tabela.
//
// Ferramenta do DONO, roda na máquina dele, fora da imagem Docker. NÃO sobe com nenhum serviço.
// É UMA só para todos os serviços: cada serviço guarda a própria configuração (painel.config.mjs).
//
//   - ORIGEM: somente leitura. Toda conexão abre com
//     default_transaction_read_only=on e cada leitura roda em transação READ ONLY
//     com o município publicado em app.tenant_id (RLS da origem, se houver).
//   - DESTINO (serviço): só recebe INSERT ... ON CONFLICT (id) DO NOTHING, por clique,
//     por município e por tabela. Nunca apaga. UPDATE só no modo explícito "sincronizar"
//     (linhas que mudaram na origem, só colunas em comum, só do município). Repetir é seguro.
//   - O navegador só recebe CONTAGENS e nomes de tabela. Nenhuma linha (CPF/CNPJ, nome,
//     valores) passa pelo painel; o dado vai direto de um banco para o outro.
//   - Escuta só em 127.0.0.1, confere o Host (anti DNS rebinding) e exige um token
//     aleatório por execução em toda chamada /api.
//
// Genérico: as tabelas, dependências, coluna de município etc. vêm de um arquivo de
// configuração do serviço (painel.config.mjs na pasta onde o painel é executado, por padrão).
// Veja o README desta pasta para ligar um serviço novo.
//
// Variáveis (arquivo .env, que nunca é versionado):
//   DATABASE_URL          banco do DESTINO (o serviço), o mesmo do .env do serviço
//   ORIGEM_DATABASE_URL   banco da ORIGEM, só leitura
//   ORIGEM_SCHEMA         opcional, schema das tabelas na origem (padrão public)
//   PAINEL_CONFIG         opcional, caminho do arquivo de configuração (padrão ./painel.config.mjs)
//   PAINEL_PORT           opcional, padrão 4871
//
// Uso (na pasta do serviço): node --env-file=.env ../painel-migracao/servidor.mjs   (Node >= 20.6)

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { carregarConfiguracao, ConfiguracaoInvalida } from "./configuracao.mjs";

const aqui = path.dirname(fileURLToPath(import.meta.url));

function falhar(msg) {
  console.error(`\n[painel] ${msg}\n`);
  process.exit(1);
}

const CAMINHO_CONFIG = path.resolve(process.cwd(), process.env.PAINEL_CONFIG ?? "painel.config.mjs");
if (!fs.existsSync(CAMINHO_CONFIG)) {
  falhar(`Não achei a configuração do painel em ${CAMINHO_CONFIG}.\nRode o painel na pasta do serviço (onde está o painel.config.mjs) ou aponte PAINEL_CONFIG para o arquivo.`);
}
let CFG;
try {
  CFG = await carregarConfiguracao(CAMINHO_CONFIG);
} catch (e) {
  if (e instanceof ConfiguracaoInvalida) falhar("Configuração inválida: " + e.message);
  throw e;
}
const TABELAS = CFG.tabelas;
const SEM_DESTINO = CFG.semDestino;
const RAIZ = CFG.raiz?.tabela ?? null;
const COL_MUN = CFG.colunaMunicipio;
const COL_ID = CFG.colunaId;
const TIPO_ID = CFG.tipoId;

// Origem e destino podem batizar tabelas e colunas de outro jeito (o monólito em português, o serviço
// em inglês). Toda a configuração fala os nomes da ORIGEM; estes dois acham o nome do lado pedido.
const TRAD = CFG.traducao;
const tabDe = (lado, nome) => (lado === "origem" ? nome : (TRAD.tabelas[nome] ?? nome));
const colDe = (lado, tabela, nome) => (lado === "origem" ? nome : (TRAD.colunas[tabela]?.[nome] ?? nome));
const ladoDe = (pool) => (pool === origem ? "origem" : "destino");
const PORTA = Number(process.env.PAINEL_PORT ?? 4871);
const TOKEN = crypto.randomBytes(24).toString("hex");

/**
 * Freios contra uso em massa (robô, loop, clique repetido). Tudo ajustável no .env, e o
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
  requisicoesPorMinuto: inteiro("PAINEL_MAX_REQUISICOES_POR_MINUTO", 60), // /api, exceto o acompanhamento do job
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

/** Formato aceito para o id do município (recorte), conforme a configuração. */
const PADRAO_MUNICIPIO =
  CFG.municipios.tipoId === "integer" ? /^[0-9]{1,18}$/ : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Conexões
// ---------------------------------------------------------------------------

function descreverUrl(url) {
  const u = new URL(url);
  return { host: u.hostname, porta: u.port || "5432", banco: u.pathname.replace(/^\//, "") };
}

if (!process.env.DATABASE_URL) falhar("Falta DATABASE_URL (banco do serviço) no .env.");
if (!process.env.ORIGEM_DATABASE_URL) falhar("Falta ORIGEM_DATABASE_URL (banco da origem, leitura) no .env.");

const infoDestino = descreverUrl(process.env.DATABASE_URL);
const infoOrigem = descreverUrl(process.env.ORIGEM_DATABASE_URL);
if (
  infoDestino.host === infoOrigem.host &&
  infoDestino.porta === infoOrigem.porta &&
  infoDestino.banco === infoOrigem.banco
) {
  falhar("ORIGEM_DATABASE_URL e DATABASE_URL apontam para o MESMO banco. Recusando para não escrever na origem.");
}

// Mesmo fuso e mesma formatação de data/número nos dois lados, para a conferência de conteúdo não
// acusar diferença que é só de apresentação do texto.
const FORMATOS_IGUAIS = "-c TimeZone=UTC -c DateStyle=ISO,MDY -c IntervalStyle=iso_8601 -c extra_float_digits=3";

// Schema das tabelas na ORIGEM (padrão public). Só letras minúsculas, dígitos e _.
const SCHEMA_ORIGEM = process.env.ORIGEM_SCHEMA ?? "public";
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA_ORIGEM)) falhar("ORIGEM_SCHEMA inválido (use só letras minúsculas, dígitos e _).");
const esquemaDe = (pool) => (pool === origem ? SCHEMA_ORIGEM : "public");

const origem = new pg.Pool({
  connectionString: process.env.ORIGEM_DATABASE_URL,
  max: 4,
  connectionTimeoutMillis: TIMEOUT_CONEXAO_MS,
  options: `-c default_transaction_read_only=on -c statement_timeout=${TIMEOUT_CONSULTA_MS} -c search_path=${SCHEMA_ORIGEM},public ${FORMATOS_IGUAIS}`,
});
const destino = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 4,
  connectionTimeoutMillis: TIMEOUT_CONEXAO_MS,
  options: `-c statement_timeout=${TIMEOUT_CONSULTA_MS} ${FORMATOS_IGUAIS}`,
});
origem.on("error", () => {});
destino.on("error", () => {});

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
function responder(res, status, corpo, tipo = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "content-type": tipo,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  });
  res.end(typeof corpo === "string" ? corpo : JSON.stringify(corpo));
}

function lerCorpo(req) {
  return new Promise((ok, erro) => {
    let buf = "";
    req.on("data", (d) => {
      buf += d;
      if (buf.length > 10_000) {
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

function limitesAtuais() {
  return {
    sessaoRestante: Math.max(0, LIMITES.totalSessao - gastoDaSessao),
    sessaoTotal: LIMITES.totalSessao,
    copiasPorHora: LIMITES.copiasPorHora,
  };
}

const HOSTS_OK = new Set([`127.0.0.1:${PORTA}`, `localhost:${PORTA}`]);

const servidor = http.createServer(async (req, res) => {
  try {
    if (!HOSTS_OK.has(req.headers.host ?? "")) return responder(res, 403, { erro: "host não permitido" });
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(path.join(aqui, "pagina.html"), "utf8").replace("__TOKEN__", TOKEN);
      return responder(res, 200, html, "text/html; charset=utf-8");
    }

    if (!url.pathname.startsWith("/api/")) return responder(res, 404, { erro: "não encontrado" });
    if (req.headers["x-painel-token"] !== TOKEN) return responder(res, 403, { erro: "token inválido" });
    // O acompanhamento do job (a cada ~1 s) não entra na conta; o resto sim.
    if (url.pathname !== "/api/job" && !dentroDoLimite(janelaReq, LIMITES.requisicoesPorMinuto, 60_000)) {
      return responder(res, 429, { erro: `limite de ${LIMITES.requisicoesPorMinuto} requisições por minuto; aguarde` });
    }

    if (req.method === "GET" && url.pathname === "/api/municipios") {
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
      const [o, d] = await Promise.all([diagnosticoDe(origem, "origem"), diagnosticoDe(destino, "destino")]);
      return responder(res, 200, { origem: o, destino: d });
    }

    if (req.method === "GET" && url.pathname === "/api/estado") {
      const tenant = url.searchParams.get("tenant") ?? "";
      if (!PADRAO_MUNICIPIO.test(tenant)) return responder(res, 400, { erro: "município inválido" });
      return responder(res, 200, await estado(tenant));
    }

    if (req.method === "GET" && url.pathname === "/api/job") {
      return responder(res, 200, { job, limites: limitesAtuais() });
    }

    if (req.method === "POST" && url.pathname === "/api/copiar") {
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
      void rodarJob(job);
      return responder(res, 202, { job });
    }

    if (req.method === "GET" && url.pathname === "/api/conferencia") {
      return responder(res, 200, { conferencia: conf });
    }

    if (req.method === "POST" && url.pathname === "/api/conferir") {
      const b = await lerCorpo(req);
      if (!PADRAO_MUNICIPIO.test(String(b.tenant ?? ""))) return responder(res, 400, { erro: "município inválido" });
      const pedidas = Array.isArray(b.tabelas) ? b.tabelas.map(String) : [];
      if (!pedidas.length || pedidas.some((n) => !TABELAS.some((t) => t.nome === n))) {
        return responder(res, 400, { erro: "tabela inválida" });
      }
      if (job?.status === "rodando") return responder(res, 409, { erro: "há uma cópia rodando; aguarde terminar" });
      if (conf?.status === "rodando") return responder(res, 409, { erro: "já há uma conferência rodando" });
      conf = novaConferencia(b.tenant, TABELAS.map((t) => t.nome).filter((n) => pedidas.includes(n)));
      void rodarConferencia(conf);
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

servidor.listen(PORTA, "127.0.0.1", () => {
  console.log(`\n[painel] http://127.0.0.1:${PORTA}`);
  console.log(`[painel] config   : ${path.relative(process.cwd(), CAMINHO_CONFIG) || CAMINHO_CONFIG}`);
  console.log(`[painel] origem  (somente leitura): ${infoOrigem.host}:${infoOrigem.porta}/${infoOrigem.banco}`);
  console.log(`[painel] destino (recebe cópia)   : ${infoDestino.host}:${infoDestino.porta}/${infoDestino.banco}\n`);
});
