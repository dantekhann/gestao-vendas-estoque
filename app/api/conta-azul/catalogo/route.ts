import { NextResponse } from "next/server";
import { usuarioAtual, NAO_AUTENTICADO } from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { mensagemDeErro } from "@/lib/conta-azul/http";
import {
  sincronizarCatalogo,
  aplicarVinculosManuais,
} from "@/lib/conta-azul/produtos";

export async function GET(request: Request) {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const busca = new URL(request.url).searchParams.get("busca") ?? undefined;
    const token = await obterAccessToken();
    const relatorio = await sincronizarCatalogo(token, false, busca);
    return NextResponse.json(relatorio);
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao comparar catálogos.") },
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

    if (Array.isArray(corpo.vinculos)) {
      const vinculos = corpo.vinculos.slice(0, 200);
      return NextResponse.json(await aplicarVinculosManuais(vinculos));
    }

    const token = await obterAccessToken();
    const relatorio = await sincronizarCatalogo(token, true, corpo.busca);
    return NextResponse.json(relatorio);
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao vincular produtos.") },
      { status: 422 },
    );
  }
}