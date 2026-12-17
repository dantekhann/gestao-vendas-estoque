import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { supabaseAdmin, usuarioAtual } from "@/lib/conta-azul/infra";

// Janela para o usuário concluir o login no Conta Azul.
// Passado esse tempo, o state precisa ser gerado de novo.
const STATE_MINUTOS = 30;

// A rota de autorização do Conta Azul é uma SPA: os parâmetros entram
// depois do "#", não antes. Trocar por "?..." quebra o fluxo.
const URL_AUTORIZAR = "https://login.contaazul.com/#/oauth/authorize";

// Escopos do app registrado no portal do Conta Azul. Se o app foi criado
// com outro conjunto, o authorize recusa com invalid_scope.
const ESCOPOS = "openid profile aws.cognito.signin.user.admin";

function erro(texto: string, status: number) {
  return NextResponse.json(
    { erro: texto },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET() {
  if (!(await usuarioAtual())) {
    return erro("Não autenticado.", 401);
  }

  const clientId = process.env.CA_CLIENT_ID;
  const clientSecret = process.env.CA_CLIENT_SECRET;
  const redirectUri = process.env.CA_REDIRECT_URI;

  // O secret não é usado aqui, mas sem ele a troca do code pelo token falha
  // no callback. Melhor descobrir isso agora do que depois de autorizar.
  const faltando = [
    !clientId ? "CA_CLIENT_ID" : null,
    !clientSecret ? "CA_CLIENT_SECRET" : null,
    !redirectUri ? "CA_REDIRECT_URI" : null,
  ].filter((v): v is string => Boolean(v));

  if (faltando.length > 0) {
    return erro(
      `Variáveis de ambiente ausentes: ${faltando.join(", ")}. ` +
        `Configure na Vercel antes de conectar.`,
      500,
    );
  }

  const state = randomUUID();
  const expiraEm = new Date(Date.now() + STATE_MINUTOS * 60_000).toISOString();

  const { data, error } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({
      oauth_state: state,
      oauth_state_expira_em: expiraEm,
    })
    .eq("id", 1)
    .select("id");

  if (error) {
    return erro(`Falha ao gravar o state: ${error.message}`, 500);
  }

  if (!data || data.length === 0) {
    return erro(
      "Nenhuma linha de conta_azul_config com id = 1 para atualizar. " +
        "O OAuth grava o state nessa linha.",
      500,
    );
  }

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId as string,
    redirect_uri: redirectUri as string,
    state,
    scope: ESCOPOS,
  });

  return NextResponse.redirect(`${URL_AUTORIZAR}?${params.toString()}`);
}