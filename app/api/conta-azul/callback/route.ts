import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/conta-azul/infra";
import type { RespostaToken } from "@/lib/conta-azul/tipos";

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

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const erro = url.searchParams.get("error");

  const destino = new URL("/conta-azul", url.origin);

  if (erro || !code) {
    await registrar("sem_code", erro ?? "code ausente");
    destino.searchParams.set("ca", `erro:${erro ?? "sem_code"}`);
    return NextResponse.redirect(destino);
  }

  const { data: cfg, error: erroCfg } = await supabaseAdmin()
    .from("conta_azul_config")
    .select("oauth_state, oauth_state_expira_em")
    .eq("id", 1)
    .single();

  if (erroCfg) {
    await registrar("db_leitura", erroCfg.message);
    destino.searchParams.set("ca", `erro:db_${erroCfg.code ?? "leitura"}`);
    return NextResponse.redirect(destino);
  }

  const stateValido =
    !!cfg?.oauth_state &&
    cfg.oauth_state === state &&
    !!cfg.oauth_state_expira_em &&
    new Date(cfg.oauth_state_expira_em) > new Date();

  if (!stateValido) {
    await registrar(
      "state_invalido",
      `recebido=${state ?? "vazio"} banco=${cfg?.oauth_state ?? "vazio"} expira=${cfg?.oauth_state_expira_em ?? "vazio"}`
    );
    destino.searchParams.set("ca", "erro:state_invalido");
    return NextResponse.redirect(destino);
  }

  const clientId = process.env.CA_CLIENT_ID;
  const clientSecret = process.env.CA_CLIENT_SECRET;
  const redirectUri = process.env.CA_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    await registrar(
      "config",
      `id=${!!clientId} secret=${!!clientSecret} uri=${!!redirectUri}`
    );
    destino.searchParams.set("ca", "erro:config");
    return NextResponse.redirect(destino);
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

    const res = await fetch("https://api-v2.contaazul.com/oauth/token", {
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
  });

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
      `id_len=${clientId.length} secret_len=${clientSecret.length} uri=${redirectUri} resp=${texto}`
    );
    destino.searchParams.set("ca", `erro:token_${res.status}`);
    return NextResponse.redirect(destino);
  }

  const { error: erroUpdate } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      access_token_expira_em: new Date(
        Date.now() + (Number(t.expires_in) || 3600) * 1000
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
    destino.searchParams.set("ca", `erro:db_${erroUpdate.code ?? "update"}`);
    return NextResponse.redirect(destino);
  }

  destino.searchParams.set("ca", "conectado");
  return NextResponse.redirect(destino);
}