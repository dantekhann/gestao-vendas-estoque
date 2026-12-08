import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { usuarioAtual } from "@/lib/conta-azul/infra";

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json({ erro: "Não autenticado." }, { status: 401 });
  }

  const clientId = process.env.CA_CLIENT_ID;
  const redirectUri = process.env.CA_REDIRECT_URI;

  if (!clientId || !redirectUri) {
    return NextResponse.json(
      { erro: "CA_CLIENT_ID e CA_REDIRECT_URI precisam estar definidos." },
      { status: 500 },
    );
  }

  const state = randomUUID();
  const url = new URL("https://auth.contaazul.com/oauth2/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", "openid profile aws.cognito.signin.user.admin");

  const res = NextResponse.redirect(url.toString());
  res.cookies.set("ca_oauth_state", state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });

  return res;
}