import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/conta-azul/infra";
import type { RespostaToken } from "@/lib/conta-azul/tipos";

const TOKEN_URL = "https://api-v2.contaazul.com/oauth/token";

// Registra o motivo no banco para você ver na tela, e no log da Vercel.
async function registrar(motivo: string, detalhe?: string) {
  const texto = (detalhe ? `${motivo}: ${detalhe}` : motivo).slice(0, 900);
  console.error("[conta-azul]", texto);

  await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      ultimo_erro: texto,
      ultima_tentativa_em: new Date().toISOString(),
    })
    .eq("id", 1);
}

// Redireciona de volta para o painel com um status legível na query.
function voltar(origem: string, ca: string) {
  const destino = new URL("/conta-azul", origem);
  destino.searchParams.set("ca", ca);
  return NextResponse.redirect(destino);
}

// O state é de uso único: invalida assim que é conferido, dê certo ou errado.
// Sem isso, o mesmo state vale até expirar e pode ser reaproveitado.
async function limparState() {
  await supabaseAdmin()
    .from("conta_azul_config")
    .update({ oauth_state: null, oauth_state_expira_em: null })
    .eq("id", 1);
}

// Evita despejar token no log quando a resposta vem em formato inesperado.
function resumirResposta(texto: string, status: number): string {
  if (!texto) return `HTTP ${status} sem corpo`;
  const limpo = texto.length > 400 ? `${texto.slice(0, 400)}...` : texto;
  return limpo.replace(/"access_token"\s*:\s*"[^"]*"/g, '"access_token":"***"')
    .replace(/"refresh_token"\s*:\s*"[^"]*"/g, '"refresh_token":"***"');
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const erro = url.searchParams.get("error");
  const erroDescricao = url.searchParams.get("error_description");

  // 1. O usuário recusou ou o Conta Azul abortou o fluxo.
  if (erro) {
    await registrar(
      "autorizacao_recusada",
      `${erro}${erroDescricao ? ` — ${erroDescricao}` : ""}`,
    );
    return voltar(url.origin, `erro:${erro}`);
  }

  if (!code) {
    await registrar("sem_code", "callback sem parâmetro code");
    return voltar(url.origin, "erro:sem_code");
  }

  // 2. Lê o state esperado.
  const { data: cfg, error: erroCfg } = await supabaseAdmin()
    .from("conta_azul_config")
    .select("oauth_state, oauth_state_expira_em")
    .eq("id", 1)
    .single();

  if (erroCfg) {
    await registrar("db_leitura", erroCfg.message);
    return voltar(url.origin, `erro:db_${erroCfg.code ?? "leitura"}`);
  }

  const esperado = cfg?.oauth_state ?? null;
  const expira = cfg?.oauth_state_expira_em ?? null;

  const stateValido =
    Boolean(esperado) && esperado === state && Boolean(expira)
      ? new Date(expira as string) > new Date()
      : false;

  // Consome o state antes de decidir: um código de autorização vale uma vez só,
  // e o state também não deve sobreviver a esta tentativa.
  await limparState();

  if (!stateValido) {
    await registrar(
      "state_invalido",
      `recebido=${state ?? "vazio"} banco=${esperado ?? "vazio"} expira=${expira ?? "vazio"}`,
    );
    return voltar(url.origin, "erro:state_invalido");
  }

  // 3. Credenciais.
  const clientId = process.env.CA_CLIENT_ID;
  const clientSecret = process.env.CA_CLIENT_SECRET;
  const redirectUri = process.env.CA_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    await registrar(
      "config",
      `id=${Boolean(clientId)} secret=${Boolean(clientSecret)} uri=${Boolean(redirectUri)}`,
    );
    return voltar(url.origin, "erro:config");
  }

  // 4. Troca o code pelo token.
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  let res: Response;

  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "falha de rede";
    await registrar("token_rede", msg);
    return voltar(url.origin, "erro:token_rede");
  }

  const texto = await res.text();
  let t: RespostaToken | null = null;

  try {
    t = texto ? (JSON.parse(texto) as RespostaToken) : null;
  } catch {
    t = null;
  }

  if (!res.ok || !t?.access_token || !t?.refresh_token) {
    await registrar(
      `token_${res.status}`,
      `id_len=${clientId.length} secret_len=${clientSecret.length} ` +
        `uri=${redirectUri} resp=${resumirResposta(texto, res.status)}`,
    );
    return voltar(url.origin, `erro:token_${res.status}`);
  }

  // 5. Grava os tokens e limpa o estado de erro anterior.
  const { error: erroUpdate } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      access_token_expira_em: new Date(
        Date.now() + (Number(t.expires_in) || 3600) * 1000,
      ).toISOString(),
      conectado_em: new Date().toISOString(),
      atualizado_em: new Date().toISOString(),
      oauth_state: null,
      oauth_state_expira_em: null,
      ultimo_erro: null,
    })
    .eq("id", 1);

  if (erroUpdate) {
    await registrar("db_update", erroUpdate.message);
    return voltar(url.origin, `erro:db_${erroUpdate.code ?? "update"}`);
  }

  return voltar(url.origin, "conectado");
}