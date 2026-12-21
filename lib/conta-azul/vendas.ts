import { caFetch, caListar, mensagemDeErro } from "./http";
import { obterAccessToken } from "./token";
import { supabaseAdmin } from "./infra";
import type { SupabaseClient } from "@supabase/supabase-js";
import { lerConfig } from "./config";
import { garantirClienteId } from "./clientes";
import {
  montarPayloadVenda,
  dataISO,
  arred,
  resolverRateio,
  type OpcaoCA,
  type ProdutoMapa,
} from "./mapeamento";
import { montarRateio, type LinhaRateio } from "./rateio";
import { criarContaAReceber } from "./financeiro";
import type { ProximoNumeroCA, VendaCA } from "./tipos";

// Tempo que um envio pode ficar em andamento antes de ser considerado morto.
// Exportado porque o lote em /api/conta-azul/sync usa o mesmo valor.
export const LOCK_MINUTOS = 15;

/* ------------------------------------------------------------------ */
/* Opções do ERP                                                      */
/* ------------------------------------------------------------------ */
const CAMINHO_CATEGORIAS = "/v1/financeiro/categorias";
const CAMINHO_CENTROS = "/v1/financeiro/centros-de-custo";

type OpcoesERP = { categorias: OpcaoCA[]; centros: OpcaoCA[] };

const TTL_OPCOES_MS = 5 * 60_000;
let cacheOpcoes: (OpcoesERP & { em: number }) | null = null;

/**
 * Mesmos parâmetros usados em app/api/conta-azul/produtos-rateio/route.ts:
 * o caListar recebe as queries dentro de `params`.
 */
async function carregarOpcoes(token: string): Promise<OpcoesERP> {
  if (cacheOpcoes && Date.now() - cacheOpcoes.em < TTL_OPCOES_MS) {
    return { categorias: cacheOpcoes.categorias, centros: cacheOpcoes.centros };
  }

  const [cat, ctr] = await Promise.all([
    caListar<OpcaoCA>(token, CAMINHO_CATEGORIAS, {
      params: { tipo: "RECEITA" },
    }),
    caListar<OpcaoCA>(token, CAMINHO_CENTROS, {
      params: { status: "ATIVO" },
    }),
  ]);

  if (!cat.ok) {
    throw new Error(
      `Não foi possível listar as categorias do Conta Azul: ${cat.erro}. ` +
        `Se for 401, reautorize a integração no painel.`,
    );
  }

  if (!ctr.ok) {
    console.warn(
      `[conta-azul] centros de custo não listados: ${ctr.erro}. ` +
        `A resolução de centro por nome fica indisponível nesta execução.`,
    );
  }

  const opcoes: OpcoesERP = {
    categorias: cat.itens,
    centros: ctr.ok ? ctr.itens : [],
  };
  cacheOpcoes = { ...opcoes, em: Date.now() };
  return opcoes;
}

/**
 * Próximo número de venda.
 *
 * O campo `numero` é OBRIGATÓRIO no Conta Azul — não dá para omitir e
 * esperar que o ERP numere (responde 400 "O campo 'numero' é obrigatório").
 *
 * 1) Tenta o endpoint próprio do ERP.
 * 2) Se falhar ou devolver algo que não vira número, usa o último número
 *    local + 1. Esse palpite pode colidir com um lançamento feito direto no
 *    Conta Azul — e é aí que entra o retry do passo 8, que reenvia com o
 *    número que o próprio erro informa.
 */
async function proximoNumero(
  token: string,
  sb: SupabaseClient,
): Promise<number> {
  const r = await caFetch<ProximoNumeroCA>(token, "/v1/venda/proximo-numero");

  if (r.ok) {
    const d = (r.dados ?? {}) as Record<string, unknown>;
    const bruto =
      d.numero ?? d.proximo_numero ?? d.proximoNumero ?? d.proximo ?? null;
    // A API pode devolver string ("6462") ou algo como "nº 6462".
    const n =
      typeof bruto === "string"
        ? Number(bruto.replace(/\D/g, ""))
        : Number(bruto);
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
    console.warn(
      `[conta-azul] proximo-numero respondeu sem número utilizável: ` +
        `${JSON.stringify(r.dados)}`,
    );
  } else {
    console.warn(
      `[conta-azul] proximo-numero falhou (${r.status}): ${r.erro}`,
    );
  }

  const { data } = await sb
    .from("vendas")
    .select("conta_azul_numero")
    .not("conta_azul_numero", "is", null)
    .order("conta_azul_numero", { ascending: false })
    .limit(1)
    .maybeSingle();

  const ultimo = Number(data?.conta_azul_numero ?? 0) || 0;
  // 1 é um palpite. Se o ERP recusar, o retry do passo 8 corrige.
  return ultimo > 0 ? ultimo + 1 : 1;
}

