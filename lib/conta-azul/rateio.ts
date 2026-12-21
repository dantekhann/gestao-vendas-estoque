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

type GrupoRateio = {
  categoria: string;
  centro?: string;
  centavos: number;
};

const emCentavos = (v: number): number => Math.round(Number(v) * 100);

// Índice do grupo de maior valor agregado. Empate: o primeiro.
// É aqui que frete e desconto são decididos.
function indiceMaior(grupos: GrupoRateio[]): number {
  let idx = 0;
  for (let i = 1; i < grupos.length; i += 1) {
    if (grupos[i].centavos > grupos[idx].centavos) idx = i;
  }
  return idx;
}

// Distribui o alvo na proporção das bases, com o resíduo na última linha.
// Usado só quando a regra do maior grupo produziria valor negativo.
function proporcional(grupos: GrupoRateio[], alvo: number): number[] {
  const baseTotal = grupos.reduce((s, g) => s + g.centavos, 0);

  if (baseTotal <= 0) return grupos.map((_, i) => (i === 0 ? alvo : 0));

  let acumulado = 0;
  return grupos.map((g, i) => {
    const valor =
      i === grupos.length - 1
        ? alvo - acumulado
        : Math.round((alvo * g.centavos) / baseTotal);
    acumulado += valor;
    return valor;
  });
}

// Valores em centavos por grupo, somando exatamente o alvo.
function distribuir(grupos: GrupoRateio[], alvo: number): number[] {
  const baseTotal = grupos.reduce((s, g) => s + g.centavos, 0);

  // Sem base confiável: concentra no primeiro para o rateio fechar.
  if (baseTotal <= 0) return grupos.map((_, i) => (i === 0 ? alvo : 0));

  // Cada grupo recebe o próprio subtotal. A diferença entre o total do
  // título e a soma dos itens — frete positivo, desconto negativo — vai
  // inteira para o grupo de maior valor agregado.
  const valores = grupos.map((g) => g.centavos);
  valores[indiceMaior(grupos)] += alvo - baseTotal;

  // Desconto maior que o maior grupo geraria linha negativa, e a API
  // recusa o lançamento inteiro. Nesse caso volta a ser proporcional.
  if (valores.some((v) => v < 0)) return proporcional(grupos, alvo);

  return valores;
}

// Monta o rateio por item, agrupado por categoria + centro de custo.
// O total fecha exatamente em valorTotal.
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
      // Subtotal negativo (devolução) não serve de base.
      centavos: emCentavos(Math.max(0, Number(i.subtotal) || 0)),
    };
  });

  if (semCategoria.length > 0) return { linhas: [], semCategoria };
  if (resolvidos.length === 0) return { linhas: [], semCategoria };

  const alvo = emCentavos(valorTotal);
  if (alvo <= 0) return { linhas: [], semCategoria };

  // Agrupa por categoria + centro de custo, somando os subtotais.
  const mapa = new Map<string, GrupoRateio>();

  for (const r of resolvidos) {
    const chave = `${r.categoria}|${r.centro ?? ""}`;
    const atual = mapa.get(chave);

    if (atual) atual.centavos += r.centavos;
    else
      mapa.set(chave, {
        categoria: r.categoria,
        centro: r.centro,
        centavos: r.centavos,
      });
  }

  const grupos = [...mapa.values()];
  const valores = distribuir(grupos, alvo);

  const linhas: LinhaRateio[] = grupos
    .map((g, i) => ({
      id_categoria: g.categoria,
      ...(g.centro ? { id_centro_custo: g.centro } : {}),
      valor: arred(valores[i] / 100),
    }))
    // Linha de R$ 0,00 é recusada pela validação e não representa nada.
    .filter((l) => l.valor > 0);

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

  const alvo = emCentavos(valor);
  if (alvo <= 0) return [];

  const grupos: GrupoRateio[] = linhas.map((l) => ({
    categoria: l.id_categoria,
    centro: l.id_centro_custo,
    centavos: emCentavos(l.valor),
  }));

  const valores = proporcional(grupos, alvo);

  return grupos
    .map((g, i) => ({
      id_categoria: g.categoria,
      ...(g.centro ? { id_centro_custo: g.centro } : {}),
      valor: arred(valores[i] / 100),
    }))
    .filter((l) => l.valor > 0);
}