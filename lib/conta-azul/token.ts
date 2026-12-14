import { supabaseAdmin } from "./infra";
import type { RespostaToken } from "./tipos";

const AUTH = "https://api-v2.contaazul.com/oauth/token";

type Linha = {
  access_token: string | null;
  refresh_token: string | null;
  access_token_expira_em: string | null;
};

function basicAuth(): string {
  return Buffer.from(
    `${process.env.CA_CLIENT_ID}:${process.env.CA_CLIENT_SECRET}`,
  ).toString("base64");
}

async function renovar(refreshToken: string) {
  const res = await fetch(AUTH, {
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
  });

  const bruto = await res.text();
  let dados: RespostaToken = {};

  try {
    dados = bruto ? (JSON.parse(bruto) as RespostaToken) : {};
  } catch {
    dados = {};
  }

  return { ok: res.ok, status: res.status, dados, bruto };
}

async function lerLinha(): Promise<Linha | null> {
  const { data } = await supabaseAdmin()
    .from("conta_azul_config")
    .select("access_token, refresh_token, access_token_expira_em")
    .eq("id", 1)
    .maybeSingle();

  return (data as Linha) ?? null;
}

function aindaVale(token: string | null, expira: string | null): boolean {
  if (!token || !expira) return false;
  return new Date(expira).getTime() > Date.now() + 60_000;
}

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

  const r = await renovar(cfg.refresh_token);

  // Corrida: outra requisição renovou primeiro e queimou este token.
  if (!r.ok && (r.status === 400 || r.status === 401)) {
    const atual = await lerLinha();

    if (
      atual &&
      atual.refresh_token !== cfg.refresh_token &&
      aindaVale(atual.access_token, atual.access_token_expira_em)
    ) {
      return atual.access_token as string;
    }

    throw new Error(
      `Conta Azul recusou o refresh token (${r.status}). ` +
        `Autorize novamente em /api/conta-azul/oauth.`,
    );
  }

  if (!r.ok) {
    throw new Error(`Falha ao renovar token (${r.status}): ${r.bruto}`);
  }

  const t = r.dados;

  if (!t.access_token) {
    throw new Error("Conta Azul não devolveu access_token.");
  }

  await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? cfg.refresh_token,
      access_token_expira_em: new Date(
        Date.now() + (Number(t.expires_in) || 3600) * 1000,
      ).toISOString(),
      atualizado_em: new Date().toISOString(),
    })
    .eq("id", 1);

  return t.access_token;
}