// "O número da venda informado já foi utilizado em outra venda.
//  O nº 6462 é o próximo disponível"  →  6462
const PROXIMO_NO_ERRO =
  /n[ºo°]\s*(\d{3,})\s*[ée]\s*o\s*pr[óo]ximo\s+dispon[íi]vel/i;

function numeroSugeridoNoErro(erro: string | null | undefined): number | null {
  const m = String(erro ?? "").match(PROXIMO_NO_ERRO);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ------------------------------------------------------------------ */
/* Condição de pagamento                                              */
/* ------------------------------------------------------------------ */
type ParcelaCA = {
  data_vencimento?: string;
  valor?: number;
  descricao?: string;
  numero?: number;
};

type CondicaoPagamentoCA = {
  opcao_condicao_pagamento?: string;
  parcelas?: ParcelaCA[];
  tipo_pagamento?: string;
  id_conta_financeira?: string;
  [k: string]: unknown;
};

/**
 * O Conta Azul exige `condicao_pagamento.opcao_condicao_pagamento`, e ele só
 * aceita três formatos (doc oficial do POST /v1/venda):
 *   1) "À vista"
 *   2) dias de vencimento: "30", "30,60", "15,30,45"
 *   3) quantidade de parcelas: "1x", "3x", "12x"
 *
 * O ramo do montarPayloadVenda usado quando o título é criado pela API
 * (gerarTituloPelaVenda = false) monta a condição sem esse campo, e o ERP
 * responde 400 "O campo 'opcao_condicao_pagamento' da condição de pagamento
 * é obrigatório." Esta função completa o payload antes do envio.
 */
function completarCondicaoPagamento(
  payload: Record<string, unknown>,
  total: number,
  dataVenda: string,
): string[] {
  const avisos: string[] = [];
  let cp = payload.condicao_pagamento as CondicaoPagamentoCA | undefined;

  if (!cp || typeof cp !== "object") {
    cp = {};
    payload.condicao_pagamento = cp;
    avisos.push(
      "condicao_pagamento ausente no payload: montada mínima (À vista).",
    );
  }

  if (!Array.isArray(cp.parcelas) || cp.parcelas.length === 0) {
    cp.parcelas = [
      { data_vencimento: dataVenda, valor: total, descricao: "Parcela 1" },
    ];
    avisos.push("condicao_pagamento sem parcelas: gerada uma parcela única.");
  }

  const opcao = cp.opcao_condicao_pagamento;
  if (typeof opcao !== "string" || opcao.trim() === "") {
    const n = cp.parcelas.length;
    cp.opcao_condicao_pagamento = n <= 1 ? "À vista" : `${n}x`;
    avisos.push(
      `opcao_condicao_pagamento ausente: definida como ` +
        `"${cp.opcao_condicao_pagamento}".`,
    );
  }

  return avisos;
}

export function lockExpiradoEm(agora = Date.now()): string {
  return new Date(agora - LOCK_MINUTOS * 60_000).toISOString();
}

type Marca = {
  sync_status: string;
  sync_erro: string | null;
  sync_lock_em: string;
};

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
    const { data: livre, error: e1 } = await sb
      .from("vendas")
      .update(marca)
      .eq("id", vendaId)
      .is("conta_azul_id", null)
      .or("sync_status.is.null,sync_status.eq.ERRO")
      .select("id");
    if (e1) throw new Error(`Falha ao travar a venda: ${e1.message}`);
    if (livre?.length) return true;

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

  // Já no ERP: só falta o título. Recriar é seguro, a venda não é reenviada.
  const { data: retomada, error: e4 } = await sb
    .from("vendas")
    .update(marca)
    .eq("id", vendaId)
    .not("conta_azul_id", "is", null)
    .in("sync_status", ["ERRO", "SINCRONIZADO"])
    .select("id");
  if (e4) throw new Error(`Falha ao travar a venda: ${e4.message}`);
  if (retomada?.length) return true;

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
  /** Acumulado: nunca sobrescrito, senão um aviso esconde o outro. */
  avisos?: string[];
  erro?: string;
};

