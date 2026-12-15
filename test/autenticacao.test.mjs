import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registroDaChaveFixa, prepararChave, chaveConfere, criarSessoes, lerCookie, validarUrlPostgres } from "../autenticacao.mjs";

const pasta = () => fs.mkdtempSync(path.join(os.tmpdir(), "painel-test-"));

test("a chave só aparece na primeira execução e só o hash fica em disco", () => {
  const dir = pasta();
  const a = prepararChave(dir);
  assert.match(a.novaChave, /^pmk_[A-Za-z0-9_-]{40,}$/);
  assert.ok(!fs.readFileSync(path.join(dir, "chave.json"), "utf8").includes(a.novaChave));
  const b = prepararChave(dir);
  assert.equal(b.novaChave, null);
  assert.ok(chaveConfere(b.registro, a.novaChave));
});

test("chave errada, curta ou de outro tipo é recusada", () => {
  const { registro, novaChave } = prepararChave(pasta());
  assert.ok(!chaveConfere(registro, novaChave + "x"));
  assert.ok(!chaveConfere(registro, "pmk_"));
  assert.ok(!chaveConfere(registro, undefined));
  assert.ok(!chaveConfere(registro, { toString: () => novaChave }));
});

test("sessão expira e freio bloqueia depois de 5 falhas por IP", () => {
  let t = 1_000_000;
  const s = criarSessoes({ duracaoMs: 1000, agora: () => t });
  const { id } = s.abrir("1.1.1.1");
  assert.ok(s.obter(id));
  t += 1001;
  assert.equal(s.obter(id), null);
  for (let i = 0; i < 5; i++) s.registrarFalha("2.2.2.2");
  assert.ok(s.bloqueado("2.2.2.2"));
  assert.ok(!s.bloqueado("3.3.3.3"));
  t += 16 * 60_000;
  assert.ok(!s.bloqueado("2.2.2.2"));
});

test("lerCookie acha o cookie certo", () => {
  assert.equal(lerCookie("a=1; painel_sessao=xyz; b=2", "painel_sessao"), "xyz");
  assert.equal(lerCookie("", "painel_sessao"), null);
});

test("validarUrlPostgres aceita só postgres e nunca devolve a senha", () => {
  const ok = validarUrlPostgres("postgresql://u:segredo@db.interno:5433/meu");
  assert.ok(ok.ok);
  assert.deepEqual(ok.info, { host: "db.interno", porta: "5433", banco: "meu" });
  assert.ok(!JSON.stringify(ok.info).includes("segredo"));
  for (const ruim of ["http://x/y", "postgresql://host", "postgresql:///banco", "lixo", "", null]) assert.ok(!validarUrlPostgres(ruim).ok, String(ruim));
});

test("chave fixa por variável: confere, e recusa chave curta", () => {
  const r = registroDaChaveFixa("minha-chave-bem-longa-123");
  assert.ok(chaveConfere(r, "minha-chave-bem-longa-123"));
  assert.ok(!chaveConfere(r, "minha-chave-bem-longa-124"));
  assert.throws(() => registroDaChaveFixa("curta"));
});
