#!/usr/bin/env node
// Controle do painel de migração em segundo plano.
//
//   node painel.mjs iniciar   sobe o painel desligado do terminal (porta PAINEL_PORT, padrão 4871)
//   node painel.mjs status    mostra se está no ar e o andamento da cópia/sincronização (SOMENTE LEITURA)
//   node painel.mjs parar     desliga o painel; recusa se há cópia rodando (use --forcar)
//
// Regras: nunca inicia cópia, sincronização nem conferência. Isso continua sendo decisão
// de quem está na tela do painel. Não imprime URL de banco, senha nem o token do painel.
// Roda na pasta do SERVIÇO onde você está (onde ficam o .env e o painel.config.mjs); o painel em si é este
// repositório, um só para todos os serviços. Outra pasta de serviço: PAINEL_RAIZ=caminho.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const aqui = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(process.env.PAINEL_RAIZ ?? process.cwd());
const SERVIDOR = path.join(aqui, "..", "..", "servidor.mjs");
const PASTA = path.join(RAIZ, ".painel");
const ARQ_PID = path.join(PASTA, "painel.pid");
const ARQ_LOG = path.join(PASTA, "painel.log");

function lerEnv() {
  // Só a porta interessa aqui; o servidor lê o resto do .env sozinho.
  const p = path.join(RAIZ, ".env");
  if (process.env.PAINEL_PORT) return Number(process.env.PAINEL_PORT);
  try {
    const m = fs.readFileSync(p, "utf8").match(/^\s*PAINEL_PORT\s*=\s*"?(\d+)"?\s*$/m);
    if (m) return Number(m[1]);
  } catch {}
  return 4871;
}
const PORTA = lerEnv();
const BASE = `http://127.0.0.1:${PORTA}`;

const vivo = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const lerPid = () => {
  try {
    const n = Number(fs.readFileSync(ARQ_PID, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function token() {
  const r = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(3000) });
  const m = (await r.text()).match(/const TOKEN = "([0-9a-f]{32,})"/);
  // O token vai no HTML da própria página; descobre o valor sem imprimi-lo.
  return m?.[1] ?? null;
}
async function noAr() {
  try {
    await fetch(`${BASE}/`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}
async function jobAtual() {
  const t = await token();
  if (!t) return { erro: "não consegui obter o token do painel" };
  const r = await fetch(`${BASE}/api/job`, { headers: { "x-painel-token": t }, signal: AbortSignal.timeout(5000) });
  return r.json();
}

async function iniciar() {
  if (!fs.existsSync(SERVIDOR)) return console.log(`Não achei ${SERVIDOR}. O plugin precisa ficar dentro do repositório painel-migracao (plugin/).`), 1;
  if (!fs.existsSync(path.join(RAIZ, ".env"))) return console.log(`Falta o .env em ${RAIZ} (DATABASE_URL e ORIGEM_DATABASE_URL). Rode na pasta do serviço.`), 1;
  if (!fs.existsSync(path.join(RAIZ, process.env.PAINEL_CONFIG ?? "painel.config.mjs"))) return console.log(`Falta o painel.config.mjs em ${RAIZ} (ou aponte PAINEL_CONFIG). Rode na pasta do serviço.`), 1;
  if (await noAr()) return console.log(`O painel já está no ar em ${BASE}`), 0;
  fs.mkdirSync(PASTA, { recursive: true });
  fs.writeFileSync(ARQ_LOG, ""); // log novo a cada subida; não acumula
  const fd = fs.openSync(ARQ_LOG, "a");
  const filho = spawn(process.execPath, ["--env-file=.env", SERVIDOR], {
    cwd: RAIZ,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
  });
  filho.unref();
  fs.writeFileSync(ARQ_PID, String(filho.pid));
  for (let i = 0; i < 20; i++) {
    await dormir(500);
    if (await noAr()) return console.log(`Painel no ar em ${BASE} (pid ${filho.pid}). Log: .painel/painel.log`), 0;
    if (!vivo(filho.pid)) break;
  }
  const fim = fs.readFileSync(ARQ_LOG, "utf8").trim().split("\n").slice(-5).join("\n");
  console.log(`O painel não subiu. Últimas linhas do log:\n${fim}`);
  return 1;
}

async function status() {
  const pid = lerPid();
  if (!(await noAr())) {
    console.log(`Painel desligado${pid && vivo(pid) ? ` (pid ${pid} existe mas não responde na porta ${PORTA})` : ""}.`);
    return 0;
  }
  console.log(`Painel no ar em ${BASE}${pid ? ` (pid ${pid})` : ""}.`);
  const { job, erro } = await jobAtual();
  if (erro) return console.log(erro), 1;
  if (!job) return console.log("Nenhuma cópia nesta sessão do painel."), 0;
  console.log(`Job ${job.modo ?? "copiar"} · município ${job.tenant} · ${job.status} · início ${job.inicio}${job.fim ? ` · fim ${job.fim}` : ""}`);
  const f = (n) => Number(n ?? 0).toLocaleString("pt-BR");
  for (const t of job.tabelas ?? []) {
    const extra = [t.atualizadas ? `${f(t.atualizadas)} atualizadas` : "", t.erro ? `ERRO: ${t.erro}` : "", t.detalhe ?? ""].filter(Boolean).join(" · ");
    console.log(`  ${t.nome.padEnd(28)} ${String(t.status).padEnd(12)} lidas ${f(t.lidas)}/${f(t.total)} · inseridas ${f(t.inseridas)}${extra ? ` · ${extra}` : ""}`);
  }
  return 0;
}

async function parar() {
  const pid = lerPid();
  if (!(await noAr())) {
    fs.rmSync(ARQ_PID, { force: true });
    return console.log("O painel já está desligado."), 0;
  }
  if (!process.argv.includes("--forcar")) {
    const { job } = await jobAtual();
    if (job?.status === "rodando") {
      return console.log("Há uma cópia rodando. Desligar agora a interrompe (dá para retomar depois). Para desligar mesmo assim: parar --forcar"), 1;
    }
  }
  if (!pid || !vivo(pid)) return console.log(`Está no ar, mas não tenho o pid dele (subiu fora do plugin). Feche o terminal que o iniciou.`), 1;
  process.kill(pid);
  for (let i = 0; i < 10; i++) {
    await dormir(300);
    if (!(await noAr())) {
      fs.rmSync(ARQ_PID, { force: true });
      return console.log("Painel desligado."), 0;
    }
  }
  console.log("Mandei desligar, mas ainda responde."), 1;
}

const cmd = process.argv[2];
const acao = { iniciar, status, parar }[cmd];
if (!acao) {
  console.log("Uso: painel.mjs iniciar | status | parar [--forcar]");
  process.exit(2);
}
process.exitCode = (await acao()) ?? 0; // sem process.exit: no Windows ele derruba o libuv com fetch pendente
