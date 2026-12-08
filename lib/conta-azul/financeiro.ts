import { caFetch } from "./http";
import type { TituloCA } from "./tipos";
import { TIPO_PAGAMENTO, arred } from "./mapeamento";

// Plano B: cria o título diretamente no financeiro.
// Use SOMENTE se a venda aprovada não gerar a conta a receber automaticamente,
// caso contrário o valor entra duas vezes.
export async function criarContaAReceber(params: {
  token: string;
  vendaId: string;
  descricao: string;
  data: string;
  valor: number;
  observacao?: string | null;
  formaPagamento: string;
  idCliente: string;
  idCategoria: string;
  idContaFinanceira: string;
}) {
  const {
    token,
    vendaId,
    descricao,
    data,
    valor,
    observacao,
    formaPagamento,
    idCliente,
    idCategoria,
    idContaFinanceira,
  } = params;

  const metodo = TIPO_PAGAMENTO[formaPagamento];

  const payload = {
    descricao,
    data_competencia: data,
    valor: arred(valor),
    conta_financeira: idContaFinanceira,
    id_cliente: idCliente,
    ...(observacao ? { observacao } : {}),
    // Chave de idempotência do seu lado: evita duplicidade em reenvio
    referencia_externa: `venda:${vendaId}`,
    rateio: [{ id_categoria: idCategoria, valor: arred(valor) }],
    condicao_pagamento: {
      parcelas: [
        {
          descricao: "Parcela 1",
          data_vencimento: data,
          conta_financeira: idContaFinanceira,
          detalhe_valor: { valor_bruto: arred(valor) },
          ...(metodo ? { metodo_pagamento: metodo } : {}),
        },
      ],
    },
  };

  return caFetch<TituloCA>(token, "/v1/financeiro/contas-a-receber", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}