import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { lerConfig } from "@/lib/conta-azul/config";
import { mensagemDeErro } from "@/lib/conta-azul/http";
import { lockExpiradoEm } from "@/lib/conta-azul/vendas";

// Teto da lista exibida. O contador "Pendentes" é contagem exata, não o
// tamanho desta lista: antes ele era fila.length e travava em 50.
const LIMITE_FILA = 50;

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  const sb = supabaseAdmin();

  try {
    const config = await lerConfig();
    const expirado = lockExpiradoEm();

    const receita = () =>
      sb
        .from("vendas")
        .select("id", { count: "exact", head: true })
        .neq("forma_pagamento", "ORCAMENTO");

    const [total, sincronizadas, falhas, emEnvio, livres, travadas] =
      await Promise.all([
        receita(),
        receita().not("conta_azul_id", "is", null),
        receita().eq("sync_status", "ERRO"),
        receita().eq("sync_status", "ENVIANDO"),
        // Enviável agora: nunca enviada ou com erro anterior.
        receita().is("conta_azul_id", null).or("sync_status.is.null,sync_status.eq.ERRO"),
        // Enviando com lock vencido: o processo morreu no meio.
        receita()
          .is("conta_azul_id", null)
          .eq("sync_status", "ENVIANDO")
          .lt("sync_lock_em", expirado),
      ]);

    for (const r of [total, sincronizadas, falhas, emEnvio, livres, travadas]) {
      if (r.error) throw new Error(`Falha ao contar vendas: ${r.error.message}`);
    }

    const { data: fila, error: erroFila } = await sb
      .from("vendas")
      .select("id, cliente, valor_total, created_at, sync_status, sync_erro")
      .is("conta_azul_id", null)
      .neq("forma_pagamento", "ORCAMENTO")
      .or(
        `sync_status.is.null,sync_status.eq.ERRO,` +
          `and(sync_status.eq.ENVIANDO,sync_lock_em.lt.${expirado})`,
      )
      .order("created_at", { ascending: true })
      .limit(LIMITE_FILA);

    if (erroFila) throw new Error(`Falha ao ler a fila: ${erroFila.message}`);

    const pendentes = (livres.count ?? 0) + (travadas.count ?? 0);

    return NextResponse.json({
      config,
      total: total.count ?? 0,
      sincronizadas: sincronizadas.count ?? 0,
      pendentes,
      falhas: falhas.count ?? 0,
      emEnvio: emEnvio.count ?? 0,
      fila: fila ?? [],
      filaTruncada: pendentes > (fila?.length ?? 0),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao carregar status.") },
      { status: 422 },
    );
  }
}