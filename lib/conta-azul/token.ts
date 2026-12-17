import { supabaseAdmin } from "./infra";
import type { RespostaToken } from "./tipos";

const AUTH = "https://api-v2.contaazul.com/oauth/token";

// Tempo máximo por chamada. Sem isso, uma conexão pendurada trava a rota
// até o limite da Vercel.
const TIMEOUT_MS = 20_000;

// Renova 60s antes de vencer, para o token não expirar no meio da requisição.
const MARGEM_MS = 60_000;

// Quantas vezes procurar um token renovado por outra execução antes de desistir.
const TENTATIVAS_CORRIDA = 3;

type Linha = {
  access_token: string | null;
  refresh_token: string | null;
  access_token_expira_em: string | null;
};

type ResultadoRenovacao = {
  ok: boolean;
  status: number;
  dados: RespostaToken;
  bruto: string;
};

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Evita que um corpo de erro carregue token para dentro de uma mensagem
// que vai aparecer na tela ou no log.
function resumir(texto: string, status: number): string {
  if (!texto) return `HTTP ${status} sem corpo`;

  const limpo = texto.length > 400 ? `${texto.slice(0, 400)}...` : texto;

  return limpo
    .replace(/"access_token"\s*:\s*"[^"]*"/g, '"access_token":"***"')
    .replace(/"refresh_token"\s*:\s*"[^"]*"/g, '"refresh_token":"***"');
}

function credenciais(): { id: string; secret: string } {
  const id = process.env.CA_CLIENT_ID;
  const secret = process.env.CA_CLIENT_SECRET;

  if (!id || !secret) {
    throw new Error(
      "CA_CLIENT_ID e CA_CLIENT_SECRET precisam estar definidos. " +
        "Configure na Vercel (e no .env.local, para desenvolvimento) " +
        "antes de usar a integração.",
    );
  }

  return { id, secret };
}

function basicAuth(): string {
  const { id, secret } = credenciais();
  return Buffer.from(`${id}:${secret}`).toString("base64");
}

async function lerLinha(): Promise<Linha | null> {
  const { data, error } = await supabaseAdmin()
    .from("conta_azul_config")
    .select("access_token, refresh_token, access_token_expira_em")
    .eq("id", 1)
    .maybeSingle();

  // Antes isto era ignorado: uma falha de banco virava "não conectada",
  // mensagem que mandaria você reautorizar sem necessidade.
  if (error) {
    throw new Error(`Falha ao ler conta_azul_config: ${error.message}`);
  }

  return (data as Linha) ?? null;
}

function aindaVale(
  token: string | null,
  expira: string | null,
  margem = MARGEM_MS,
): boolean {
  if (!token || !expira) return false;
  return new Date(expira).getTime() > Date.now() + margem;
}

async function renovar(refreshToken: string): Promise<ResultadoRenovacao> {
  let res: Response;

  try {
    res = await fetch(AUTH, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth()}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "falha de rede";
    return { ok: false, status: 0, dados: {}, bruto: `rede: ${msg}` };
  }

  const bruto = await res.text();
  let dados: RespostaToken = {};

  try {
    dados = bruto ? (JSON.parse(bruto) as RespostaToken) : {};
  } catch {
    dados = {};
  }

  return { ok: res.ok, status: res.status, dados, bruto };
}

// 429 e 5xx são transitórios: repetir resolve. 400/401 são definitivos.
async function renovarComRetry(
  refreshToken: string,
  tentativas = 3,
): Promise<ResultadoRenovacao> {
  let ultimo: ResultadoRenovacao = {
    ok: false,
    status: 0,
    dados: {},
    bruto: "sem tentativa",
  };

  for (let i = 0; i < tentativas; i++) {
    const r = await renovar(refreshToken);

    if (r.ok) return r;

    ultimo = r;

    const transitorio = r.status === 0 || r.status === 429 || r.status >= 500;
    if (!transitorio) return r;

    if (i < tentativas - 1) await esperar(500 * (i + 1));
  }

  return ultimo;
}

// O refresh_token rotaciona: se outra execução renovou primeiro, a nossa
// tentativa queima a cópia antiga e recebe 400. Nesse caso o token novo já
// pode estar no banco — mas talvez ainda não, daí a espera entre tentativas.
async function tokenDeOutraExecucao(
  refreshUsado: string,
): Promise<string | null> {
  for (let i = 0; i < TENTATIVAS_CORRIDA; i++) {
    const atual = await lerLinha();

    if (
      atual?.refresh_token &&
      atual.refresh_token !== refreshUsado &&
      aindaVale(atual.access_token, atual.access_token_expira_em, 0)
    ) {
      return atual.access_token as string;
    }

    if (i < TENTATIVAS_CORRIDA - 1) await esperar(300 * (i + 1));
  }

  return null;
}

async function persistir(t: RespostaToken, refreshAnterior: string) {
  const { error } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      access_token: t.access_token,
      // Se o provedor não devolver um novo refresh, mantém o atual.
      refresh_token: t.refresh_token ?? refreshAnterior,
      access_token_expira_em: new Date(
        Date.now() + (Number(t.expires_in) || 3600) * 1000,
      ).toISOString(),
      atualizado_em: new Date().toISOString(),
    })
    .eq("id", 1);

  if (error) {
    throw new Error(
      `Token renovado, mas falhou ao gravar em conta_azul_config: ${error.message}. ` +
        `O próximo uso vai renovar novamente e o refresh anterior pode ser recusado.`,
    );
  }
}

// Dentro de uma mesma instância, chamadas concorrentes compartilham a mesma
// renovação em vez de queimarem o refresh_token uma da outra.
let renovacaoEmAndamento: Promise<string> | null = null;

// Devolve um access_token válido, renovando quando necessário.
// O refresh_token rotaciona: o novo é sempre persistido antes de retornar.
export async function obterAccessToken(): Promise<string> {
  const cfg = await lerLinha();

  if (!cfg?.refresh_token) {
    throw new Error(
      "Conta Azul não conectada. Autorize em /api/conta-azul/oauth.",
    );
  }

  if (aindaVale(cfg.access_token, cfg.access_token_expira_em)) {
    return cfg.access_token as string;
  }

  if (renovacaoEmAndamento) return renovacaoEmAndamento;

  renovacaoEmAndamento = renovarAgora(cfg.refresh_token);

  try {
    return await renovacaoEmAndamento;
  } finally {
    renovacaoEmAndamento = null;
  }
}

async function renovarAgora(refreshToken: string): Promise<string> {
  const r = await renovarComRetry(refreshToken);

  if (!r.ok && (r.status === 400 || r.status === 401)) {
    const deOutra = await tokenDeOutraExecucao(refreshToken);
    if (deOutra) return deOutra;

    throw new Error(
      `Conta Azul recusou o refresh token (${r.status}). ` +
        `Autorize novamente em /api/conta-azul/oauth.`,
    );
  }

  if (!r.ok) {
    throw new Error(
      `Falha ao renovar token (${r.status}): ${resumir(r.bruto, r.status)}`,
    );
  }

  const t = r.dados;

  if (!t.access_token) {
    throw new Error("Conta Azul não devolveu access_token.");
  }

  await persistir(t, refreshToken);

  return t.access_token;
}