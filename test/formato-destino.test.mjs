import test from "node:test";
import assert from "node:assert/strict";
import { converterNomesDoDestino, validarConfiguracao } from "../configuracao.mjs";

const modelo = {
  textos: { titulo: "T", rotuloOrigem: "monólito", rotuloDestino: "serviço", rotuloMunicipio: "município" },
  municipios: { tabela: "prefeitura", colunaId: "id", colunaRotulo: "municipio", tipoId: "uuid" },
  colunaMunicipio: "tenant_id", colunaId: "id", tipoId: "uuid", raiz: null,
  tabelas: [{ nome: "batch", pais: [] }, { nome: "process", pais: ["batch"] }],
  traducao: { tabelas: { batch: "lote", process: "processo" }, colunas: { batch: { name: "nome" }, process: { batch_id: "lote_id" } } },
};

test("modelo com nomes do destino vira o formato do painel (nomes da origem + tradução origem → destino)", () => {
  const c = validarConfiguracao(converterNomesDoDestino(modelo), ".");
  assert.deepEqual(c.tabelas.map((t) => t.nome), ["lote", "processo"]);
  assert.deepEqual(c.tabelas[1].pais, ["lote"]);
  assert.deepEqual(c.traducao.tabelas, { lote: "batch", processo: "process" });
  assert.deepEqual(c.traducao.colunas, { lote: { nome: "name" }, processo: { lote_id: "batch_id" } });
  assert.equal(c.municipios.tabela, "prefeitura");
});

test("raiz também é convertida", () => {
  const m = { ...modelo, raiz: { tabela: "batch", colunaNaFilha: "batch_id" } };
  const r = converterNomesDoDestino(m).raiz;
  assert.deepEqual(r, { tabela: "lote", colunaNaFilha: "lote_id" });
});

test("sem tradução, os nomes ficam como estão", () => {
  const c = converterNomesDoDestino({ ...modelo, traducao: undefined });
  assert.deepEqual(c.tabelas.map((t) => t.nome), ["batch", "process"]);
});
