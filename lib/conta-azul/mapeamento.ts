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

// Data sem hora, como o Postgres devolve uma coluna do tipo `date`.
const SO_DATA = /^\d{4}-\d{2}-\d{2}$/;

export function dataISO(valor: string | Date): string {
  // "2026-11-03" já é a data que interessa. Passar por Date joga para
  // 00:00 UTC e, ao formatar em São Paulo, volta um dia.
  if (typeof valor === "string" && SO_DATA.test(valor)) return valor;

  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) throw new Error(`Data inválida: ${valor}`);

  // en-CA devolve YYYY-MM-DD direto
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(d);
}

// Soma meses preservando o dia quando possível (31/01 + 1 mês → último dia de fev).
export function somarMeses(data: string, meses: number): string {
  const [ano, mes, dia] = data.split("-").map(Number);
  if (!ano || !mes || !dia) return data;

  const d = new Date(Date.UTC(ano, mes - 1 + meses, dia));
  if (d.getUTCDate() !== dia) d.setUTCDate(0);

  return d.toISOString().slice(0, 10);
}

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
  { conta_azul_id: string; nome: string }
>;

export function montarPayloadVenda(params: {
  venda: VendaLocal;
  itens: ItemLocal[];
  produtos: ProdutoMapa;
  idClienteContaAzul: string;
  numero: number;
  /**
   * Quando a API financeira cria o título com rateio, a venda NÃO pode mandar
   * condicao_pagamento: o Conta Azul geraria um segundo título do mesmo valor.
   */
  gerarTituloPelaVenda?: boolean;
  config: {
    id_categoria?: string | null;
    id_conta_financeira: string;
    id_centro_custo?: string | null;
  };
}) {
  const { venda, itens, produtos, idClienteContaAzul, numero, config } = params;

  // Default true preserva o comportamento antigo em qualquer outro chamador.
  const gerarTituloPelaVenda = params.gerarTituloPelaVenda ?? true;

  const dataVenda = dataISO(venda.created_at ?? new Date());

  const somaItens = arred(
    itens.reduce((s, i) => s + Number(i.subtotal), 0),
  );

  const frete = arred(Number(venda.frete ?? 0));

  // Desconto e tarifa são abatimentos: o Conta Azul só tem um campo de desconto.
  const deducoesInformadas = arred(
    Number(venda.desconto ?? 0) + Number(venda.tarifa ?? 0),
  );

  // Se as colunas novas estiverem vazias, a diferença vira desconto,
  // para o total do Conta Azul nunca divergir do seu banco.
  const diferenca = arred(somaItens - Number(venda.valor_total));
  const desconto =
    deducoesInformadas > 0 ? deducoesInformadas : Math.max(0, diferenca);

  const tipoPagamento = TIPO_PAGAMENTO[venda.forma_pagamento];
  const quantidadeParcelas = Math.min(
    Math.max(Math.trunc(Number(venda.parcelas) || 1), 1),
    24,
  );

  return {
    id_cliente: idClienteContaAzul,
    // Sem lastro confiável (0), omite e deixa o ERP numerar:
    // mandar um número inventado resulta em 422 de número já utilizado.
    ...(numero > 0 ? { numero } : {}),
    situacao: "APROVADO" as const,
    data_venda: dataVenda,
    ...(config.id_categoria ? { id_categoria: config.id_categoria } : {}),
    ...(config.id_centro_custo
      ? { id_centro_custo: config.id_centro_custo }
      : {}),
    observacoes: venda.observacao ?? undefined,
    itens: itens.map((i) => ({
      id: produtos[i.produto_id].conta_azul_id,
      descricao: produtos[i.produto_id].nome,
      quantidade: Number(i.quantidade),
      valor: arred(Number(i.preco_unitario)),
    })),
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
    // Sem a API financeira, o condicao_pagamento é quem gera o título na venda.
    // Com a API financeira, o título nasce de criarContaAReceber(rateio) — e
    // mandar os dois aqui produz dois títulos de mesmo valor.
    ...(gerarTituloPelaVenda
      ? {
          condicao_pagamento: {
            ...(tipoPagamento ? { tipo_pagamento: tipoPagamento } : {}),
            id_conta_financeira: config.id_conta_financeira,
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

// Divide o total em parcelas iguais, com a sobra de centavos na primeira.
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