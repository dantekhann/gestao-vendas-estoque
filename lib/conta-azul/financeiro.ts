import { caFetch } from "./http";
import type { TituloCA } from "./tipos";
import { TIPO_PAGAMENTO, arred, somarMeses, valorParcela } from "./mapeamento";
import type { LinhaRateio } from "./rateio";

// Cria o título em Contas a Receber com o rateio por item.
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
  idContaFinanceira: string;
  rateio: LinhaRateio[];
  parcelas?: number;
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
    idContaFinanceira,
    rateio,
    parcelas,
  } = params;

  const metodo = TIPO_PAGAMENTO[formaPagamento];
  const total = arred(valor);
  const quantidade = Math.min(Math.max(Math.trunc(Number(parcelas) || 1), 1), 24);

  const condicao_pagamento = {
    parcelas: Array.from({ length: quantidade }, (_, idx) => ({
      descricao: `Parcela ${idx + 1}`,
      data_vencimento: somarMeses(data, idx),
      conta_financeira: idContaFinanceira,
      detalhe_valor: { valor_bruto: valorParcela(total, quantidade, idx) },
      ...(metodo ? { metodo_pagamento: metodo } : {}),
    })),
  };

  const payload = {
    descricao,
    data_competencia: data,
    valor: total,
    conta_financeira: idContaFinanceira,
    id_cliente: idCliente,
    ...(observacao ? { observacao } : {}),
    // Chave de idempotência do seu lado: evita duplicidade em reenvio
    referencia_externa: `venda:${vendaId}`,
    // Rateio por item: cada linha com sua categoria e seu centro de custo.
    rateio,
    condicao_pagamento,
  };

  return caFetch<TituloCA>(token, "/v1/financeiro/contas-a-receber", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}