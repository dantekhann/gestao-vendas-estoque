import { arred } from "./mapeamento";

export type LinhaRateio = {
  id_categoria: string;
  id_centro_custo?: string;
  valor: number;
  /**
   * Desconto e frete não entram na base do percentual e não recebem
   * porcentagem no payload, exatamente como a tela do Conta Azul mostra.
   */
  sem_porcentagem?: boolean;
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

export type PadraoRateio = {
  id_categoria: string | null;
  id_centro_custo: string | null;
  id_categoria_desconto?: string | null;
  id_categoria_frete?: string | null;
};

export type AjustesRateio = {
  desconto?: number;
  frete?: number;
};

type Grupo = {
  categoria: string;
  centro?: string;
  centavos: number;
};

const emCentavos = (v: number): number => Math.round(Number(v) * 100);

// Grupo de maior valor agregado. É dele que desconto e frete herdam o centro
// de custo, como o próprio Conta Azul faz.
function indiceMaior(grupos: Grupo[]): number {
  let idx = 0;
  for (let i = 1; i < grupos.length; i += 1) {
    if (grupos[i].centavos > grupos[idx].centavos) idx = i;
  }
  return idx;
}

// Distribui o alvo na proporção das bases, com o resíduo na última posição.
function proporcional(grupos: Grupo[], alvo: number): number[] {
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

/**
 * Monta o rateio no formato do Conta Azul:
 *  - uma linha por categoria + centro de custo, com o subtotal dos itens;
 *  - desconto como linha NEGATIVA em "Descontos Concedidos";
 *  - frete como linha POSITIVA em "Fretes Recebidos";
 *  - desconto e frete herdam o centro de custo do grupo de maior valor;
 *  - a soma fecha exatamente em `valorTotal`.
 *
 * O percentual não é calculado aqui: fica para o agruparRateio, sobre a soma
 * das linhas de item (como a tela do ERP faz — 343 / 756,50 = 45,34%).
 */
export function montarRateio(
  itens: ItemBase[],
  valorTotal: number,
  padrao: PadraoRateio,
  ajustes?: AjustesRateio,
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

  // Agrupa por categoria + centro de custo.
  const mapa = new Map<string, Grupo>();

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
  const baseItens = grupos.reduce((s, g) => s + g.centavos, 0);

  const frete = emCentavos(Math.max(0, Number(ajustes?.frete) || 0));
  const descontoInformado = emCentavos(
    Math.max(0, Number(ajustes?.desconto) || 0),
  );

  // Sem desconto informado, a diferença entre itens + frete e o total é o
  // desconto — mesma lógica do composicao_de_valor do payload da venda.
  const desconto =
    descontoInformado > 0
      ? descontoInformado
      : Math.max(0, baseItens + frete - alvo);

  const maior = grupos.length > 0 ? grupos[indiceMaior(grupos)] : undefined;
  const centroMaior = maior?.centro;

  const linhas: LinhaRateio[] = grupos
    .map((g) => ({
      id_categoria: g.categoria,
      ...(g.centro ? { id_centro_custo: g.centro } : {}),
      valor: arred(g.centavos / 100),
    }))
    // Linha zerada não representa nada e é recusada pela validação.
    .filter((l) => l.valor !== 0);

  if (desconto > 0) {
    linhas.push({
      // Sem conta de desconto configurada, cai na do maior grupo: o total
      // continua fechando, só não fica na conta contábil correta.
      id_categoria: padrao.id_categoria_desconto ?? maior?.categoria ?? "",
      ...(centroMaior ? { id_centro_custo: centroMaior } : {}),
      valor: arred(-desconto / 100),
      sem_porcentagem: true,
    });
  }

  if (frete > 0) {
    linhas.push({
      id_categoria: padrao.id_categoria_frete ?? maior?.categoria ?? "",
      ...(centroMaior ? { id_centro_custo: centroMaior } : {}),
      valor: arred(frete / 100),
      sem_porcentagem: true,
    });
  }

  // Diferença não explicada (arredondamento ou desconto informado divergente)
  // vai para o maior grupo de item, nunca para desconto ou frete.
  const soma = linhas.reduce((s, l) => s + emCentavos(l.valor), 0);
  const residuo = alvo - soma;

  if (residuo !== 0 && linhas.length > 0) {
    const idxPreferido = linhas.findIndex(
      (l) =>
        !l.sem_porcentagem &&
        l.id_categoria === maior?.categoria &&
        l.id_centro_custo === centroMaior,
    );
    const idx = idxPreferido >= 0 ? idxPreferido : 0;
    linhas[idx] = {
      ...linhas[idx],
      valor: arred((emCentavos(linhas[idx].valor) + residuo) / 100),
    };
  }

  const final = linhas.filter(
    (l) => l.valor !== 0 && l.id_categoria !== "",
  );

  if (final.length === 0) return { linhas: [], semCategoria };
  return { linhas: final, semCategoria };
}

// Reescala linhas já existentes para um valor alvo. Não é usado no fluxo
// atual: o rateio do Conta Azul é por lançamento financeiro, não por parcela.
export function ratearParaValor(
  linhas: LinhaRateio[],
  valor: number,
): LinhaRateio[] {
  if (linhas.length === 0) return [];

  const alvo = emCentavos(valor);
  if (alvo <= 0) return [];

  const grupos: Grupo[] = linhas
    .filter((l) => l.id_categoria)
    .map((l) => ({
      categoria: l.id_categoria,
      centro: l.id_centro_custo,
      centavos: emCentavos(l.valor),
    }));

  if (grupos.length === 0) return [];

  const valores = proporcional(grupos, alvo);

  return grupos
    .map((g, i) => ({
      id_categoria: g.categoria,
      ...(g.centro ? { id_centro_custo: g.centro } : {}),
      valor: arred(valores[i] / 100),
    }))
    .filter((l) => l.valor !== 0);
}