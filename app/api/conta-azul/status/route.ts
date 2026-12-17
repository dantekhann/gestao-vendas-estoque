import { NextResponse } from "next/server";
import { usuarioAtual, supabaseAdmin, NAO_AUTENTICADO } from "@/lib/conta-azul/infra";
import { lerConfig } from "@/lib/conta-azul/config";
import { mensagemDeErro } from "@/lib/conta-azul/http";

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  const sb = supabaseAdmin();

  try {
    const config = await lerConfig();

    const { count: total } = await sb
      .from("vendas")
      .select("id", { count: "exact", head: true })
      .neq("forma_pagamento", "ORCAMENTO");

    // Só conta o que é receita e já tem vínculo no ERP.
    const { count: sincronizadas } = await sb
      .from("vendas")
      .select("id", { count: "exact", head: true })
      .neq("forma_pagamento", "ORCAMENTO")
      .not("conta_azul_id", "is", null);

    const { count: falhas } = await sb
      .from("vendas")
      .select("id", { count: "exact", head: true })
      .neq("forma_pagamento", "ORCAMENTO")
      .eq("sync_status", "ERRO");

    const { count: emEnvio } = await sb
      .from("vendas")
      .select("id", { count: "exact", head: true })
      .neq("forma_pagamento", "ORCAMENTO")
      .eq("sync_status", "ENVIANDO");

    const { data: fila } = await sb
      .from("vendas")
      .select("id, cliente, valor_total, created_at, sync_status, sync_erro")
      .is("conta_azul_id", null)
      .neq("forma_pagamento", "ORCAMENTO")
      .or("sync_status.is.null,sync_status.eq.ERRO,sync_status.eq.ENVIANDO")
      .order("created_at", { ascending: true })
      .limit(50);

    return NextResponse.json({
      config,
      total: total ?? 0,
      sincronizadas: sincronizadas ?? 0,
      pendentes: fila?.length ?? 0,
      falhas: falhas ?? 0,
      emEnvio: emEnvio ?? 0,
      fila: fila ?? [],
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao carregar status.") },
      { status: 422 },
    );
  }
}