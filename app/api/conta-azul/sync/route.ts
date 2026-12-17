import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { mensagemDeErro } from "@/lib/conta-azul/http";
import {
  sincronizarVenda,
  lockExpiradoEm,
  type ResultadoSync,
} from "@/lib/conta-azul/vendas";

type LinhaFila = { id: string; created_at: string | null };

// O motivo de não usar um único .or() com a data: o valor de timestamp carrega
// ":", "." e "+", que são separadores na sintaxe de filtro do PostgREST.
// Três consultas simples fazem o mesmo sem montar string.
async function filaDePendentes(limite: number): Promise<string[]> {
  const sb = supabaseAdmin();
  const expirado = lockExpiradoEm();

  const base = () =>
    sb
      .from("vendas")
      .select("id, created_at")
      .is("conta_azul_id", null)
      .neq("forma_pagamento", "ORCAMENTO");

  const [livres, travadas, semData] = await Promise.all([
    // Nunca enviadas ou com erro anterior.
    base().or("sync_status.is.null,sync_status.eq.ERRO"),
    // Enviando, mas com o lock vencido: o processo morreu no meio.
    base().eq("sync_status", "ENVIANDO").lt("sync_lock_em", expirado),
    // Enviando sem data de lock: estado herdado de versão anterior do código.
    base().eq("sync_status", "ENVIANDO").is("sync_lock_em", null),
  ]);

  for (const r of [livres, travadas, semData]) {
    if (r.error) throw new Error(`Falha ao ler a fila: ${r.error.message}`);
  }

  const vistos = new Set<string>();
  const todas: LinhaFila[] = [];

  for (const r of [livres, travadas, semData]) {
    for (const v of (r.data ?? []) as LinhaFila[]) {
      if (vistos.has(v.id)) continue;
      vistos.add(v.id);
      todas.push(v);
    }
  }

  todas.sort((a, b) => {
    const ta = a.created_at ? Date.parse(a.created_at) : 0;
    const tb = b.created_at ? Date.parse(b.created_at) : 0;
    return ta - tb;
  });

  return todas.slice(0, limite).map((v) => v.id);
}

export async function POST(request: Request) {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  const corpo = await request.json().catch(() => ({}));

  try {
    // Lote de pendentes
    if (corpo.pendentes) {
      const limite = Math.min(Math.max(Number(corpo.pendentes) || 10, 1), 50);

      const ids = await filaDePendentes(limite);
      const resultado: ResultadoSync[] = [];

      for (const id of ids) {
        try {
          resultado.push(await sincronizarVenda(id));
        } catch (e: unknown) {
          resultado.push({
            ok: false,
            vendaId: id,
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