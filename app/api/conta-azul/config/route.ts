import { NextResponse } from "next/server";
import { usuarioAtual, NAO_AUTENTICADO } from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { lerConfig, salvarConfig } from "@/lib/conta-azul/config";
import { caListar, mensagemDeErro } from "@/lib/conta-azul/http";
import { opcoesDe, type OpcaoCA } from "@/lib/conta-azul/tipos";

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const config = await lerConfig();

    // A chave é "avisos" (plural), que é o que o painel lê. Com "aviso" no
    // singular, esta mensagem nunca aparecia na tela.
    if (!config.conectado) {
      return NextResponse.json({
        config,
        categorias: [],
        contas: [],
        centros: [],
        avisos: ["Conta Azul ainda não autorizada. Clique em Conectar."],
      });
    }

    const token = await obterAccessToken();

    const [categorias, contas, centros] = await Promise.all([
      caListar<OpcaoCA>(token, "/v1/financeiro/categorias", {
        params: { tipo: "RECEITA" },
      }),
      // Mesmo endpoint da rota /opcoes. "/v1/conta-financeira" não existe na
      // API v2 — era o que fazia as contas voltarem vazias aqui.
      caListar<OpcaoCA>(token, "/v1/financeiro/contas-financeiras", {
        params: { apenas_ativo: "true", mostrar_caixinha: "true" },
      }),
      caListar<OpcaoCA>(token, "/v1/financeiro/centros-de-custo", {
        params: { status: "ATIVO" },
      }),
    ]);

    return NextResponse.json({
      config,
      categorias: opcoesDe(categorias.itens),
      contas: opcoesDe(contas.itens),
      centros: opcoesDe(centros.itens),
      avisos: [
        categorias.ok ? null : `Categorias: ${categorias.erro}`,
        contas.ok ? null : `Contas: ${contas.erro}`,
        centros.ok ? null : `Centros de custo: ${centros.erro}`,
      ].filter(Boolean),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao consultar o Conta Azul.") },
      { status: 422 },
    );
  }
}

export async function POST(request: Request) {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const corpo = await request.json();

    await salvarConfig({
      id_categoria: corpo.id_categoria || null,
      id_conta_financeira: corpo.id_conta_financeira || null,
      id_centro_custo: corpo.id_centro_custo || null,
      id_centro_custo_padrao: corpo.id_centro_custo_padrao || null,
      id_cliente_padrao: corpo.id_cliente_padrao || null,
      usar_api_financeira: Boolean(corpo.usar_api_financeira),
    });

    return NextResponse.json({ ok: true, config: await lerConfig() });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao salvar.") },
      { status: 422 },
    );
  }
}