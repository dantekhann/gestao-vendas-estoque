import { arred, ehUuid } from "./mapeamento";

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
 * Qualquer id que não seja UUID é tratado como ausente: coluna `text` aceita
 * "<uuid_atacado>", e o erro só apareceria no POST do título, com 400 opaco.
 */
export function montarRateio(
  itens: ItemBase[],
  valorTotal: number,
  padrao: PadraoRateio,
  ajustes?: AjustesRateio,
): ResultadoRateio {
  const semCategoria: string[] = [];

  const catPadrao = ehUuid(padrao.id_categoria) ? padrao.id_categoria : null;
  const ctrPadrao = ehUuid(padrao.id_centro_custo)
    ? padrao.id_centro_custo
    : null;
  const catDesconto = ehUuid(padrao.id_categoria_desconto)
    ? padrao.id_categoria_desconto
    : null;
  const catFrete = ehUuid(padrao.id_categoria_frete)
    ? padrao.id_categoria_frete
    : null;

  const resolvidos = itens.map((i) => {
    const categoria = ehUuid(i.id_categoria) ? i.id_categoria : catPadrao;
    if (!categoria) semCategoria.push(i.nome);

    return {
      categoria: categoria ?? "",
      centro: ehUuid(i.id_centro_custo)
        ? i.id_centro_custo
        : (ctrPadrao ?? undefined),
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
  if (grupos.length === 0) return { linhas: [], semCategoria };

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

  const maior = grupos[indiceMaior(grupos)];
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
    // Sem conta de desconto configurada, herda a do maior grupo: o total
    // continua fechando, só não fica na conta contábil correta.
    const categoriaDesconto = catDesconto ?? maior?.categoria ?? null;
    if (!categoriaDesconto) {
      throw new Error(
        `Desconto de ${(desconto / 100).toFixed(2)} sem id_categoria_desconto ` +
          `em conta_azul_config e sem grupo de item para herdar a conta.`,
      );
    }

    linhas.push({
      id_categoria: categoriaDesconto,
      ...(centroMaior ? { id_centro_custo: centroMaior } : {}),
      valor: arred(-desconto / 100),
      sem_porcentagem: true,
    });
  }

  if (frete > 0) {
    const categoriaFrete = catFrete ?? maior?.categoria ?? null;
    if (!categoriaFrete) {
      throw new Error(
        `Frete de ${(frete / 100).toFixed(2)} sem id_categoria_frete em ` +
          `conta_azul_config e sem grupo de item para herdar a conta.`,
      );
    }

    linhas.push({
      id_categoria: categoriaFrete,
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

  // O filtro de id_categoria vazio era feito só no fim: se a linha caísse
  // aqui, a soma já teria sido conferida com ela dentro. Agora não sobra
  // categoria inválida em nenhum ponto do fluxo.
  const final = linhas.filter((l) => l.valor !== 0 && ehUuid(l.id_categoria));

  if (final.length === 0) return { linhas: [], semCategoria };

  const somaFinal = final.reduce((s, l) => s + emCentavos(l.valor), 0);
  if (somaFinal !== alvo) {
    throw new Error(
      `Rateio não fecha: as linhas somam ${(somaFinal / 100).toFixed(2)} e o ` +
        `título vale ${(alvo / 100).toFixed(2)}.`,
    );
  }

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
    .filter((l) => ehUuid(l.id_categoria))
    .map((l) => ({
      categoria: l.id_categoria,
      centro: ehUuid(l.id_centro_custo) ? l.id_centro_custo : undefined,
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