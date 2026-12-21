import { caFetch } from "./http";
import type { TituloCA } from "./tipos";
import {
  TIPO_PAGAMENTO,
  arred,
  exigirUuid,
  somarMeses,
  valorParcela,
} from "./mapeamento";
import type { LinhaRateio } from "./rateio";

// Formato do rateio enviado ao Conta Azul.
//   ANINHADO -> categoria com valor, e dentro dela os centros de custo
//   PLANO    -> uma linha por par categoria + centro (formato anterior)
// Se a API recusar o aninhado, troque para "PLANO": nada mais muda.
const FORMATO_RATEIO: "ANINHADO" | "PLANO" = "ANINHADO";

// A tela do Conta Azul mostra "Porcentagem *" como obrigatória, mas o campo
// pode ser recalculado pelo ERP. Comece com false: se a API responder que
// porcentagem é obrigatória, vire true — o cálculo já está pronto abaixo.
const INCLUIR_PORCENTAGEM = false;

const MAX_PARCELAS = 24;

export type CentroCustoRateio = {
  id_centro_custo: string;
  valor: number;
  porcentagem?: number;
};

export type CategoriaRateio = {
  id_categoria: string;
  valor: number;
  porcentagem?: number;
  id_centro_custo?: string;
  centros_de_custo?: CentroCustoRateio[];
};

const centavos = (n: number) => Math.round(Number(n) * 100);

// Divide `alvo` proporcionalmente a `valores`, em inteiros.
// O resíduo de arredondamento cai na última posição, então a soma fecha exata.
function distribuicao(valores: number[], alvo: number): number[] {
  if (valores.length === 0) return [];

  const bases = valores.map((v) => Math.max(0, v));
  const total = bases.reduce((s, v) => s + v, 0);

  if (alvo <= 0) return valores.map(() => 0);

  if (total <= 0) {
    // Sem base: concentra no primeiro para o rateio não ficar em aberto.
    return valores.map((_, i) => (i === 0 ? alvo : 0));
  }

  let acumulado = 0;
  return bases.map((v, i) => {
    const parcela =
      i === bases.length - 1
        ? alvo - acumulado
        : Math.round((alvo * v) / total);
    acumulado += parcela;
    return parcela;
  });
}

/**
 * Converte a lista plana (categoria + centro por linha) na árvore que a tela
 * do Conta Azul representa: categoria com valor, e dentro dela os centros.
 *
 * REGRA QUE IMPORTA: desconto e frete são linhas de ajuste (`sem_porcentagem`).
 * Elas NÃO entram na base do percentual e NÃO são redistribuídas — vão com o
 * valor exato, positivo (frete) ou negativo (desconto). Só as categorias de
 * item são proporcionais, e o alvo delas é o total do título MENOS os ajustes.
 *
 * `centroFallback` preenche a categoria que ficou sem nenhum centro. Sem isso
 * a API recusa o rateio inteiro por categoria sem centro de custo.
 */
