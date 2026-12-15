// Autenticação do painel quando ele roda exposto (VPS/Dokploy).
//
//   - Chave de acesso: gerada UMA vez na primeira execução e mostrada UMA vez (log de inicialização).
//     Só o hash (scrypt, com sal) fica gravado em disco; a chave em si nunca é guardada.
//   - Login: a chave vira uma sessão (cookie HttpOnly + SameSite=Strict) com expiração.
//   - Freio: poucas tentativas erradas por IP e no total; depois disso, bloqueio temporário.
//
// Para trocar a chave: apague chave.json do volume de dados e reinicie (uma nova será mostrada uma vez).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PREFIXO = "pmk_";
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derivar(chave, sal) {
  return crypto.scryptSync(chave, sal, 32, SCRYPT);
}

/**
 * Chave definida pelo dono numa variável de ambiente (PAINEL_CHAVE): vale no lugar da gerada, não precisa
 * caçar nada no log e sobrevive a redeploy sem volume. Só o hash fica em memória.
 */
export function registroDaChaveFixa(chave) {
  if (typeof chave !== "string" || chave.length < 16 || chave.length > 200) throw new Error("PAINEL_CHAVE precisa ter de 16 a 200 caracteres.");
  const sal = crypto.randomBytes(16);
  return { versao: 1, origem: "env", sal: sal.toString("hex"), hash: derivar(chave, sal).toString("hex") };
}

/** Cria a chave se ainda não existe. Devolve `{ novaChave }` só na primeira vez; depois, `{ novaChave: null }`. */
export function prepararChave(pastaDados) {
  const arquivo = path.join(pastaDados, "chave.json");
  if (fs.existsSync(arquivo)) {
    const j = JSON.parse(fs.readFileSync(arquivo, "utf8"));
    if (typeof j.sal !== "string" || typeof j.hash !== "string") throw new Error("chave.json inválido (apague para gerar outra chave).");
    return { arquivo, novaChave: null, registro: j };
  }
  fs.mkdirSync(pastaDados, { recursive: true });
  const chave = PREFIXO + crypto.randomBytes(32).toString("base64url");
  const sal = crypto.randomBytes(16);
  const registro = { versao: 1, criadaEm: new Date().toISOString(), sal: sal.toString("hex"), hash: derivar(chave, sal).toString("hex") };
  // wx: nunca sobrescreve uma chave existente (duas instâncias subindo juntas).
  fs.writeFileSync(arquivo, JSON.stringify(registro), { flag: "wx", mode: 0o600 });
  return { arquivo, novaChave: chave, registro };
}

export function chaveConfere(registro, tentativa) {
  if (typeof tentativa !== "string" || tentativa.length < 8 || tentativa.length > 200) return false;
  const esperado = Buffer.from(registro.hash, "hex");
  const obtido = derivar(tentativa, Buffer.from(registro.sal, "hex"));
  return esperado.length === obtido.length && crypto.timingSafeEqual(esperado, obtido);
}

/** Sessões em memória (reiniciar o painel derruba todas) e freio de tentativas. */
export function criarSessoes({ duracaoMs = 8 * 3_600_000, maxFalhasPorIp = 5, maxFalhasTotal = 30, janelaMs = 15 * 60_000, agora = Date.now } = {}) {
  const sessoes = new Map(); // id -> { csrf, expira }
  const falhasPorIp = new Map(); // ip -> [instantes]
  let falhasTotal = [];

  const limpar = (lista) => {
    const t = agora();
    while (lista.length && t - lista[0] > janelaMs) lista.shift();
    return lista;
  };

  return {
    bloqueado(ip) {
      limpar(falhasTotal);
      if (falhasTotal.length >= maxFalhasTotal) return true;
      return limpar(falhasPorIp.get(ip) ?? []).length >= maxFalhasPorIp;
    },
    registrarFalha(ip) {
      const l = falhasPorIp.get(ip) ?? [];
      l.push(agora());
      falhasPorIp.set(ip, l);
      falhasTotal.push(agora());
    },
    abrir(ip) {
      falhasPorIp.delete(ip);
      const id = crypto.randomBytes(32).toString("base64url");
      const s = { csrf: crypto.randomBytes(24).toString("base64url"), expira: agora() + duracaoMs };
      sessoes.set(id, s);
      return { id, csrf: s.csrf, duracaoMs };
    },
    /** Devolve a sessão válida ou null (e descarta as vencidas). */
    obter(id) {
      if (!id) return null;
      const s = sessoes.get(id);
      if (!s) return null;
      if (s.expira <= agora()) {
        sessoes.delete(id);
        return null;
      }
      return s;
    },
    fechar(id) {
      sessoes.delete(id);
    },
    tamanho: () => sessoes.size,
  };
}

export function lerCookie(cabecalho, nome) {
  for (const parte of String(cabecalho ?? "").split(";")) {
    const i = parte.indexOf("=");
    if (i > 0 && parte.slice(0, i).trim() === nome) return parte.slice(i + 1).trim();
  }
  return null;
}

/** Só aceita postgres:// ou postgresql:// e devolve host/porta/banco (nunca usuário nem senha). */
export function validarUrlPostgres(texto) {
  if (typeof texto !== "string" || texto.length === 0 || texto.length > 600) return { ok: false, erro: "informe a URL de conexão (até 600 caracteres)" };
  let u;
  try {
    u = new URL(texto.trim());
  } catch {
    return { ok: false, erro: "URL inválida: use postgresql://usuario:senha@host:5432/banco" };
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return { ok: false, erro: "a URL precisa começar com postgresql://" };
  if (!u.hostname) return { ok: false, erro: "a URL não tem host" };
  const banco = u.pathname.replace(/^\//, "");
  if (!banco) return { ok: false, erro: "a URL não informa o banco (…/nome_do_banco)" };
  return { ok: true, url: texto.trim(), info: { host: u.hostname, porta: u.port || "5432", banco } };
}
