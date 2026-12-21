// lib/conta-azul/mapeamento.ts

export const TIPO_PAGAMENTO: Record<string, string | undefined> = {
  PIX: "PIX_PAGAMENTO_INSTANTANEO",
  CARTAO: "CARTAO_CREDITO",
  DINHEIRO: "DINHEIRO",
  BOLETO: "BOLETO_BANCARIO",
  TRANSFERENCIA: "TRANSFERENCIA_BANCARIA",
  "-": undefined,
  ORCAMENTO: undefined,
};

export const arred = (n: number) => Number(Number(n).toFixed(2));

/* ------------------------------------------------------------------ */
/* Datas                                                              */
/* ------------------------------------------------------------------ */

const SO_DATA = /^\d{4}-\d{2}-\d{2}$/;

export function dataISO(valor: string | Date): string {
  if (typeof valor === "string" && SO_DATA.test(valor)) return valor;

  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) throw new Error(`Data inválida: ${valor}`);

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(d);
}

export function somarMeses(data: string, meses: number): string {
  const [ano, mes, dia] = data.split("-").map(Number);
  if (!ano || !mes || !dia) return data;

  const d = new Date(Date.UTC(ano, mes - 1 + meses, dia));
  if (d.getUTCDate() !== dia) d.setUTCDate(0);

  return d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* UUID                                                               */
/* ------------------------------------------------------------------ */

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ehUuid(valor: string | null | undefined): valor is string {
  return typeof valor === "string" && UUID_RE.test(valor);
}

// Colunas são `text`: sem isso, "<uuid_atacado>" grava e só explode no POST.
export function exigirUuid(
  valor: string | null | undefined,
  campo: string,
): string {
  if (!ehUuid(valor)) {
    throw new Error(
      `${campo} inválido (${valor ?? "vazio"}): não é um UUID do Conta Azul. ` +
        `Preencha pela aba Rateio de produtos para não digitar ID à mão.`,
    );
  }
  return valor;
}

/* ------------------------------------------------------------------ */
/* Opções do ERP                                                      */
/* ------------------------------------------------------------------ */

/**
 * Item cru de /v1/financeiro/categorias e /v1/financeiro/centros-de-custo.
 * Aceita as formas que o ERP já devolveu e a forma normalizada por opcoesDe().
 */
export type OpcaoCA = {
  id?: string | null;
  value?: string | null;
  codigo?: string | null;
  nome?: string | null;
  label?: string | null;
};

const textoDaOpcao = (o: OpcaoCA) => String(o.nome ?? o.label ?? "").trim();
const idDaOpcao = (o: OpcaoCA) => String(o.id ?? o.value ?? "").trim();

const semAcento = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** "3.01.02.03 - Yerba Bolado (Display)" → "3.01.02.03" */
export function codigoContabil(opcao: OpcaoCA): string {
  const bruto = String(opcao.codigo ?? textoDaOpcao(opcao)).trim();
  const m = bruto.match(/^(\d+(?:\.\d+)*)/);
  return m ? m[1] : bruto;
}

/**
 * Centros de custo não têm código na API — só nome.
 * A regra aponta para uma chave semântica, nunca para "002".
 */
export type CentroChave =
  | "varejo"
  | "atacado"
  | "producao"
  | "logistica"
  | "administrativo"
  | "comercial";

const CENTRO_FRAGMENTO: Record<CentroChave, string> = {
  varejo: "varejo",
  atacado: "atacado",
  producao: "producao",
  logistica: "logistica",
  administrativo: "administrativo",
  comercial: "comercial",
};

export type RegraRateio = { categoria: string; centro: CentroChave };

/**
 * SKUs reais do catálogo (products.csv, 73 linhas).
 * Não existe DSP-BOLADOS, DSP-YERBA, DSP-YERBINHA nem DISPL1.
 */
/**
 * SKUs do banco (105 produtos). Os códigos do products.csv não valem.
 * Centro: caixa/display/pote = atacado; unidade/bonificado = varejo.
 */
const REGRAS: Record<string, RegraRateio> = {
  /* Displays e masters — Yerba Bolado e Bolados */
  "DISPL1":           { categoria: "3.01.02.03", centro: "atacado" },
  "1000":             { categoria: "3.01.02.03", centro: "atacado" },
  "DSP-BOLADOS":      { categoria: "3.01.02.03", centro: "atacado" },
  "DSP-BOLADOS-CX":   { categoria: "3.01.02.03", centro: "atacado" },
  "DSP-MASTER-BOL":   { categoria: "3.01.02.03", centro: "atacado" },

  /* Displays e masters — Yerba / Yerbinha (candidata escolhida: conta do produto) */
  "DSP-YERBA":         { categoria: "3.01.02.01", centro: "atacado" },
  "DSP-MASTER-YERBA":  { categoria: "3.01.02.01", centro: "atacado" },
  "DSP-YERBINHA":      { categoria: "3.01.02.02", centro: "atacado" },
  "DSP-MASTER-YERBINHA": { categoria: "3.01.02.02", centro: "atacado" },

  /* Displays de 30g / 15g */
  "1002": { categoria: "3.01.02.01", centro: "atacado" },
  "064":  { categoria: "3.01.02.02", centro: "atacado" },

  /* Caixas */
  "CX-YERBA":    { categoria: "3.01.02.01", centro: "atacado" },
  "CX-YERBINHA": { categoria: "3.01.02.02", centro: "atacado" },
  "FPCT":        { categoria: "3.01.02.04", centro: "atacado" },
  "FMIPCT":      { categoria: "3.01.02.05", centro: "atacado" },
  "Fuminho":     { categoria: "3.01.02.06", centro: "atacado" },
  "SEDAK1":      { categoria: "3.01.04.07", centro: "atacado" },

  /* Potes de bolado — POTEC1 e POTEC2 têm o mesmo nome "Pote/100 bolados" */
  "POTEC1":   { categoria: "3.01.04.02", centro: "atacado" },
  "POTEC2":   { categoria: "3.01.04.02", centro: "atacado" },
  "BOL-POTE": { categoria: "3.01.04.02", centro: "atacado" },

  /* Yerba / Yerbinha / Fumo — unidades e bonificados */
  "006":       { categoria: "3.01.01.01", centro: "varejo" },
  "063":       { categoria: "3.01.01.02", centro: "varejo" },
  "58":        { categoria: "3.01.01.03", centro: "varejo" },
  "FUMOL1":    { categoria: "3.01.01.04", centro: "varejo" },
  "1013":      { categoria: "3.01.01.05", centro: "varejo" },
  "1012":      { categoria: "3.01.01.06", centro: "varejo" },
  "555555555": { categoria: "3.01.01.07", centro: "varejo" },
  "148":       { categoria: "3.01.01.08", centro: "varejo" },
  "TABAC1":    { categoria: "3.01.02.07", centro: "atacado" },

  /* Desmarola Grande — unidades */
  "2001": { categoria: "3.01.03.01", centro: "varejo" },
  "2002": { categoria: "3.01.03.02", centro: "varejo" },
  "2003": { categoria: "3.01.03.03", centro: "varejo" },
  "2004": { categoria: "3.01.03.04", centro: "varejo" },
  "2005": { categoria: "3.01.03.05", centro: "varejo" },

  /* Desmarola Grande — bonificados */
  "2006": { categoria: "3.01.03.06", centro: "varejo" },
  "2007": { categoria: "3.01.03.07", centro: "varejo" },
  "2008": { categoria: "3.01.03.08", centro: "varejo" },
  "2009": { categoria: "3.01.03.09", centro: "varejo" },
  "2010": { categoria: "3.01.03.10", centro: "varejo" },

  /* Piteiras OrC */
  "038": { categoria: "3.01.04.03", centro: "atacado" },
  "035": { categoria: "3.01.04.04", centro: "atacado" },
  "036": { categoria: "3.01.04.05", centro: "atacado" },
  "037": { categoria: "3.01.04.06", centro: "atacado" },
};

export const regraDoSku = (sku?: string | null): RegraRateio | null =>
  sku ? (REGRAS[sku.trim().toUpperCase()] ?? null) : null;

/** Match exato pelo código; se não houver, aceita prefixo único. */
export function idDaCategoria(
  codigo: string,
  categorias: OpcaoCA[],
): string | null {
  const alvo = codigo.trim();
  if (!alvo) return null;

  const exata = categorias.find((c) => codigoContabil(c) === alvo);
  if (exata) return idDaOpcao(exata) || null;

  const porPrefixo = categorias.filter((c) =>
    codigoContabil(c).startsWith(alvo),
  );
  // Ambiguidade não é escolha: duas contas começando com "3.01.02" não são
  // a mesma conta, e pegar a primeira gravaria rateio na errada.
  if (porPrefixo.length === 1) return idDaOpcao(porPrefixo[0]) || null;

  return null;
}

export function idDoCentro(
  chave: CentroChave,
  centros: OpcaoCA[],
): string | null {
  const frag = CENTRO_FRAGMENTO[chave];
  const achado = centros.find((c) => semAcento(textoDaOpcao(c)).includes(frag));
  return achado ? idDaOpcao(achado) || null : null;
}

/* ------------------------------------------------------------------ */
/* Resolução do rateio                                                */
/* ------------------------------------------------------------------ */

export type Origem = "banco" | "regra" | "padrao";

export type RateioResolvido = {
  id_categoria: string | null;
  id_centro_custo: string | null;
  /** Origem da categoria — é o campo que decide o rateio. */
  origem: Origem;
  origemCategoria: Origem | "nenhuma";
  origemCentro: Origem | "nenhuma";
};

/**
 * Categoria e centro resolvem EM SEPARADO, cada um com a sua cadeia:
 *   banco → regra de SKU → padrão
 *
 * Antes era tudo-ou-nada: se o produto tinha categoria no banco mas centro
 * nulo, o centro saía nulo e o Conta Azul recusava a categoria. Agora o
 * centro cai no padrão (ou na regra) sem perder a categoria escolhida na tela.
 */
export function resolverRateio(args: {
  sku?: string | null;
  doBanco?: { id_categoria?: string | null; id_centro_custo?: string | null };
  categorias: OpcaoCA[];
  centros: OpcaoCA[];
  padrao?: {
    id_categoria?: string | null;
    id_centro_custo_padrao?: string | null;
  };
}): RateioResolvido {
  const { sku, doBanco, categorias, centros, padrao } = args;

  // Banco: só vale UUID de verdade.
  const catBanco = ehUuid(doBanco?.id_categoria) ? doBanco.id_categoria : null;
  const ctrBanco = ehUuid(doBanco?.id_centro_custo)
    ? doBanco.id_centro_custo
    : null;

  // Regra de SKU: resolve por código/nome no plano de contas.
  const regra = regraDoSku(sku);
  const catRegra = regra ? idDaCategoria(regra.categoria, categorias) : null;
  const ctrRegra = regra ? idDoCentro(regra.centro, centros) : null;

  // Padrão: também só UUID válido.
  const catPadrao = ehUuid(padrao?.id_categoria) ? padrao.id_categoria : null;
  const ctrPadrao = ehUuid(padrao?.id_centro_custo_padrao)
    ? padrao.id_centro_custo_padrao
    : null;

  const id_categoria = catBanco ?? catRegra ?? catPadrao;
  const id_centro_custo = ctrBanco ?? ctrRegra ?? ctrPadrao;

  const origemCategoria: RateioResolvido["origemCategoria"] = catBanco
    ? "banco"
    : catRegra
      ? "regra"
      : catPadrao
        ? "padrao"
        : "nenhuma";

  const origemCentro: RateioResolvido["origemCentro"] = ctrBanco
    ? "banco"
    : ctrRegra
      ? "regra"
      : ctrPadrao
        ? "padrao"
        : "nenhuma";

  // Falhas específicas da regra: aqui o silêncio é pior que o erro.
  if (regra && !catRegra) {
    throw new Error(
      `SKU ${sku}: a conta ${regra.categoria} não existe no plano de contas ` +
        `recebido do Conta Azul (${categorias.length} categoria(s) listada(s)).`,
    );
  }
  if (regra && !id_centro_custo) {
    throw new Error(
      `SKU ${sku}: centro de custo "${regra.centro}" não encontrado. ` +
        `O ERP devolveu ${centros.length} centro(s) — confira a listagem de ` +
        `centros de custo ou defina um centro padrão.`,
    );
  }

  return {
    id_categoria,
    id_centro_custo,
    origem: origemCategoria === "nenhuma" ? "padrao" : origemCategoria,
    origemCategoria,
    origemCentro,
  };
}

/** Diagnóstico: SKUs do banco que ainda caem no fallback. */
export function skusSemRegra(skus: (string | null | undefined)[]): string[] {
  return skus
    .filter((s): s is string => !!s)
    .filter((s) => !regraDoSku(s))
    .sort();
}

/* ------------------------------------------------------------------ */
/* Payload da venda                                                   */
/* ------------------------------------------------------------------ */

export type VendaLocal = {
  id: string;
  cliente: string;
  forma_pagamento: string;
  valor_total: number;
  observacao: string | null;
  created_at?: string | null;
  desconto?: number | null;
  tarifa?: number | null;
  frete?: number | null;
  parcelas?: number | null;
};

export type ItemLocal = {
  produto_id: string;
  quantidade: number;
  preco_unitario: number;
  subtotal: number;
};

export type ProdutoMapa = Record<
  string,
  { conta_azul_id: string; nome: string; sku?: string | null }
>;

/** Preço unitário zero é recusado pela API e derruba a venda inteira. */
export const PERMITIR_ITEM_ZERO = false;

export function montarPayloadVenda(params: {
  venda: VendaLocal;
  itens: ItemLocal[];
  produtos: ProdutoMapa;
  idClienteContaAzul: string;
  numero: number;
  /**
   * Com a API financeira ativa o título nasce em criarContaAReceber(rateio).
   * Mandar condicao_pagamento aqui também gera um SEGUNDO título do mesmo valor.
   */
  gerarTituloPelaVenda?: boolean;
  config: {
    id_categoria?: string | null;
    id_conta_financeira: string;
    id_centro_custo?: string | null;
  };
}) {
  const { venda, itens, produtos, numero, config } = params;

  const gerarTituloPelaVenda = params.gerarTituloPelaVenda ?? true;

  const idCliente = exigirUuid(
    params.idClienteContaAzul,
    "id_cliente do cliente",
  );
  const idContaFinanceira = exigirUuid(
    config.id_conta_financeira,
    "id_conta_financeira",
  );
  if (config.id_categoria != null) {
    exigirUuid(config.id_categoria, "id_categoria padrão");
  }
  if (config.id_centro_custo != null) {
    exigirUuid(config.id_centro_custo, "id_centro_custo padrão");
  }

  if (itens.length === 0) {
    throw new Error(`Venda ${venda.id}: sem itens para enviar.`);
  }

  const dataVenda = dataISO(venda.created_at ?? new Date());

  const somaItens = arred(itens.reduce((s, i) => s + Number(i.subtotal), 0));

  const frete = arred(Number(venda.frete ?? 0));

  const deducoesInformadas = arred(
    Number(venda.desconto ?? 0) + Number(venda.tarifa ?? 0),
  );

  const diferenca = arred(somaItens - Number(venda.valor_total));
  const desconto =
    deducoesInformadas > 0 ? deducoesInformadas : Math.max(0, diferenca);

  const tipoPagamento = TIPO_PAGAMENTO[venda.forma_pagamento];
  const quantidadeParcelas = Math.min(
    Math.max(Math.trunc(Number(venda.parcelas) || 1), 1),
    24,
  );

  const itensPayload = itens.map((i) => {
    const produto = produtos[i.produto_id];
    if (!produto) {
      throw new Error(
        `Venda ${venda.id}: produto ${i.produto_id} sem vínculo com o Conta Azul.`,
      );
    }
    exigirUuid(produto.conta_azul_id, `conta_azul_id de ${produto.nome}`);

    const valor = arred(Number(i.preco_unitario));
    if (valor <= 0 && !PERMITIR_ITEM_ZERO) {
      throw new Error(
        `Venda ${venda.id}: "${produto.nome}" com preço unitário zero. ` +
          `A API recusa a linha e derruba a venda inteira.`,
      );
    }

    return {
      id: produto.conta_azul_id,
      descricao: produto.nome,
      quantidade: Number(i.quantidade),
      valor,
    };
  });

  return {
    id_cliente: idCliente,
    ...(numero > 0 ? { numero } : {}),
    situacao: "APROVADO" as const,
    data_venda: dataVenda,
    ...(config.id_categoria ? { id_categoria: config.id_categoria } : {}),
    ...(config.id_centro_custo
      ? { id_centro_custo: config.id_centro_custo }
      : {}),
    observacoes: venda.observacao ?? undefined,
    itens: itensPayload,
    ...(desconto > 0 || frete > 0
      ? {
          composicao_de_valor: {
            ...(desconto > 0
              ? { desconto: { tipo: "VALOR", valor: desconto } }
              : {}),
            ...(frete > 0 ? { frete } : {}),
          },
        }
      : {}),
    ...(gerarTituloPelaVenda
      ? {
          condicao_pagamento: {
            ...(tipoPagamento ? { tipo_pagamento: tipoPagamento } : {}),
            id_conta_financeira: idContaFinanceira,
            opcao_condicao_pagamento:
              quantidadeParcelas > 1 ? `${quantidadeParcelas}x` : "À vista",
            parcelas: Array.from({ length: quantidadeParcelas }, (_, idx) => ({
              data_vencimento: somarMeses(dataVenda, idx),
              valor: valorParcela(
                Number(venda.valor_total),
                quantidadeParcelas,
                idx,
              ),
              descricao: `Parcela ${idx + 1}`,
            })),
          },
        }
      : {}),
  };
}

export function valorParcela(
  total: number,
  quantidade: number,
  indice: number,
): number {
  const centavosTotal = Math.round(Number(total) * 100);
  const base = Math.floor(centavosTotal / quantidade);
  const sobra = centavosTotal - base * quantidade;
  const centavos = base + (indice < sobra ? 1 : 0);
  return centavos / 100;
}