import { arred } from "./mapeamento";

export type LinhaRateio = {
  id_categoria: string;
  id_centro_custo?: string;
  valor: number;
};

export type ItemBase = {
  nome: string;
  subtotal: number;
  id_categoria: string | null;
  id_centro_custo: string | null;
};

export type ResultadoRateio = {
  linhas: LinhaRateio[];
  semCategoria: string[];
};

// Monta o rateio por item, agrupado por categoria + centro de custo.
// O total fecha exatamente no valor informado: a diferença de arredondamento
// cai na última linha, em centavos.
export function montarRateio(
  itens: ItemBase[],
  valorTotal: number,
  padrao: { id_categoria: string | null; id_centro_custo: string | null },
): ResultadoRateio {
  const semCategoria: string[] = [];

  const resolvidos = itens.map((i) => {
    const categoria = i.id_categoria ?? padrao.id_categoria;
    if (!categoria) semCategoria.push(i.nome);

    return {
      categoria: categoria ?? "",
      centro: i.id_centro_custo ?? padrao.id_centro_custo ?? undefined,
      // Subtotal negativo (devolução, linha de desconto) não pode servir de
      // base: ele inverteria a proporção e o total deixaria de fechar.
      base: Math.max(0, Number(i.subtotal) || 0),
    };
  });

  if (semCategoria.length > 0) return { linhas: [], semCategoria };
  if (resolvidos.length === 0) return { linhas: [], semCategoria };

  // Nada a ratear: título zerado ou negativo.
  if (Number(valorTotal) <= 0) return { linhas: [], semCategoria };

  const grupos = new Map<
    string,
    { categoria: string; centro?: string; base: number }
  >();

  for (const r of resolvidos) {
    const chave = `${r.categoria}|${r.centro ?? ""}`;
    const atual = grupos.get(chave);
    if (atual) atual.base += r.base;
    else
      grupos.set(chave, {
        categoria: r.categoria,
        centro: r.centro,
        base: r.base,
      });
  }

  // Grupo cuja base ficou zero não recebe nada, mas continua no mapa para
  // preservar a categoria caso seja o único.
  const lista = [...grupos.values()];
  const baseTotal = lista.reduce((s, g) => s + g.base, 0);
  const centavosTotal = Math.round(Number(valorTotal) * 100);

  // Sem base confiável: concentra tudo na primeira linha para o rateio fechar.
  if (baseTotal <= 0) {
    const primeira = lista[0];
    return {
      linhas: [
        {
          id_categoria: primeira.categoria,
          ...(primeira.centro ? { id_centro_custo: primeira.centro } : {}),
          valor: arred(valorTotal),
        },
      ],
      semCategoria,
    };
  }

  const comBase = lista.filter((g) => g.base > 0);
  const centavosTotalComBase = centavosTotal;
  let acumulado = 0;

  const linhas = comBase
    .map((g, idx) => {
      const centavos =
        idx === comBase.length - 1
          ? centavosTotalComBase - acumulado
          : Math.round((centavosTotalComBase * g.base) / baseTotal);

      acumulado += centavos;

      return {
        id_categoria: g.categoria,
        ...(g.centro ? { id_centro_custo: g.centro } : {}),
        valor: centavos / 100,
      };
    })
    // Só remove zeros de linhas que não são a última: a última carrega o
    // resíduo e precisa sobreviver para o total fechar.
    .filter((l, idx, arr) => l.valor !== 0 || idx === arr.length - 1);

  return { linhas, semCategoria };
}

// Reescala linhas já existentes para um valor alvo.
// Não é usado no fluxo atual: o rateio do Conta Azul é por lançamento
// financeiro, não por parcela ("O rateio é por lançamento financeiro").
export function ratearParaValor(
  linhas: LinhaRateio[],
  valor: number,
): LinhaRateio[] {
  if (linhas.length === 0) return [];

  const centavosTotal = Math.round(Number(valor) * 100);
  const bases = linhas.map((l) => Math.max(0, Math.round(l.valor * 100)));
  const baseTotal = bases.reduce((s, b) => s + b, 0);

  if (baseTotal <= 0) return [];

  let acumulado = 0;

  return linhas
    .map((l, idx) => {
      const centavos =
        idx === linhas.length - 1
          ? centavosTotal - acumulado
          : Math.round((centavosTotal * bases[idx]) / baseTotal);

      acumulado += centavos;

      return { ...l, valor: centavos / 100 };
    })
    .filter((l, idx, arr) => l.valor !== 0 || idx === arr.length - 1);
}