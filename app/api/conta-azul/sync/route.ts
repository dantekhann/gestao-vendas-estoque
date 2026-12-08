import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { mensagemDeErro } from "@/lib/conta-azul/http";
import { sincronizarVenda, type ResultadoSync } from "@/lib/conta-azul/vendas";

export async function POST(request: Request) {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  const corpo = await request.json().catch(() => ({}));
  const sb = supabaseAdmin();

  try {
    // Lote de pendentes
    if (corpo.pendentes) {
      const limite = Math.min(Math.max(Number(corpo.pendentes) || 10, 1), 50);

      const { data: fila, error } = await sb
        .from("vendas")
        .select("id")
        .is("conta_azul_id", null)
        .neq("forma_pagamento", "ORCAMENTO")
        .or("sync_status.is.null,sync_status.eq.ERRO")
        .order("created_at", { ascending: true })
        .limit(limite);

      if (error) throw new Error(error.message);

      const resultado: ResultadoSync[] = [];

      for (const v of fila ?? []) {
        try {
          resultado.push(await sincronizarVenda(v.id));
        } catch (e: unknown) {
          resultado.push({
            ok: false,
            vendaId: v.id,
            erro: mensagemDeErro(e),
          });
        }
      }

      return NextResponse.json({
        processadas: resultado.length,
        sucesso: resultado.filter((r) => r.ok).length,
        falhas: resultado.filter((r) => !r.ok).length,
        resultado,
      });
    }

    // Venda única
    const vendaId = corpo.vendaId as string | undefined;
    if (!vendaId) {
      return NextResponse.json(
        { erro: "Informe vendaId ou pendentes." },
        { status: 400 },
      );
    }

    return NextResponse.json(await sincronizarVenda(vendaId));
  } catch (e: unknown) {
    return NextResponse.json(
      { ok: false, erro: mensagemDeErro(e, "Falha ao sincronizar.") },
      { status: 422 },
    );
  }
}