export function agruparRateio(
  linhas: LinhaRateio[],
  totalTitulo: number,
  centroFallback?: string | null,
): CategoriaRateio[] {
  const ordem: string[] = [];
  const grupos = new Map<
    string,
    {
      centavos: number;
      centros: Map<string, number>;
      ordemCentros: string[];
      ehAjuste: boolean;
    }
  >();

  for (const l of linhas) {
    const idCategoria = l.id_categoria;
    if (!idCategoria) continue;

    // Só UUID de verdade entra no payload. Foi assim que "<uuid_atacado>"
    // virou 400 no POST.
    exigirUuid(idCategoria, `id_categoria do rateio (${l.nome ?? "item"})`);

    const valor = centavos(l.valor);
    if (valor === 0) continue;

    let g = grupos.get(idCategoria);
    if (!g) {
      g = {
        centavos: 0,
        centros: new Map(),
        ordemCentros: [],
        ehAjuste: l.sem_porcentagem === true,
      };
      grupos.set(idCategoria, g);
      ordem.push(idCategoria);
    }

    // Uma categoria é de ajuste só se TODAS as suas linhas forem de ajuste.
    if (!l.sem_porcentagem) g.ehAjuste = false;

    g.centavos += valor;

    const idCentro = l.id_centro_custo;
    if (idCentro) {
      exigirUuid(idCentro, `id_centro_custo do rateio (${l.nome ?? "item"})`);
      if (!g.centros.has(idCentro)) g.ordemCentros.push(idCentro);
      g.centros.set(idCentro, (g.centros.get(idCentro) ?? 0) + valor);
    }
  }

  if (ordem.length === 0) return [];

  const alvo = centavos(totalTitulo);

  const idsAjuste = ordem.filter((id) => grupos.get(id)!.ehAjuste);
  const idsItem = ordem.filter((id) => !grupos.get(id)!.ehAjuste);

  const somaAjustes = idsAjuste.reduce(
    (s, id) => s + (grupos.get(id)?.centavos ?? 0),
    0,
  );

  const alvoItens = alvo - somaAjustes;
  if (alvoItens < 0) {
    throw new Error(
      `Rateio inconsistente: desconto e frete somam ` +
        `${(somaAjustes / 100).toFixed(2)} e o título vale ` +
        `${(alvo / 100).toFixed(2)}, sobrando ` +
        `${(alvoItens / 100).toFixed(2)} para os itens. Revise o desconto.`,
    );
  }

  const basesItem = idsItem.map((id) => grupos.get(id)?.centavos ?? 0);
  const valoresItem = distribuicao(basesItem, alvoItens);
  const porcentagensItem = distribuicao(valoresItem, 10000);

  const saida: CategoriaRateio[] = [];

  idsItem.forEach((idCategoria, i) => {
    const g = grupos.get(idCategoria)!;
    const valorCategoria = valoresItem[i];
    if (valorCategoria === 0) return;

    const basesCentro = g.ordemCentros.map((id) => g.centros.get(id) ?? 0);
    const valoresCentro = distribuicao(basesCentro, valorCategoria);
    const porcentagensCentro = distribuicao(valoresCentro, 10000);

    const centros = g.ordemCentros
      .map((idCentro, j) => ({
        id: idCentro,
        centavos: valoresCentro[j],
        porcentagemCentavos: porcentagensCentro[j],
      }))
      .filter((c) => c.centavos !== 0);

    const no: CategoriaRateio = {
      id_categoria: idCategoria,
      valor: arred(valorCategoria / 100),
    };

    if (INCLUIR_PORCENTAGEM) {
      no.porcentagem = arred(porcentagensItem[i] / 100);
    }

    if (centros.length === 1) {
      no.id_centro_custo = centros[0].id;
    } else if (centros.length > 1) {
      no.centros_de_custo = centros.map((c) => ({
        id_centro_custo: c.id,
        valor: arred(c.centavos / 100),
        ...(INCLUIR_PORCENTAGEM
          ? { porcentagem: arred(c.porcentagemCentavos / 100) }
          : {}),
      }));
    } else if (centroFallback) {
      // Nenhum centro na linha de origem: herda o padrão em vez de sair
      // sem centro, o que faria a API recusar a categoria.
      no.id_centro_custo = centroFallback;
    }

    saida.push(no);
  });

  // Linhas de ajuste: valor exato, sem porcentagem, com o centro herdado.
  for (const idAjuste of idsAjuste) {
    const g = grupos.get(idAjuste)!;
    if (g.centavos === 0) continue;

    const centros = g.ordemCentros
      .map((idCentro) => ({
        id: idCentro,
        centavos: g.centros.get(idCentro) ?? 0,
      }))
      .filter((c) => c.centavos !== 0);

    const no: CategoriaRateio = {
      id_categoria: idAjuste,
      valor: arred(g.centavos / 100),
    };

    if (centros.length === 1) {
      no.id_centro_custo = centros[0].id;
    } else if (centros.length > 1) {
      no.centros_de_custo = centros.map((c) => ({
        id_centro_custo: c.id,
        valor: arred(c.centavos / 100),
      }));
    } else if (centroFallback) {
      no.id_centro_custo = centroFallback;
    }

    saida.push(no);
  }

  return saida;
}

const somaCentavos = (itens: { valor: number }[]) =>
  itens.reduce((s, i) => s + centavos(i.valor), 0);

