import { caFetch } from "./http";
import type { TituloCA } from "./tipos";
import { TIPO_PAGAMENTO, arred, somarMeses, valorParcela } from "./mapeamento";
import type { LinhaRateio } from "./rateio";

// Formato do rateio enviado ao Conta Azul.
//   ANINHADO -> categoria com valor, e dentro dela os centros de custo
//              (equivale às telas "Adicionar categoria" + "Rateio de centro de custos")
//   PLANO    -> uma linha por par categoria + centro (formato anterior)
// Se a API recusar o aninhado, troque para "PLANO": nada mais muda.
const FORMATO_RATEIO: "ANINHADO" | "PLANO" = "ANINHADO";

// A porcentagem é calculada pela própria tela do Conta Azul.
// Só envie se a API reclamar que o campo é obrigatório.
const INCLUIR_PORCENTAGEM = false;

export type CentroCustoRateio = {
  id_centro_custo: string;
  valor: number;
  porcentagem?: number;
};

export type CategoriaRateio = {
  id_categoria: string;
  valor: number;
  porcentagem?: number;
  // Caminho curto: a categoria inteira vai para um único centro.
  id_centro_custo?: string;
  // Caminho de dois níveis: a categoria se divide entre centros.
  centros_de_custo?: CentroCustoRateio[];
};

const centavos = (n: number) => Math.round(Number(n) * 100);

// Divide `alvo` proporcionalmente a `valores`, em inteiros.
// O resíduo de arredondamento cai na última posição, então a soma fecha exata.
function distribuicao(valores: number[], alvo: number): number[] {
  if (valores.length === 0) return [];

  const total = valores.reduce((s, v) => s + Math.max(0, v), 0);
  if (alvo <= 0) return valores.map(() => 0);

  if (total <= 0) {
    // Sem base: concentra no primeiro para o rateio não ficar em aberto.
    return valores.map((_, i) => (i === 0 ? alvo : 0));
  }

  let acumulado = 0;

  return valores.map((v, i) => {
    const parcela =
      i === valores.length - 1
        ? alvo - acumulado
        : Math.round((alvo * Math.max(0, v)) / total);

    acumulado += parcela;
    return parcela;
  });
}

// Converte a lista plana (categoria + centro por linha) na árvore que a tela
// do Conta Azul representa: categoria com valor, e dentro dela os centros.
// Quando a categoria tem um só centro, ele vai na coluna da própria linha,
// como no nível 1 da tela.
export function agruparRateio(
  linhas: LinhaRateio[],
  totalTitulo: number,
): CategoriaRateio[] {
  const ordem: string[] = [];
  const grupos = new Map<
    string,
    { centavos: number; centros: Map<string, number>; ordemCentros: string[] }
  >();

  for (const l of linhas) {
    const idCategoria = l.id_categoria;
    if (!idCategoria) continue;

    const valor = centavos(l.valor);
    if (valor <= 0) continue;

    let g = grupos.get(idCategoria);
    if (!g) {
      g = { centavos: 0, centros: new Map(), ordemCentros: [] };
      grupos.set(idCategoria, g);
      ordem.push(idCategoria);
    }

    g.centavos += valor;

    const idCentro = l.id_centro_custo;
    if (idCentro) {
      if (!g.centros.has(idCentro)) g.ordemCentros.push(idCentro);
      g.centros.set(idCentro, (g.centros.get(idCentro) ?? 0) + valor);
    }
  }

  if (ordem.length === 0) return [];

  // O total do título manda: qualquer diferença cai na maior categoria.
  const alvo = centavos(totalTitulo);
  const bases = ordem.map((id) => grupos.get(id)?.centavos ?? 0);
  const valoresCategoria = distribuicao(bases, alvo);
  const porcentagensCategoria = distribuicao(valoresCategoria, 10000);

  return ordem.map((idCategoria, i) => {
    const g = grupos.get(idCategoria)!;
    const valorCategoria = valoresCategoria[i];

    const basesCentro = g.ordemCentros.map((id) => g.centros.get(id) ?? 0);
    const valoresCentro = distribuicao(basesCentro, valorCategoria);
    const porcentagensCentro = distribuicao(valoresCentro, 10000);

    const no: CategoriaRateio = {
      id_categoria: idCategoria,
      valor: arred(valorCategoria / 100),
    };

    if (INCLUIR_PORCENTAGEM) {
      no.porcentagem = arred(porcentagensCategoria[i] / 100);
    }

    if (g.ordemCentros.length === 1) {
      no.id_centro_custo = g.ordemCentros[0];
    } else if (g.ordemCentros.length > 1) {
      no.centros_de_custo = g.ordemCentros.map((idCentro, j) => ({
        id_centro_custo: idCentro,
        valor: arred(valoresCentro[j] / 100),
        ...(INCLUIR_PORCENTAGEM
          ? { porcentagem: arred(porcentagensCentro[j] / 100) }
          : {}),
      }));
    }

    return no;
  });
}

function formatarRateio(linhas: LinhaRateio[], total: number) {
  if (FORMATO_RATEIO === "PLANO") return linhas;
  return agruparRateio(linhas, total);
}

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
  const quantidade = Math.min(
    Math.max(Math.trunc(Number(parcelas) || 1), 1),
    24,
  );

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
    // Rateio do lançamento inteiro (não por parcela), como a própria tela avisa.
    rateio: formatarRateio(rateio, total),
    condicao_pagamento,
  };

  return caFetch<TituloCA>(token, "/v1/financeiro/contas-a-receber", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}