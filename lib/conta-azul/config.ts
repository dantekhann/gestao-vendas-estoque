import { supabaseAdmin } from "./infra";

export type ConfigCA = {
  id_categoria: string | null;
  id_categoria_desconto: string | null;
  id_categoria_frete: string | null;
  id_conta_financeira: string | null;
  id_centro_custo: string | null;
  id_centro_custo_padrao: string | null;
  id_cliente_padrao: string | null;
  usar_api_financeira: boolean;
  conectado: boolean;
};

// Colunas de id são uuid no Postgres. Gravar "" derruba o update inteiro com
// "invalid input syntax for type uuid" — e o painel manda "" quando o select
// fica em "—".
function idOuNulo(valor: string | null | undefined): string | null {
  if (valor === undefined || valor === null) return null;
  const limpo = valor.trim();
  return limpo === "" ? null : limpo;
}

export async function lerConfig(): Promise<ConfigCA> {
  // Esta lista PRECISA ser uma única string literal, numa linha só.
  // Concatenar ("a" + "b") faz o TypeScript perder o tipo literal e o
  // supabase-js devolver GenericStringError, sem nenhuma das colunas.
  const { data, error } = await supabaseAdmin()
    .from("conta_azul_config")
    .select(
      "id_categoria, id_categoria_desconto, id_categoria_frete, id_conta_financeira, id_centro_custo, id_centro_custo_padrao, id_cliente_padrao, usar_api_financeira, refresh_token",
    )
    .eq("id", 1)
    .maybeSingle();

  if (error) throw new Error(`Falha ao ler configuração: ${error.message}`);

  return {
    id_categoria: data?.id_categoria ?? null,
    id_categoria_desconto: data?.id_categoria_desconto ?? null,
    id_categoria_frete: data?.id_categoria_frete ?? null,
    id_conta_financeira: data?.id_conta_financeira ?? null,
    id_centro_custo: data?.id_centro_custo ?? null,
    id_centro_custo_padrao: data?.id_centro_custo_padrao ?? null,
    id_cliente_padrao: data?.id_cliente_padrao ?? null,
    usar_api_financeira: Boolean(data?.usar_api_financeira),
    conectado: Boolean(data?.refresh_token),
  };
}

// Grava só os campos presentes no patch. "conectado" é derivado do token
// e nunca é escrito.
export async function salvarConfig(patch: Partial<ConfigCA>) {
  const campos: Record<string, string | boolean | null> = {};

  if (patch.id_categoria !== undefined)
    campos.id_categoria = idOuNulo(patch.id_categoria);
  if (patch.id_categoria_desconto !== undefined)
    campos.id_categoria_desconto = idOuNulo(patch.id_categoria_desconto);
  if (patch.id_categoria_frete !== undefined)
    campos.id_categoria_frete = idOuNulo(patch.id_categoria_frete);
  if (patch.id_conta_financeira !== undefined)
    campos.id_conta_financeira = idOuNulo(patch.id_conta_financeira);
  if (patch.id_centro_custo !== undefined)
    campos.id_centro_custo = idOuNulo(patch.id_centro_custo);
  if (patch.id_centro_custo_padrao !== undefined)
    campos.id_centro_custo_padrao = idOuNulo(patch.id_centro_custo_padrao);
  if (patch.id_cliente_padrao !== undefined)
    campos.id_cliente_padrao = idOuNulo(patch.id_cliente_padrao);
  if (patch.usar_api_financeira !== undefined)
    campos.usar_api_financeira = Boolean(patch.usar_api_financeira);

  if (Object.keys(campos).length === 0) return;

  const { error } = await supabaseAdmin()
    .from("conta_azul_config")
    .update({ ...campos, atualizado_em: new Date().toISOString() })
    .eq("id", 1);

  if (error) throw new Error(`Falha ao salvar configuração: ${error.message}`);
}