type ProdutoRateio = {
  id: string;
  nome: string;
  sku: string | null;
  conta_azul_id: string;
  conta_azul_categoria_id: string | null;
  conta_azul_centro_custo_id: string | null;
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

  // 3. Lock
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

    // 5. Produtos
    const ids = [...new Set(itens.map((i) => i.produto_id))];

    const { data: produtosDb, error: errProd } = await sb
      .from("produtos")
      .select(
        "id, nome, sku, conta_azul_id, conta_azul_categoria_id, conta_azul_centro_custo_id",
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

    const porId = new Map<string, ProdutoRateio>();
    const produtos: ProdutoMapa = {};
    for (const p of produtosDb ?? []) {
      if (!p.conta_azul_id) continue;
      const linha: ProdutoRateio = {
        id: String(p.id),
        nome: String(p.nome),
        sku: p.sku ?? null,
        conta_azul_id: String(p.conta_azul_id),
        conta_azul_categoria_id: p.conta_azul_categoria_id ?? null,
        conta_azul_centro_custo_id: p.conta_azul_centro_custo_id ?? null,
      };
      porId.set(linha.id, linha);
      produtos[linha.id] = {
        conta_azul_id: linha.conta_azul_id,
        nome: linha.nome,
        sku: linha.sku,
      };
    }

    // 6. Configuração obrigatória
    const idContaFinanceira = config.id_conta_financeira;
    if (!idContaFinanceira) {
      throw new Error(
        "Defina a conta financeira padrão em conta_azul_config antes de enviar.",
      );
    }

    // 7. Rateio por item
    const centroPadrao =
      config.id_centro_custo_padrao ?? config.id_centro_custo ?? null;

    let rateio: LinhaRateio[] = [];
    const avisos: string[] = [];

    if (config.usar_api_financeira) {
      const opcoes = await carregarOpcoes(token);

      const usandoPadrao: string[] = [];
      const porRegra: string[] = [];
      const semCentro: string[] = [];

      const base = itens.map((i) => {
        const p = porId.get(String(i.produto_id));
        const r = resolverRateio({
          sku: p?.sku ?? null,
          doBanco: {
            id_categoria: p?.conta_azul_categoria_id ?? null,
            id_centro_custo: p?.conta_azul_centro_custo_id ?? null,
          },
          categorias: opcoes.categorias,
          centros: opcoes.centros,
          padrao: {
            id_categoria: config.id_categoria,
            id_centro_custo_padrao: centroPadrao,
          },
        });
        const nome = p?.nome ?? String(i.produto_id);
        if (r.origem === "padrao") usandoPadrao.push(nome);
        if (r.origem === "regra") porRegra.push(nome);
        if (!r.id_centro_custo) semCentro.push(nome);
        return {
          nome,
          subtotal: Number(i.subtotal) || 0,
          id_categoria: r.id_categoria,
          id_centro_custo: r.id_centro_custo,
        };
      });

      if (usandoPadrao.length > 0) {
        avisos.push(
          `${usandoPadrao.length} item(ns) sem categoria própria, usando a ` +
            `padrão ${config.id_categoria ?? "(nenhuma)"}: ` +
            usandoPadrao.join(", "),
        );
      }
      if (porRegra.length > 0) {
        avisos.push(
          `${porRegra.length} item(ns) resolvidos pela regra de SKU: ` +
            porRegra.join(", "),
        );
      }
      if (semCentro.length > 0 && !centroPadrao) {
        avisos.push(
          `${semCentro.length} item(ns) sem centro de custo e sem centro ` +
            `padrão na config: ${semCentro.join(", ")}`,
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

      if (resultado.linhas.length === 0) {
        throw new Error(
          `Rateio não gerado para a venda ${vendaId} ` +
            `(total ${arred(Number(venda.valor_total))}). ` +
            `Produtos sem categoria: ${resultado.semCategoria.join(", ") || "nenhum"}. ` +
            `Defina a categoria em cada produto (aba Rateio de produtos), ` +
            `adicione o SKU em REGRAS no mapeamento.ts, ou defina uma ` +
            `categoria padrão em conta_azul_config.`,
        );
      }

      rateio = resultado.linhas;

      if (
        (Number(venda.desconto ?? 0) > 0 && !config.id_categoria_desconto) ||
        (Number(venda.frete ?? 0) > 0 && !config.id_categoria_frete)
      ) {
        avisos.push(
          "Desconto e/ou frete sem id_categoria_desconto / id_categoria_frete " +
            "em conta_azul_config: o ajuste entrou na categoria padrão.",
        );
      }
    }

    const idCliente = await garantirClienteId(token, String(venda.cliente));

    let idVendaCa = (venda.conta_azul_id as string | null) ?? null;
    let numero = Number(venda.conta_azul_numero ?? 0) || 0;

    // 8. Cria a venda no ERP, se ainda não existir.
    if (!jaNoErp) {
      // `numero` é obrigatório no Conta Azul. Pede o próximo e, se o ERP
      // recusar por número já utilizado, tenta UMA vez com o número que o
      // próprio erro informa ("O nº 6462 é o próximo disponível").
      numero = await proximoNumero(token, sb);

      const montarPayload = (num: number): Record<string, unknown> => {
        const payload = montarPayloadVenda({
          venda,
          itens,
          produtos,
          idClienteContaAzul: idCliente,
          numero: num,
          gerarTituloPelaVenda: !config.usar_api_financeira,
          config: {
            id_categoria: config.id_categoria,
            id_conta_financeira: idContaFinanceira,
            id_centro_custo: centroPadrao,
          },
        }) as Record<string, unknown>;

        // Completa condicao_pagamento.opcao_condicao_pagamento, obrigatório
        // no ERP e ausente no ramo gerarTituloPelaVenda = false.
        for (const aviso of completarCondicaoPagamento(
          payload,
          arred(Number(venda.valor_total)),
          dataISO(venda.created_at ?? new Date()),
        )) {
          if (!avisos.includes(aviso)) avisos.push(aviso);
        }

        return payload;
      };

      let payload = montarPayload(numero);
      let r = await caFetch<VendaCA>(token, "/v1/venda", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      if (!r.ok && r.status === 400) {
        const sugerido = numeroSugeridoNoErro(r.erro);
        if (sugerido && sugerido !== numero) {
          console.warn(
            `[conta-azul] venda ${vendaId}: número ${numero} recusado; ` +
              `tentando o próximo informado pelo ERP (${sugerido}).`,
          );
          numero = sugerido;
          payload = montarPayload(numero);
          r = await caFetch<VendaCA>(token, "/v1/venda", {
            method: "POST",
            body: JSON.stringify(payload),
          });
        }
      }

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
        throw new Error(
          "Conta Azul aceitou a venda mas não devolveu o id. " +
            "Confira no ERP antes de reenviar — um novo POST pode duplicar.",
        );
      }

      // Número real atribuído pelo ERP: é o que fica no vínculo local.
      const numeroDevolvido =
        Number((r.dados as { numero?: number } | undefined)?.numero ?? 0) || 0;
      if (numeroDevolvido > 0) numero = numeroDevolvido;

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
        idContaFinanceira,
        rateio,
        parcelas: Number(venda.parcelas ?? 1),
        // Faz a categoria sem centro herdar o padrão em vez de falhar no ERP.
        idCentroFallback: centroPadrao,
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
        throw new Error(
          `Venda nº ${numero} criada no Conta Azul, mas o título com rateio ` +
            `falhou (${fin.status}): ${fin.erro}. ` +
            `A venda não foi marcada como sincronizada: corrija categoria/centro ` +
            `e clique em Enviar de novo — o título é recriado sem duplicar a venda.`,
        );
      }
    } else if (config.usar_api_financeira) {
      avisos.push(
        "Nenhuma linha de rateio foi gerada; o título não foi criado pela API.",
      );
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
      avisos: avisos.length > 0 ? avisos : undefined,
    };
  } catch (e: unknown) {
    await liberarComErro(sb, vendaId, mensagemDeErro(e));
    throw e;
  }
}