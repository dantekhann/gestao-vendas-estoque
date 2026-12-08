import { supabaseAdmin } from "./infra";

export type ConfigCA = {
  id_categoria: string | null;
  id_conta_financeira: string | null;
  id_centro_custo: string | null;
  id_cliente_padrao: string | null;
  usar_api_financeira: boolean;
  conectado: boolean;
};

export async function lerConfig(): Promise<ConfigCA> {
  const { data, error } = await supabaseAdmin()
    .from("conta_azul_config")
    .select(
      "id_categoria, id_conta_financeira, id_centro_custo, id_cliente_padrao, usar_api_financeira, refresh_token",
    )
    .eq("id", 1)
    .maybeSingle();

  if (error) throw new Error(`Falha ao ler configuração: ${error.message}`);

  return {
    id_categoria: data?.id_categoria ?? null,
    id_conta_financeira: data?.id_conta_financeira ?? null,
    id_centro_custo: data?.id_centro_custo ?? null,
    id_cliente_padrao: data?.id_cliente_padrao ?? null,
    usar_api_financeira: Boolean(data?.usar_api_financeira),
    conectado: Boolean(data?.refresh_token),
  };
}

export async function salvarConfig(patch: Partial<ConfigCA>) {
  const { conectado: _ignorado, ...campos } = patch;

  const { error } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({ ...campos, atualizado_em: new Date().toISOString() })
    .eq("id", 1);

  if (error) throw new Error(`Falha ao salvar configuração: ${error.message}`);
}