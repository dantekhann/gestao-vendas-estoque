import { caFetch, mensagemDeErro } from "./http";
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
import { montarRateio, type LinhaRateio } from "./rateio";
import { criarContaAReceber } from "./financeiro";
import type { ProximoNumeroCA, VendaCA } from "./tipos";

// Tempo que um envio pode ficar em andamento antes de ser considerado morto.
// Exportado porque o lote em /api/conta-azul/sync usa o mesmo valor: se os dois
// divergirem, o lote puxa vendas que ainda estão sendo enviadas.
export const LOCK_MINUTOS = 15;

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

// Data ISO a partir da qual o lock deixa de valer.
export function lockExpiradoEm(agora = Date.now()): string {
  return new Date(agora - LOCK_MINUTOS * 60_000).toISOString();
}

type Marca = {
  sync_status: string;
  sync_erro: null;
  sync_lock_em: string;
};

// Toma o lock da venda. Só um processo consegue; o resto é recusado.
// São três tentativas porque cada estado de origem tem uma condição própria.
async function travarVenda(
  sb: SupabaseClient,
  vendaId: string,
): Promise<boolean> {
  const agora = new Date();
  const marca: Marca = {
    sync_status: "ENVIANDO",
    sync_erro: null,
    sync_lock_em: agora.toISOString(),
  };

  const expirado = lockExpiradoEm(agora.getTime());

  // 1) Venda nunca enviada ou com erro anterior.
  const { data: livre, error: e1 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .is("conta_azul_id", null)
    .or("sync_status.is.null,sync_status.eq.ERRO")
    .select("id");

  if (e1) throw new Error(`Falha ao travar a venda: ${e1.message}`);
  if (livre?.length) return true;

  // 2) Lock antigo, de um processo que morreu no meio do envio.
  const { data: vencido, error: e2 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .is("conta_azul_id", null)
    .eq("sync_status", "ENVIANDO")
    .lt("sync_lock_em", expirado)
    .select("id");

  if (e2) throw new Error(`Falha ao travar a venda: ${e2.message}`);
  if (vencido?.length) return true;

  // 3) Enviando sem data de lock: estado herdado de versão anterior.
  const { data: semData, error: e3 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .is("conta_azul_id", null)
    .eq("sync_status", "ENVIANDO")
    .is("sync_lock_em", null)
    .select("id");

  if (e3) throw new Error(`Falha ao travar a venda: ${e3.message}`);
  return Boolean(semData?.length);
}

async function liberarComErro(
  sb: SupabaseClient,
  vendaId: string,
  erro: string,
) {
  await sb
    .from("vendas")
    .update({
      sync_status: "ERRO",
      sync_erro: erro.slice(0, 900),
      sync_lock_em: null,
    })
    .eq("id", vendaId);
}

export type ResultadoSync = {
  ok: boolean;
  vendaId: string;
  contaAzulId?: string;
  numero?: number;
  rateio?: LinhaRateio[];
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

  // 2. Lock: garante que só um processo envia esta venda.
  if (!(await travarVenda(sb, vendaId))) {
    return {
      ok: true,
      vendaId,
      ignorada:
        "Envio em andamento por outra execução. Aguarde ou verifique a aba Pendências.",
    };
  }

  try {
    // 3. Itens
    const { data: itens, error: errItens } = await sb
      .from("itens_venda")
      .select("produto_id, quantidade, preco_unitario, subtotal")
      .eq("venda_id", vendaId);

    if (errItens) throw new Error(`Falha ao ler itens: ${errItens.message}`);
    if (!itens?.length) throw new Error("Venda sem itens.");

    // 4. Produtos: vínculo com o catálogo E categoria/centro do rateio
    const ids = [...new Set(itens.map((i) => i.produto_id))];

    const { data: produtosDb, error: errProd } = await sb
      .from("produtos")
      .select(
        "id, nome, conta_azul_id, conta_azul_categoria_id, conta_azul_centro_custo_id",
      )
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

    // 5. Configuração
    const config = await lerConfig();
    if (!config.id_conta_financeira) {
      throw new Error(
        "Defina a conta financeira padrão em conta_azul_config antes de enviar.",
      );
    }

    // 6. Rateio por item (só existe quando o título é criado pela API)
    const centroPadrao = config.id_centro_custo_padrao ?? config.id_centro_custo;

    let rateio: LinhaRateio[] = [];

    if (config.usar_api_financeira) {
      const base = itens.map((i) => {
        const p = (produtosDb ?? []).find((x) => x.id === i.produto_id);
        return {
          nome: String(p?.nome ?? i.produto_id),
          subtotal: Number(i.subtotal) || 0,
          id_categoria: p?.conta_azul_categoria_id ?? null,
          id_centro_custo: p?.conta_azul_centro_custo_id ?? null,
        };
      });

      const resultado = montarRateio(base, Number(venda.valor_total), {
        id_categoria: config.id_categoria,
        id_centro_custo: centroPadrao,
      });

      if (resultado.semCategoria.length > 0) {
        throw new Error(
          `Produtos sem categoria de rateio: ${resultado.semCategoria.join(", ")}. ` +
            `Defina a categoria em cada produto (aba Rateio de produtos) ou uma categoria padrão.`,
        );
      }

      rateio = resultado.linhas;
    }

    // 7. Cliente e número
    const idCliente = await garantirClienteId(token, String(venda.cliente));
    const numero = await proximoNumero(token, sb);

    // 8. Payload
    const payload = montarPayloadVenda({
      venda,
      itens,
      produtos,
      idClienteContaAzul: idCliente,
      numero,
      config: {
        id_categoria: config.id_categoria,
        id_conta_financeira: config.id_conta_financeira,
        id_centro_custo: centroPadrao,
      },
    });

    // 9. Envio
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
      throw new Error(`Conta Azul recusou (${r.status}): ${r.erro}`);
    }

    const idVendaCa = r.dados?.id ?? r.dados?.id_venda ?? null;
    let aviso: string | undefined;

    // 10. Título financeiro com rateio
    if (config.usar_api_financeira && rateio.length > 0) {
      const fin = await criarContaAReceber({
        token,
        vendaId,
        descricao: `Venda ${numero} — ${venda.cliente}`,
        data: dataISO(venda.created_at ?? new Date()),
        valor: arred(Number(venda.valor_total)),
        observacao: venda.observacao,
        formaPagamento: String(venda.forma_pagamento),
        idCliente,
        idContaFinanceira: config.id_conta_financeira,
        rateio,
        parcelas: Number(venda.parcelas ?? 1),
      });

      await sb.from("conta_azul_envios").insert({
        venda_id: vendaId,
        operacao: "FINANCEIRO",
        status: fin.ok ? "OK" : "ERRO",
        http_status: fin.status,
        request: { rateio, parcelas: Number(venda.parcelas ?? 1) },
        response: fin.dados,
        erro: fin.ok ? null : fin.erro,
      });

      if (!fin.ok) {
        aviso = `Venda criada, mas o título com rateio falhou (${fin.status}): ${fin.erro}`;
      }
    }

    // 11. Estado final
    await sb
      .from("vendas")
      .update({
        conta_azul_id: idVendaCa,
        conta_azul_numero: numero,
        sync_status: "SINCRONIZADO",
        sync_erro: null,
        sync_lock_em: null,
        sincronizado_em: new Date().toISOString(),
      })
      .eq("id", vendaId);

    return {
      ok: true,
      vendaId,
      contaAzulId: idVendaCa ?? undefined,
      numero,
      rateio,
      aviso,
    };
  } catch (e: unknown) {
    // Libera o lock sempre, senão a venda fica presa em ENVIANDO.
    await liberarComErro(sb, vendaId, mensagemDeErro(e));
    throw e;
  }
}