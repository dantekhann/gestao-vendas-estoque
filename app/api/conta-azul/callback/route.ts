import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { supabaseAdmin } from "@/lib/conta-azul/infra";
import type { RespostaToken } from "@/lib/conta-azul/tipos";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const erro = url.searchParams.get("error");

  const destino = new URL("/conta-azul", url.origin);

  if (erro || !code) {
    destino.searchParams.set("ca", `erro:${erro ?? "sem_code"}`);
    return NextResponse.redirect(destino);
  }

  const cookieStore = await cookies();
  const esperado = cookieStore.get("ca_oauth_state")?.value;

  if (!esperado || esperado !== state) {
    destino.searchParams.set("ca", "erro:state_invalido");
    return NextResponse.redirect(destino);
  }

  const basic = Buffer.from(
    `${process.env.CA_CLIENT_ID}:${process.env.CA_CLIENT_SECRET}`,
  ).toString("base64");

  const res = await fetch("https://auth.contaazul.com/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: process.env.CA_REDIRECT_URI!,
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

  if (!res.ok || !t?.refresh_token) {
    destino.searchParams.set("ca", `erro:token_${res.status}`);
    return NextResponse.redirect(destino);
  }

  await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      access_token_expira_em: new Date(
        Date.now() + (Number(t.expires_in) || 3600) * 1000,
      ).toISOString(),
      conectado_em: new Date().toISOString(),
      atualizado_em: new Date().toISOString(),
    })
    .eq("id", 1);

  destino.searchParams.set("ca", "conectado");

  const final = NextResponse.redirect(destino);
  final.cookies.delete("ca_oauth_state");
  return final;
}