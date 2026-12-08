import { caFetch } from "./http";
import { obterAccessToken } from "./token";
import { supabaseAdmin } from "./infra";
import type { SupabaseClient } from "@supabase/supabase-js";
import { lerConfig } from "./config";
import { garantirClienteId } from "./clientes";
import {
  montarPayloadVenda,
  dataISO,
  arred,
  type ProdutoMapa,
} from "./mapeamento";
import { criarContaAReceber } from "./financeiro";
import type { ProximoNumeroCA, VendaCA } from "./tipos";

async function proximoNumero(
  token: string,
  sb: SupabaseClient,
): Promise<number> {
  const r = await caFetch<ProximoNumeroCA>(token, "/v1/venda/proximo-numero");

  if (r.ok) {
    const bruto =
      r.dados?.numero ??
      r.dados?.proximo_numero ??
      r.dados?.proximoNumero ??
      null;

    if (typeof bruto === "number" && Number.isFinite(bruto)) {
      return Math.trunc(bruto);
    }
  }

  // Reserva: continua a sequência das vendas já enviadas.
  const { data } = await sb
    .from("vendas")
    .select("conta_azul_numero")
    .not("conta_azul_numero", "is", null)
    .order("conta_azul_numero", { ascending: false })
    .limit(1)
    .maybeSingle();

  return Number(data?.conta_azul_numero ?? 0) + 1;
}

export type ResultadoSync = {
  ok: boolean;
  vendaId: string;
  contaAzulId?: string;
  numero?: number;
  ignorada?: string;
  aviso?: string;
  erro?: string;
};

export async function sincronizarVenda(
  vendaId: string,
): Promise<ResultadoSync> {
  const sb = supabaseAdmin();
  const token = await obterAccessToken();

  // 1. Venda
  const { data: venda, error: errVenda } = await sb
    .from("vendas")
    .select("*")
    .eq("id", vendaId)
    .single();

  if (errVenda || !venda) throw new Error(`Venda ${vendaId} não encontrada.`);

  if (venda.forma_pagamento === "ORCAMENTO") {
    return { ok: true, vendaId, ignorada: "Orçamento não é receita." };
  }

  if (venda.conta_azul_id) {
    return {
      ok: true,
      vendaId,
      contaAzulId: venda.conta_azul_id,
      ignorada: "Já sincronizada.",
    };
  }

  // 2. Itens
  const { data: itens, error: errItens } = await sb
    .from("itens_venda")
    .select("produto_id, quantidade, preco_unitario, subtotal")
    .eq("venda_id", vendaId);

  if (errItens) throw new Error(`Falha ao ler itens: ${errItens.message}`);
  if (!itens?.length) throw new Error("Venda sem itens.");

  // 3. Produtos e vínculo obrigatório
  const ids = [...new Set(itens.map((i) => i.produto_id))];

  const { data: produtosDb, error: errProd } = await sb
    .from("produtos")
    .select("id, nome, conta_azul_id")
    .in("id", ids);

  if (errProd) throw new Error(`Falha ao ler produtos: ${errProd.message}`);

  const semMapa = (produtosDb ?? []).filter((p) => !p.conta_azul_id);
  if (semMapa.length > 0) {
    throw new Error(
      `Produtos sem vínculo com o Conta Azul: ${semMapa
        .map((p) => p.nome)
        .join(", ")}. Vincule no painel antes de enviar.`,
    );
  }

  const produtos: ProdutoMapa = {};
  for (const p of produtosDb ?? []) {
    produtos[p.id] = { conta_azul_id: p.conta_azul_id, nome: String(p.nome) };
  }

  // 4. Configuração
  const config = await lerConfig();
  if (!config.id_conta_financeira) {
    throw new Error(
      "Defina a conta financeira padrão em conta_azul_config antes de enviar.",
    );
  }

  // 5. Cliente e número
  const idCliente = await garantirClienteId(token, String(venda.cliente));
  const numero = await proximoNumero(token, sb);

  // 6. Payload
  const payload = montarPayloadVenda({
    venda,
    itens,
    produtos,
    idClienteContaAzul: idCliente,
    numero,
    config: {
      id_categoria: config.id_categoria,
      id_conta_financeira: config.id_conta_financeira,
      id_centro_custo: config.id_centro_custo,
    },
  });

  // 7. Envio
  const r = await caFetch<VendaCA>(token, "/v1/venda", {
    method: "POST",
    body: JSON.stringify(payload),
  });

  await sb.from("conta_azul_envios").insert({
    venda_id: vendaId,
    operacao: "VENDA",
    status: r.ok ? "OK" : "ERRO",
    http_status: r.status,
    request: payload,
    response: r.dados,
    erro: r.ok ? null : r.erro,
  });

  if (!r.ok) {
    await sb
      .from("vendas")
      .update({ sync_status: "ERRO", sync_erro: `${r.status}: ${r.erro}` })
      .eq("id", vendaId);

    throw new Error(`Conta Azul recusou (${r.status}): ${r.erro}`);
  }

  const idVendaCa = r.dados?.id ?? r.dados?.id_venda ?? null;
  let aviso: string | undefined;

  // 8. Plano B opcional
  if (config.usar_api_financeira && config.id_categoria) {
    const fin = await criarContaAReceber({
      token,
      vendaId,
      descricao: `Venda ${numero} — ${venda.cliente}`,
      data: dataISO(venda.created_at ?? new Date()),
      valor: arred(Number(venda.valor_total)),
      observacao: venda.observacao,
      formaPagamento: String(venda.forma_pagamento),
      idCliente,
      idCategoria: config.id_categoria,
      idContaFinanceira: config.id_conta_financeira,
    });

    await sb.from("conta_azul_envios").insert({
      venda_id: vendaId,
      operacao: "FINANCEIRO",
      status: fin.ok ? "OK" : "ERRO",
      http_status: fin.status,
      response: fin.dados,
      erro: fin.ok ? null : fin.erro,
    });

    if (!fin.ok) {
      aviso = `Venda criada, mas o título financeiro falhou (${fin.status}): ${fin.erro}`;
    }
  }

  // 9. Estado final
  await sb
    .from("vendas")
    .update({
      conta_azul_id: idVendaCa,
      conta_azul_numero: numero,
      sync_status: "SINCRONIZADO",
      sync_erro: null,
      sincronizado_em: new Date().toISOString(),
    })
    .eq("id", vendaId);

  return {
    ok: true,
    vendaId,
    contaAzulId: idVendaCa ?? undefined,
    numero,
    aviso,
  };
}