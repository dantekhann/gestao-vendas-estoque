import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { supabaseAdmin, usuarioAtual } from "@/lib/conta-azul/infra";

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

  const { data, error } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      oauth_state: state,
      oauth_state_expira_em: new Date(
        Date.now() + 30 * 60 * 1000
      ).toISOString(),
    })
    .eq("id", 1)
    .select("id");

  if (error) {
    return NextResponse.json(
      { erro: `Falha ao gravar o state: ${error.message}` },
      { status: 500 }
    );
  }

  if (!data || data.length === 0) {
    return NextResponse.json(
      { erro: "Nenhuma linha de conta_azul_config com id = 1 para atualizar." },
      { status: 500 }
    );
  }

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope: "openid profile aws.cognito.signin.user.admin",
  });

  return NextResponse.redirect(
    `https://login.contaazul.com/#/oauth/authorize?${params.toString()}`
  );
}