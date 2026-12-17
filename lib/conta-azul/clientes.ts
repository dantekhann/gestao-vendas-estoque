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

// Sem documento, assume PJ: a carteira é B2B. Troque para "FISICA" se
// você vender majoritariamente para pessoa física.
const TIPO_PADRAO = "JURIDICA" as const;

type Documento = { valor: string; tipo: "FISICA" | "JURIDICA" };

function documentoDe(local: Record<string, unknown> | null): Documento | null {
  if (!local) return null;

  const bruto = local.documento ?? local.cnpj ?? local.cpf ?? local.cpf_cnpj;

  if (typeof bruto !== "string") return null;

  const digitos = bruto.replace(/\D/g, "");
  if (digitos.length === 14) return { valor: digitos, tipo: "JURIDICA" };
  if (digitos.length === 11) return { valor: digitos, tipo: "FISICA" };

  return null;
}

function payloadPessoa(nome: string, doc: Documento | null) {
  const tipo = doc?.tipo ?? TIPO_PADRAO;

  return {
    nome,
    tipo_pessoa: tipo,
    // O Conta Azul usa o mesmo campo para CPF e CNPJ.
    ...(doc ? { documento: doc.valor } : {}),
    perfis: [{ tipo_perfil: "Cliente" }],
  };
}

export type OrigemCliente =
  | "vinculo_local"
  | "encontrado"
  | "criado"
  | "padrao"
  | "nao_resolvido";

export type ResultadoCliente = {
  nome: string;
  origem: OrigemCliente;
  id: string | null;
  tipo: "FISICA" | "JURIDICA";
  documento: string | null;
  aviso?: string;
};

// Resolve o cliente sem efeito colateral quando criar=false.
// É a mesma função usada na prévia e no envio real.
export async function resolverCliente(
  token: string,
  nome: string,
  opcoes: { criar?: boolean; persistir?: boolean } = {},
): Promise<ResultadoCliente> {
  const criar = opcoes.criar ?? false;
  const persistir = opcoes.persistir ?? criar;

  const sb = supabaseAdmin();
  const nomeLimpo = nome.trim();

  // select("*") evita erro quando a tabela não tem coluna de documento.
  const { data: local } = await sb
    .from("clientes")
    .select("*")
    .eq("nome", nomeLimpo)
    .maybeSingle();

  const doc = documentoDe(local as Record<string, unknown> | null);
  const tipoPadrao = doc?.tipo ?? TIPO_PADRAO;

  if (local?.conta_azul_id) {
    return {
      nome: nomeLimpo,
      origem: "vinculo_local",
      id: local.conta_azul_id as string,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
    };
  }

  const busca = await caListar<PessoaCA>(token, "/v1/pessoas", {
    tamanhoPagina: 50,
    maxPaginas: 3,
    params: { busca: nomeLimpo, tipo_perfil: "Cliente" },
  });

  const achado = busca.ok
    ? busca.itens.find(
        (p) => normalizar(String(p.nome ?? "")) === normalizar(nomeLimpo),
      )
    : undefined;

  if (achado?.id) {
    if (persistir) {
      if (local?.id) {
        await sb
          .from("clientes")
          .update({ conta_azul_id: achado.id })
          .eq("id", local.id);
      } else {
        await sb
          .from("clientes")
          .insert({ nome: nomeLimpo, conta_azul_id: achado.id });
      }
    }

    return {
      nome: nomeLimpo,
      origem: "encontrado",
      id: achado.id,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
    };
  }

  // Simulação: para aqui e diz que criaria.
  if (!criar) {
    return {
      nome: nomeLimpo,
      origem: "nao_resolvido",
      id: null,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
      aviso: "Não existe no Conta Azul — seria criado como pessoa nova.",
    };
  }

  const criada = await caFetch<PessoaCA>(token, "/v1/pessoas", {
    method: "POST",
    body: JSON.stringify(payloadPessoa(nomeLimpo, doc)),
  });

  if (criada.ok && criada.dados?.id) {
    if (persistir) {
      if (local?.id) {
        await sb
          .from("clientes")
          .update({ conta_azul_id: criada.dados.id })
          .eq("id", local.id);
      } else {
        await sb
          .from("clientes")
          .insert({ nome: nomeLimpo, conta_azul_id: criada.dados.id });
      }
    }

    return {
      nome: nomeLimpo,
      origem: "criado",
      id: criada.dados.id,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
    };
  }

  const cfg = await lerConfig();

  if (cfg.id_cliente_padrao) {
    return {
      nome: nomeLimpo,
      origem: "padrao",
      id: cfg.id_cliente_padrao,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
      aviso: `Falha ao criar: ${criada.erro ?? "sem detalhe"}`,
    };
  }

  throw new Error(
    `Cliente "${nomeLimpo}" não encontrado e não foi possível cadastrar no Conta Azul. ` +
      `Defina um cliente padrão em conta_azul_config.id_cliente_padrao.`,
  );
}

// Atalho do envio real: cria quando necessário.
export async function garantirClienteId(
  token: string,
  nome: string,
): Promise<string> {
  const r = await resolverCliente(token, nome, {
    criar: true,
    persistir: true,
  });

  if (!r.id) {
    throw new Error(`Cliente "${nome}" não resolvido.`);
  }

  return r.id;
}