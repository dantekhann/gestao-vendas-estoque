export { PROPORCAO_VELCRO_PAR_PACOTE } from "./estoque";

type TipoUnidade = 'pares' | 'pacotes';

export interface ResultadoConversao {
  quantidadeConvertida: number;
  unidadeDestino: TipoUnidade;
}