// Formatos de resposta da API do Conta Azul usados no projeto.
// Todo campo é opcional: ausência é tratada como dado não informado.

export type PessoaCA = { id?: string; nome?: string };

export type VendaCA = { id?: string; id_venda?: string };

export type ProximoNumeroCA = {
  numero?: number;
  proximo_numero?: number;
  proximoNumero?: number;
};

export type OpcaoCA = { id?: string; nome?: string };

export type TituloCA = { id?: string };

export type RespostaToken = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
};

// Filtra opções sem id e garante o formato que o painel espera.
export function opcoesDe(itens: OpcaoCA[]): { id: string; nome: string }[] {
  return itens
    .filter(
      (item): item is { id: string; nome?: string } =>
        typeof item.id === "string",
    )
    .map((item) => ({ id: item.id, nome: item.nome ?? item.id }));
}