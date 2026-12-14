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
      { status: 500 }
    );
  }

  const state = randomUUID();

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope: "openid profile aws.cognito.signin.user.admin",
  });

  const res = NextResponse.redirect(
    `https://login.contaazul.com/#/oauth/authorize?${params.toString()}`
  );

  res.cookies.set("ca_oauth_state", state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });

  return res;
}