import { NextResponse } from "next/server";
import { usuarioAtual, NAO_AUTENTICADO } from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { lerConfig, salvarConfig } from "@/lib/conta-azul/config";
import { caListar } from "@/lib/conta-azul/http";

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const config = await lerConfig();

    if (!config.conectado) {
      return NextResponse.json({
        config,
        categorias: [],
        contas: [],
        centros: [],
        aviso: "Conta Azul ainda não autorizada.",
      });
    }

    const token = await obterAccessToken();

    const [categorias, contas, centros] = await Promise.all([
      caListar<any>(token, "/v1/financeiro/categorias", {
        params: { tipo: "RECEITA" },
      }),
      caListar<any>(token, "/v1/conta-financeira", {
        params: { apenas_ativo: true },
      }),
      caListar<any>(token, "/v1/financeiro/centros-de-custo", {
        params: { status: "ATIVO" },
      }),
    ]);

    return NextResponse.json({
      config,
      categorias: (categorias.itens ?? []).map((c) => ({
        id: c.id,
        nome: c.nome ?? c.id,
      })),
      contas: (contas.itens ?? []).map((c) => ({
        id: c.id,
        nome: c.nome ?? c.id,
      })),
      centros: (centros.itens ?? []).map((c) => ({
        id: c.id,
        nome: c.nome ?? c.id,
      })),
      avisos: [
        categorias.ok ? null : `Categorias: ${categorias.erro}`,
        contas.ok ? null : `Contas: ${contas.erro}`,
        centros.ok ? null : `Centros de custo: ${centros.erro}`,
      ].filter(Boolean),
    });
  } catch (e: any) {
    return NextResponse.json(
      { erro: e?.message ?? "Falha ao consultar o Conta Azul." },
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
      id_cliente_padrao: corpo.id_cliente_padrao || null,
      usar_api_financeira: Boolean(corpo.usar_api_financeira),
    });

    return NextResponse.json({ ok: true, config: await lerConfig() });
  } catch (e: any) {
    return NextResponse.json(
      { erro: e?.message ?? "Falha ao salvar." },
      { status: 422 },
    );
  }
}