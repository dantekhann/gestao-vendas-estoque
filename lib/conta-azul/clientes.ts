import { caFetch, caListar } from "./http";
import { supabaseAdmin } from "./infra";
import { lerConfig } from "./config";
import type { PessoaCA } from "./tipos";

const normalizar = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// Garante um UUID de cliente no módulo Pessoas.
// Ordem: vínculo local → busca exata por nome → criação → cliente padrão.
export async function garantirClienteId(
  token: string,
  nome: string,
): Promise<string> {
  const sb = supabaseAdmin();
  const nomeLimpo = nome.trim();

  const { data: local } = await sb
    .from("clientes")
    .select("id, conta_azul_id")
    .eq("nome", nomeLimpo)
    .maybeSingle();

  if (local?.conta_azul_id) return local.conta_azul_id as string;

  const busca = await caListar<PessoaCA>(token, "/v1/pessoas", {
    tamanhoPagina: 50,
    maxPaginas: 3,
    params: { busca: nomeLimpo, tipo_perfil: "Cliente" },
  });

  let id: string | undefined = busca.ok
    ? busca.itens.find(
        (p) => normalizar(String(p.nome ?? "")) === normalizar(nomeLimpo),
      )?.id
    : undefined;

  if (!id) {
    const criada = await caFetch<PessoaCA>(token, "/v1/pessoas", {
      method: "POST",
      body: JSON.stringify({
        nome: nomeLimpo,
        tipo_pessoa: "FISICA",
        perfis: [{ tipo_perfil: "Cliente" }],
      }),
    });
    if (criada.ok) id = criada.dados?.id;
  }

  if (!id) {
    const cfg = await lerConfig();
    if (cfg.id_cliente_padrao) return cfg.id_cliente_padrao;
    throw new Error(
      `Cliente "${nomeLimpo}" não encontrado e não foi possível cadastrar no Conta Azul. ` +
        `Defina um cliente padrão em conta_azul_config.id_cliente_padrao.`,
    );
  }

  if (local?.id) {
    await sb.from("clientes").update({ conta_azul_id: id }).eq("id", local.id);
  } else {
    await sb.from("clientes").insert({ nome: nomeLimpo, conta_azul_id: id });
  }

  return id;
}