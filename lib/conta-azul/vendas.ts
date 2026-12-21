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

    if (typeof bruto === "number" && Number.isFinite(bruto) && bruto > 0) {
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

  const ultimo = Number(data?.conta_azul_numero ?? 0) || 0;

  // 0 = sem lastro. O chamador omite o campo e o ERP numera.
  // Antes devolvia 1, o que colidia com qualquer venda existente no ERP.
  return ultimo > 0 ? ultimo + 1 : 0;
}

// Data ISO a partir da qual o lock deixa de valer.
export function lockExpiradoEm(agora = Date.now()): string {
  return new Date(agora - LOCK_MINUTOS * 60_000).toISOString();
}

type Marca = {
  sync_status: string;
  sync_erro: string | null;
  sync_lock_em: string;
};

// Toma o lock da venda. Só um processo consegue; o resto é recusado.
// Cada estado de origem tem uma condição própria, e não dá para juntar:
// o UPDATE condicional é o que garante exclusão mútua no Postgres.
async function travarVenda(
  sb: SupabaseClient,
  vendaId: string,
  jaNoErp: boolean,
): Promise<boolean> {
  const agora = new Date();
  const marca: Marca = {
    sync_status: "ENVIANDO",
    sync_erro: null,
    sync_lock_em: agora.toISOString(),
  };
  const expirado = lockExpiradoEm(agora.getTime());

  if (!jaNoErp) {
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

  // 4) Venda já existe no Conta Azul e falta o título com rateio.
  //    Aceita ERRO (falha anterior) e SINCRONIZADO (estado herdado da versão
  //    que marcava como sincronizada mesmo com o título falhando). Recriar o
  //    título é seguro: a venda não é reenviada.
  const { data: retomada, error: e4 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .not("conta_azul_id", "is", null)
    .in("sync_status", ["ERRO", "SINCRONIZADO"])
    .select("id");

  if (e4) throw new Error(`Falha ao travar a venda: ${e4.message}`);
  if (retomada?.length) return true;

  // 5) Retomada com lock vencido: processo anterior morreu no meio do título.
  const { data: retomadaVencida, error: e5 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .not("conta_azul_id", "is", null)
    .eq("sync_status", "ENVIANDO")
    .lt("sync_lock_em", expirado)
    .select("id");

  if (e5) throw new Error(`Falha ao travar a venda: ${e5.message}`);
  return Boolean(retomadaVencida?.length);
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

// Confere no log de envios se o título desta venda já foi criado.
// Evita duplicar o título quando o reenvio acontece depois de uma resposta
// perdida (timeout ou 5xx).
async function tituloJaCriado(
  sb: SupabaseClient,
  vendaId: string,
): Promise<boolean> {
  const { data, error } = await sb
    .from("conta_azul_envios")
    .select("id")
    .eq("venda_id", vendaId)
    .eq("operacao", "FINANCEIRO")
    .eq("status", "OK")
    .limit(1);

  if (error) {
    throw new Error(`Falha ao conferir envios anteriores: ${error.message}`);
  }
  return Boolean(data?.length);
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

  const config = await lerConfig();
  const jaNoErp = Boolean(venda.conta_azul_id);

  // 2. Já está no ERP: o único trabalho possível é o título com rateio.
  if (jaNoErp) {
    if (!config.usar_api_financeira) {
      return {
        ok: true,
        vendaId,
        contaAzulId: venda.conta_azul_id as string,
        ignorada: "Já sincronizada.",
      };
    }
    if (await tituloJaCriado(sb, vendaId)) {
      return {
        ok: true,
        vendaId,
        contaAzulId: venda.conta_azul_id as string,
        ignorada: "Já sincronizada, com título.",
      };
    }
  }

  // 3. Lock: garante que só um processo mexe nesta venda.
  if (!(await travarVenda(sb, vendaId, jaNoErp))) {
    return {
      ok: true,
      vendaId,
      ignorada:
        "Envio em andamento por outra execução. Aguarde ou verifique a aba Pendências.",
    };
  }

  try {
    // 4. Itens
    const { data: itens, error: errItens } = await sb
      .from("itens_venda")
      .select("produto_id, quantidade, preco_unitario, subtotal")
      .eq("venda_id", vendaId);

    if (errItens) throw new Error(`Falha ao ler itens: ${errItens.message}`);
    if (!itens?.length) throw new Error("Venda sem itens.");

    // 5. Produtos: vínculo com o catálogo E categoria/centro do rateio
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

    // 6. Configuração obrigatória
    if (!config.id_conta_financeira) {
      throw new Error(
        "Defina a conta financeira padrão em conta_azul_config antes de enviar.",
      );
    }

    // 7. Rateio por item (só existe quando o título é criado pela API)
    const centroPadrao =
      config.id_centro_custo_padrao ?? config.id_centro_custo ?? null;

    let rateio: LinhaRateio[] = [];

    if (config.usar_api_financeira) {
      const porId = new Map((produtosDb ?? []).map((p) => [p.id, p]));

      const base = itens.map((i) => {
        const p = porId.get(i.produto_id);
        return {
          nome: String(p?.nome ?? i.produto_id),
          subtotal: Number(i.subtotal) || 0,
          id_categoria: p?.conta_azul_categoria_id ?? null,
          id_centro_custo: p?.conta_azul_centro_custo_id ?? null,
        };
      });

      // Produto sem categoria própria não impede o envio: cai na padrão.
      // Mas precisa ficar visível, senão o rateio sai errado em silêncio.
      const usandoPadrao = base.filter((b) => !b.id_categoria);
      if (usandoPadrao.length > 0) {
        console.warn(
          `[conta-azul] venda ${vendaId}: ${usandoPadrao.length} item(ns) sem ` +
            `categoria própria, usando a padrão ${config.id_categoria ?? "(nenhuma)"}: ` +
            usandoPadrao.map((b) => b.nome).join(", "),
        );
      }

      const resultado = montarRateio(
        base,
        Number(venda.valor_total),
        {
          id_categoria: config.id_categoria,
          id_centro_custo: centroPadrao,
          id_categoria_desconto: config.id_categoria_desconto,
          id_categoria_frete: config.id_categoria_frete,
        },
        {
          desconto: Number(venda.desconto ?? 0) || 0,
          frete: Number(venda.frete ?? 0) || 0,
        },
      );

      // Só é falha real quando não existe categoria no produto NEM na config,
      // ou quando o total é zero/negativo.
      if (resultado.linhas.length === 0) {
        throw new Error(
          `Rateio não gerado para a venda ${vendaId} ` +
            `(total ${arred(Number(venda.valor_total))}). ` +
            `Produtos sem categoria: ${resultado.semCategoria.join(", ") || "nenhum"}. ` +
            `Defina a categoria em cada produto (aba Rateio de produtos) ou uma ` +
            `categoria padrão em conta_azul_config.`,
        );
      }

      rateio = resultado.linhas;
    }

    const idCliente = await garantirClienteId(token, String(venda.cliente));

    let idVendaCa = (venda.conta_azul_id as string | null) ?? null;
    let numero = Number(venda.conta_azul_numero ?? 0) || 0;

    // 8. Cria a venda no ERP, se ainda não existir.
    if (!jaNoErp) {
      numero = await proximoNumero(token, sb);

      const payload = montarPayloadVenda({
        venda,
        itens,
        produtos,
        idClienteContaAzul: idCliente,
        numero,
        // A venda só gera título próprio quando a API financeira NÃO está
        // ativa. Com ela ativa, o título nasce em criarContaAReceber(rateio).
        gerarTituloPelaVenda: !config.usar_api_financeira,
        config: {
          id_categoria: config.id_categoria,
          id_conta_financeira: config.id_conta_financeira,
          id_centro_custo: centroPadrao,
        },
      });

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

      idVendaCa = r.dados?.id ?? r.dados?.id_venda ?? null;
      if (!idVendaCa) {
        // Sem id não há como rastrear. Marcar como sincronizada esconderia a
        // venda de todas as contagens; reenviar duplicaria no ERP. Aborta.
        throw new Error(
          "Conta Azul aceitou a venda mas não devolveu o id. " +
            "Confira no ERP antes de reenviar — um novo POST pode duplicar.",
        );
      }

      // Quando o ERP numera (numero omitido = 0), aproveita o número devolvido
      // para o vínculo local não ficar sem lastro na próxima venda.
      const numeroDevolvido =
        Number((r.dados as { numero?: number } | undefined)?.numero ?? 0) || 0;
      if (numeroDevolvido > 0) numero = numeroDevolvido;

      // Grava o vínculo AGORA. Se o título falhar depois, o próximo envio
      // reconhece que a venda já existe e não cria outra.
      await sb
        .from("vendas")
        .update({
          conta_azul_id: idVendaCa,
          conta_azul_numero: numero || null,
          sync_status: "ENVIANDO",
          sync_lock_em: new Date().toISOString(),
        })
        .eq("id", vendaId);
    }

    // 9. Título financeiro com rateio
    let aviso: string | undefined;

    if (config.usar_api_financeira && rateio.length > 0) {
      const fin = await criarContaAReceber({
        token,
        vendaId,
        descricao: `Venda ${numero || "s/n"} — ${venda.cliente}`,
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
        // A venda já está no ERP e o vínculo já foi gravado. Lança para que o
        // estado fique ERRO — o próximo clique recria só o título.
        throw new Error(
          `Venda nº ${numero} criada no Conta Azul, mas o título com rateio ` +
            `falhou (${fin.status}): ${fin.erro}. ` +
            `A venda não foi marcada como sincronizada: corrija categoria/centro ` +
            `e clique em Enviar de novo — o título é recriado sem duplicar a venda.`,
        );
      }
    } else if (config.usar_api_financeira) {
      aviso =
        "Nenhuma linha de rateio foi gerada; o título não foi criado pela API.";
    }

    // 10. Estado final
    await sb
      .from("vendas")
      .update({
        conta_azul_id: idVendaCa,
        conta_azul_numero: numero || null,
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
      rateio,
      numero,
      aviso,
    };
  } catch (e: unknown) {
    // Libera o lock sempre, senão a venda fica presa em ENVIANDO.
    await liberarComErro(sb, vendaId, mensagemDeErro(e));
    throw e;
  }
}