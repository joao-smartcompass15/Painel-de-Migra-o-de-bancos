// Carrega e VALIDA a configuração do painel. Todo nome que vai parar em SQL (tabela, coluna,
// variável de sessão) passa por uma lista de caracteres permitidos aqui, antes de o servidor
// subir. Config errada = o painel nem inicia, com a mensagem dizendo o que corrigir.

import path from "node:path";
import { pathToFileURL } from "node:url";

const IDENT = /^[a-z_][a-z0-9_]*$/;
const GUC = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)+$/;
const TIPOS_ID = ["uuid", "bigint", "integer", "text"];
const TIPOS_MUNICIPIO = ["uuid", "integer"];

export class ConfiguracaoInvalida extends Error {}

function exigir(cond, msg) {
  if (!cond) throw new ConfiguracaoInvalida(msg);
}
const ident = (v, onde) => {
  exigir(typeof v === "string" && IDENT.test(v), `${onde}: "${v}" não é um nome válido (letras minúsculas, dígitos e _).`);
  return v;
};
const texto = (v, onde) => {
  exigir(typeof v === "string" && v.trim().length > 0 && v.length <= 80, `${onde}: texto obrigatório de até 80 caracteres.`);
  return v;
};

export function validarConfiguracao(c, pastaDoArquivo) {
  exigir(c && typeof c === "object", "a configuração precisa exportar um objeto (export default {...}).");

  const t = c.textos ?? {};
  const textos = {
    titulo: texto(t.titulo, "textos.titulo"),
    rotuloOrigem: texto(t.rotuloOrigem, "textos.rotuloOrigem"),
    rotuloDestino: texto(t.rotuloDestino, "textos.rotuloDestino"),
    rotuloMunicipio: texto(t.rotuloMunicipio, "textos.rotuloMunicipio"),
    comandoMigrations: t.comandoMigrations == null ? null : texto(t.comandoMigrations, "textos.comandoMigrations"),
  };

  const m = c.municipios ?? {};
  const tipoMunicipio = m.tipoId ?? "uuid";
  exigir(TIPOS_MUNICIPIO.includes(tipoMunicipio), `municipios.tipoId: use ${TIPOS_MUNICIPIO.join(" ou ")}.`);
  const municipios = {
    tabela: ident(m.tabela, "municipios.tabela"),
    colunaId: ident(m.colunaId, "municipios.colunaId"),
    colunaRotulo: ident(m.colunaRotulo, "municipios.colunaRotulo"),
    colunaComplemento: m.colunaComplemento == null ? null : ident(m.colunaComplemento, "municipios.colunaComplemento"),
    tipoId: tipoMunicipio,
  };

  const colunaMunicipio = ident(c.colunaMunicipio, "colunaMunicipio");
  const colunaId = ident(c.colunaId ?? "id", "colunaId");
  const tipoId = c.tipoId ?? "uuid";
  exigir(TIPOS_ID.includes(tipoId), `tipoId: use ${TIPOS_ID.join(", ")}.`);

  exigir(Array.isArray(c.tabelas) && c.tabelas.length > 0, "tabelas: informe ao menos uma.");
  const vistas = new Set();
  const tabelas = c.tabelas.map((x, i) => {
    const nome = ident(x?.nome, `tabelas[${i}].nome`);
    exigir(!vistas.has(nome), `tabelas: "${nome}" repetida.`);
    const pais = Array.isArray(x.pais) ? x.pais : [];
    for (const p of pais) {
      exigir(vistas.has(p), `tabelas: "${nome}" depende de "${p}", que precisa vir ANTES na lista (ou não existe).`);
    }
    vistas.add(nome);
    return { nome, pais: [...pais] };
  });

  let raiz = null;
  if (c.raiz != null) {
    raiz = { tabela: ident(c.raiz.tabela, "raiz.tabela"), colunaNaFilha: ident(c.raiz.colunaNaFilha, "raiz.colunaNaFilha") };
    exigir(tabelas[0].nome === raiz.tabela, `raiz: "${raiz.tabela}" precisa ser a PRIMEIRA tabela da lista.`);
  }

  const semDestino = (c.semDestino ?? []).map((n, i) => ident(n, `semDestino[${i}]`));
  for (const n of semDestino) exigir(!vistas.has(n), `semDestino: "${n}" já está em tabelas.`);

  let migrations = null;
  if (c.migrations != null) {
    const pasta = c.migrations.pasta == null ? null : path.resolve(pastaDoArquivo, c.migrations.pasta);
    migrations = {
      pasta,
      tabela: ident(c.migrations.tabela, "migrations.tabela"),
      colunaNome: ident(c.migrations.colunaNome, "migrations.colunaNome"),
    };
  }

  // Tradução ORIGEM → DESTINO (opcional): quando o serviço batiza as tabelas/colunas de outro jeito.
  // Toda a configuração acima usa os nomes da ORIGEM; o destino é achado por este mapa.
  const traducao = { tabelas: {}, colunas: {} };
  if (c.traducao != null) {
    for (const [pt, en] of Object.entries(c.traducao.tabelas ?? {})) {
      exigir(vistas.has(pt), `traducao.tabelas: "${pt}" não está em tabelas.`);
      traducao.tabelas[ident(pt, "traducao.tabelas")] = ident(en, `traducao.tabelas.${pt}`);
    }
    for (const [tabela, mapa] of Object.entries(c.traducao.colunas ?? {})) {
      exigir(vistas.has(tabela), `traducao.colunas: "${tabela}" não está em tabelas.`);
      traducao.colunas[tabela] = {};
      const destinos = new Set();
      for (const [pt, en] of Object.entries(mapa)) {
        exigir(!destinos.has(en), `traducao.colunas.${tabela}: duas colunas viram "${en}".`);
        destinos.add(en);
        traducao.colunas[tabela][ident(pt, `traducao.colunas.${tabela}`)] = ident(en, `traducao.colunas.${tabela}.${pt}`);
      }
    }
  }

  const contextoOrigem = {};
  for (const [guc, valor] of Object.entries(c.contextoOrigem ?? {})) {
    exigir(GUC.test(guc), `contextoOrigem: "${guc}" não é uma variável de sessão válida (ex.: app.tenant_id).`);
    exigir(typeof valor === "string", `contextoOrigem["${guc}"]: use texto ("{municipio}" ou um valor fixo).`);
    contextoOrigem[guc] = valor;
  }

  return { textos, municipios, colunaMunicipio, colunaId, tipoId, raiz, tabelas, semDestino, migrations, contextoOrigem, traducao };
}

export async function carregarConfiguracao(caminhoAbsoluto) {
  let mod;
  try {
    mod = await import(pathToFileURL(caminhoAbsoluto).href);
  } catch (e) {
    throw new ConfiguracaoInvalida(`não consegui carregar ${caminhoAbsoluto}: ${e?.code ?? "erro de leitura"}.`);
  }
  return validarConfiguracao(mod.default, path.dirname(caminhoAbsoluto));
}
