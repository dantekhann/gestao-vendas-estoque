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

export function dataISO(valor: string | Date): string {
  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) throw new Error(`Data inválida: ${valor}`);
  // en-CA devolve YYYY-MM-DD direto
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(d);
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
  config: {
    id_categoria?: string | null;
    id_conta_financeira: string;
    id_centro_custo?: string | null;
  };
}) {
  const { venda, itens, produtos, idClienteContaAzul, numero, config } = params;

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

  return {
    id_cliente: idClienteContaAzul,
    numero,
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
    condicao_pagamento: {
      ...(tipoPagamento ? { tipo_pagamento: tipoPagamento } : {}),
      id_conta_financeira: config.id_conta_financeira,
      opcao_condicao_pagamento: "À vista",
      parcelas: [
        {
          data_vencimento: dataVenda,
          valor: arred(Number(venda.valor_total)),
          descricao: "Parcela 1",
        },
      ],
    },
  };
}