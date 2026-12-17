import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { lerConfig } from "@/lib/conta-azul/config";
import { mensagemDeErro } from "@/lib/conta-azul/http";
import { lockExpiradoEm } from "@/lib/conta-azul/vendas";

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
        receita()
          .is("conta_azul_id", null)
          .or("sync_status.is.null,sync_status.eq.ERRO"),
        receita()
          .is("conta_azul_id", null)
          .eq("sync_status", "ENVIANDO")
          .lt("sync_lock_em", expirado),
      ]);

    for (const r of [total, sincronizadas, falhas, emEnvio, livres, travadas]) {
      if (r.error) throw new Error(`Falha ao contar vendas: ${r.error.message}`);
    }

    // Fila 1: vendas que ainda não existem no ERP.
    const { data: novas, error: erroNovas } = await sb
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

    if (erroNovas) throw new Error(`Falha ao ler a fila: ${erroNovas.message}`);

    // Fila 2: venda já criada no ERP, mas o título com rateio falhou.
    // Sem isso a linha aparece em "Com erro" e não na lista — sem botão Enviar.
    const { data: titulos, error: erroTitulos } = await sb
      .from("vendas")
      .select("id, cliente, valor_total, created_at, sync_status, sync_erro")
      .not("conta_azul_id", "is", null)
      .neq("forma_pagamento", "ORCAMENTO")
      .eq("sync_status", "ERRO")
      .order("created_at", { ascending: true })
      .limit(LIMITE_FILA);

    if (erroTitulos) {
      throw new Error(`Falha ao ler títulos pendentes: ${erroTitulos.message}`);
    }

    const fila = [...(novas ?? []), ...(titulos ?? [])].slice(0, LIMITE_FILA);
    const pendentes = (livres.count ?? 0) + (travadas.count ?? 0);

    return NextResponse.json({
      config,
      total: total.count ?? 0,
      sincronizadas: sincronizadas.count ?? 0,
      pendentes,
      falhas: falhas.count ?? 0,
      emEnvio: emEnvio.count ?? 0,
      fila,
      filaTruncada: pendentes + (titulos?.length ?? 0) > fila.length,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao carregar status.") },
      { status: 422 },
    );
  }
}