/** Monta o rateio no formato configurado e confere que fecha no total. */
function fecharRateio(
  linhas: LinhaRateio[],
  total: number,
  centroFallback?: string | null,
) {
  const alvo = centavos(total);

  if (FORMATO_RATEIO === "PLANO") {
    // Só zero sai fora. Negativo (desconto) faz parte do rateio e precisa
    // ser enviado, senão a soma não fecha no total do título.
    const plano = linhas
      .filter((l) => centavos(l.valor) !== 0)
      .map((l) => {
        exigirUuid(l.id_categoria, "id_categoria do rateio");
        if (l.id_centro_custo) {
          exigirUuid(l.id_centro_custo, "id_centro_custo do rateio");
        }
        return l.id_centro_custo || !centroFallback
          ? l
          : { ...l, id_centro_custo: centroFallback };
      });

    if (plano.length === 0) {
      throw new Error("Rateio vazio: nenhuma linha com valor para enviar.");
    }

    const soma = somaCentavos(plano);
    if (soma !== alvo) {
      throw new Error(
        `Rateio não fecha: as linhas somam ${(soma / 100).toFixed(2)} ` +
          `e o título vale ${(alvo / 100).toFixed(2)}.`,
      );
    }

    return plano;
  }

  const arvore = agruparRateio(linhas, total, centroFallback);

  if (arvore.length === 0) {
    throw new Error("Rateio vazio: nenhuma categoria com valor para enviar.");
  }

  // Categoria sem centro passaria aqui e só falharia no ERP.
  const semCentro = arvore.filter(
    (c) => !c.id_centro_custo && !c.centros_de_custo?.length,
  );
  if (semCentro.length > 0) {
    throw new Error(
      `Rateio sem centro de custo em ${semCentro.length} categoria(s). ` +
        `Defina o centro em cada produto ou um centro de custo padrão em ` +
        `conta_azul_config — o Conta Azul recusa categoria sem centro.`,
    );
  }

  const soma = somaCentavos(arvore);
  if (soma !== alvo) {
    throw new Error(
      `Rateio não fecha: as categorias somam ${(soma / 100).toFixed(2)} ` +
        `e o título vale ${(alvo / 100).toFixed(2)}.`,
    );
  }

  return arvore;
}

/**
 * Cria o título em Contas a Receber com o rateio por item.
 * Use SOMENTE se a venda aprovada não gerar a conta a receber automaticamente,
 * caso contrário o valor entra duas vezes.
 */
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
  /** Centro aplicado a categorias que ficaram sem centro próprio. */
  idCentroFallback?: string | null;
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
    idCentroFallback,
  } = params;

  const total = arred(valor);
  if (!(total > 0)) {
    throw new Error(`Título com valor inválido (${valor}). Nada foi enviado.`);
  }

  // Antes era só `if (!idContaFinanceira)`: string vazia passava e só
  // quebrava no POST, sem dizer qual campo.
  const contaFinanceira = exigirUuid(idContaFinanceira, "id_conta_financeira");
  const cliente = exigirUuid(idCliente, "id_cliente do título");

  const metodo = TIPO_PAGAMENTO[formaPagamento];
  const quantidade = Math.min(
    Math.max(Math.trunc(Number(parcelas) || 1), 1),
    MAX_PARCELAS,
  );

  const rateioFinal = fecharRateio(rateio, total, idCentroFallback);

  const condicao_pagamento = {
    parcelas: Array.from({ length: quantidade }, (_, idx) => ({
      descricao: `Parcela ${idx + 1}`,
      data_vencimento: somarMeses(data, idx),
      conta_financeira: contaFinanceira,
      detalhe_valor: { valor_bruto: valorParcela(total, quantidade, idx) },
      ...(metodo ? { metodo_pagamento: metodo } : {}),
    })),
  };

  const payload = {
    descricao,
    data_competencia: data,
    valor: total,
    conta_financeira: contaFinanceira,
    id_cliente: cliente,
    ...(observacao ? { observacao } : {}),
    // Idempotência do nosso lado: evita duplicidade em reenvio.
    referencia_externa: `venda:${vendaId}`,
    // Rateio do lançamento inteiro (não por parcela).
    rateio: rateioFinal,
    condicao_pagamento,
  };

  return caFetch<TituloCA>(token, "/v1/financeiro/contas-a-receber", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}