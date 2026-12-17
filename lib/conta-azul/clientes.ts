import { caFetch, caListar } from "./http";
import { supabaseAdmin } from "./infra";
import { lerConfig } from "./config";
import type { PessoaCA } from "./tipos";

// Sem documento, assume PJ: a carteira é B2B. Troque para "FISICA" se
// você vender majoritariamente para pessoa física.
const TIPO_PADRAO = "JURIDICA" as const;

// Quantas páginas varrer na busca por nome. 5 × 50 = 250 registros:
// abaixo disso, um cliente antigo pode não ser encontrado e virar duplicata.
const PAGINAS_BUSCA = 5;
const TAMANHO_PAGINA = 50;

// CNPJ alfanumérico (Receita Federal, a partir de 31/07/2026) tem letras
// nas 12 primeiras posições. Filtrar por \D destruiria o documento.
const SO_ALFANUMERICO = /[^0-9A-Z]/g;

// clientes.conta_azul_id é uuid: gravar um id não-UUID falha no Postgres
// com "invalid input syntax for type uuid".
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Documento = { valor: string; tipo: "FISICA" | "JURIDICA" };

type PessoaListada = PessoaCA & {
  documento?: string;
  cpf_cnpj?: string;
  cnpj?: string;
  cpf?: string;
};

// A coluna da tabela clientes é cpf_cnpj. As demais chaves ficam como
// reserva para quando a origem for outro formato.
function documentoDe(local: Record<string, unknown> | null): Documento | null {
  if (!local) return null;

  const bruto =
    local.cpf_cnpj ?? local.documento ?? local.cnpj ?? local.cpf;

  if (typeof bruto !== "string") return null;

  const limpo = bruto.toUpperCase().replace(SO_ALFANUMERICO, "");

  // CNPJ: 14 posições, alfanuméricas a partir de 2026.
  if (limpo.length === 14) return { valor: limpo, tipo: "JURIDICA" };

  // CPF continua sempre numérico, 11 dígitos.
  if (limpo.length === 11 && /^\d{11}$/.test(limpo)) {
    return { valor: limpo, tipo: "FISICA" };
  }

  return null;
}

// Documento de uma pessoa vinda do Conta Azul, para casar por um critério
// mais forte que o nome.
function documentoDaPessoa(p: PessoaListada): string | null {
  const bruto = p.documento ?? p.cpf_cnpj ?? p.cnpj ?? p.cpf;
  if (typeof bruto !== "string") return null;

  const limpo = bruto.toUpperCase().replace(SO_ALFANUMERICO, "");
  return limpo.length >= 11 ? limpo : null;
}

const normalizar = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// Sufixos e qualificadores que não distinguem empresas: "Mercado Livre" e
// "Mercado Livre LTDA" são a mesma pessoa.
const QUALIFICADORES = new Set([
  "ltda", "me", "epp", "eireli", "sa", "mei", "holding", "filial", "matriz",
  "comercio", "comercial", "distribuidora", "distribuicao", "representacoes",
  "representacao", "industria", "industrial", "importadora", "exportadora",
  "atacado", "varejo", "e", "de", "da", "do", "das", "dos",
]);

// Nome sem qualificadores e sem o estado entre parênteses.
function nucleo(nome: string): string {
  const semParenteses = nome.replace(/\([^)]*\)/g, " ");
  const base = normalizar(semParenteses);
  const palavras = base.split(" ").filter((p) => p && !QUALIFICADORES.has(p));
  return palavras.join(" ");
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

type Candidato = { id: string; nome: string; documento: string | null };

// Casa a pessoa procurada com um candidato, do critério mais forte ao mais
// fraco. Devolve null quando há ambiguidade em vez de escolher no chute:
// escolher errado lança a venda na conta de outro cliente.
function casar(
  alvo: string,
  doc: Documento | null,
  candidatos: Candidato[],
): { achado: Candidato | null; ambiguo: boolean } {
  if (doc) {
    const porDocumento = candidatos.filter((c) => c.documento === doc.valor);
    if (porDocumento.length === 1) {
      return { achado: porDocumento[0], ambiguo: false };
    }
    if (porDocumento.length > 1) return { achado: null, ambiguo: true };
  }

  const alvoNormal = normalizar(alvo);

  const exatos = candidatos.filter((c) => normalizar(c.nome) === alvoNormal);
  if (exatos.length === 1) return { achado: exatos[0], ambiguo: false };
  if (exatos.length > 1) return { achado: null, ambiguo: true };

  const alvoNucleo = nucleo(alvo);
  if (!alvoNucleo) return { achado: null, ambiguo: false };

  const porNucleo = candidatos.filter((c) => nucleo(c.nome) === alvoNucleo);
  if (porNucleo.length === 1) return { achado: porNucleo[0], ambiguo: false };
  if (porNucleo.length > 1) return { achado: null, ambiguo: true };

  return { achado: null, ambiguo: false };
}

async function listarClientesCa(
  token: string,
  nome: string,
): Promise<Candidato[]> {
  const busca = await caListar<PessoaListada>(token, "/v1/pessoas", {
    tamanhoPagina: TAMANHO_PAGINA,
    maxPaginas: PAGINAS_BUSCA,
    params: { busca: nome, tipo_perfil: "Cliente" },
  });

  // Falha de leitura não conclui ausência: antes isso criava pessoa
  // duplicada no ERP sempre que a API recusava a consulta.
  if (!busca.ok) {
    throw new Error(
      `Falha ao consultar pessoas no Conta Azul: ${busca.erro ?? "sem detalhe"}. ` +
        `Nada foi criado — reenvie quando a API responder.`,
    );
  }

  return busca.itens
    .filter((p): p is PessoaListada & { id: string } => typeof p.id === "string")
    .map((p) => ({
      id: p.id,
      nome: String(p.nome ?? ""),
      documento: documentoDaPessoa(p),
    }));
}

type LinhaLocal = {
  id: string;
  conta_azul_id: string | null;
};

// clientes.nome não tem garantia de unicidade. Com duas linhas de mesmo nome,
// o maybeSingle() devolve erro em vez de escolher — o que bloquearia o envio.
// Aqui pegamos uma única linha, preferindo a que já tem vínculo com o ERP.
async function lerClienteLocal(nome: string): Promise<LinhaLocal | null> {
  const { data, error } = await supabaseAdmin()
    .from("clientes")
    .select("*")
    .eq("nome", nome)
    .order("conta_azul_id", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Falha ao ler a tabela clientes: ${error.message}`);
  }

  return (data as (LinhaLocal & Record<string, unknown>) | null) ?? null;
}

// Grava o vínculo local. Falha aqui não impede o envio: a venda já tem o id.
async function persistirVinculo(
  nome: string,
  idLocal: string | null,
  idCa: string,
): Promise<string | null> {
  // conta_azul_id é uuid. Um id fora desse formato derrubaria o update
  // inteiro com erro de sintaxe do Postgres.
  if (!UUID.test(idCa)) {
    return `Conta Azul devolveu um id em formato inesperado (${idCa}); vínculo local não gravado.`;
  }

  const sb = supabaseAdmin();

  const { error } = idLocal
    ? await sb.from("clientes").update({ conta_azul_id: idCa }).eq("id", idLocal)
    : await sb.from("clientes").insert({ nome, conta_azul_id: idCa });

  return error ? `Vínculo local não gravado: ${error.message}` : null;
}

// Resolve o cliente sem efeito colateral quando criar=false.
// É a mesma função usada na prévia e no envio real.
export async function resolverCliente(
  token: string,
  nome: string,
  opcoes: { criar?: boolean; persistir?: boolean } = {},
): Promise<ResultadoCliente> {
  const criar = opcoes.criar ?? false;
  const persistir = opcoes.persistir ?? criar;

  const nomeLimpo = nome.trim();

  const local = await lerClienteLocal(nomeLimpo);

  const doc = documentoDe(local as Record<string, unknown> | null);
  const tipoPadrao = doc?.tipo ?? TIPO_PADRAO;
  const idLocal = local?.id ?? null;

  if (local?.conta_azul_id) {
    return {
      nome: nomeLimpo,
      origem: "vinculo_local",
      id: local.conta_azul_id,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
    };
  }

  const candidatos = await listarClientesCa(token, nomeLimpo);
  const { achado, ambiguo } = casar(nomeLimpo, doc, candidatos);

  if (ambiguo) {
    throw new Error(
      `Mais de uma pessoa no Conta Azul corresponde a "${nomeLimpo}". ` +
        `Vincule o cliente manualmente antes de enviar — escolher no chute ` +
        `lançaria a venda na conta errada.`,
    );
  }

  if (achado) {
    const aviso = persistir
      ? ((await persistirVinculo(nomeLimpo, idLocal, achado.id)) ?? undefined)
      : undefined;

    return {
      nome: nomeLimpo,
      origem: "encontrado",
      id: achado.id,
      tipo: tipoPadrao,
      documento: doc?.valor ?? achado.documento,
      ...(aviso ? { aviso } : {}),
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
    const aviso = persistir
      ? ((await persistirVinculo(nomeLimpo, idLocal, criada.dados.id)) ??
        undefined)
      : undefined;

    return {
      nome: nomeLimpo,
      origem: "criado",
      id: criada.dados.id,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
      ...(aviso ? { aviso } : {}),
    };
  }

  // 400/409 costuma significar documento já cadastrado — outra venda do mesmo
  // cliente pode ter criado a pessoa no meio do caminho. Relê antes de desistir.
  if (criada.status === 400 || criada.status === 409) {
    const releitura = await listarClientesCa(token, nomeLimpo);
    const segunda = casar(nomeLimpo, doc, releitura);

    if (segunda.achado) {
      const aviso =
        (await persistirVinculo(nomeLimpo, idLocal, segunda.achado.id)) ??
        undefined;

      return {
        nome: nomeLimpo,
        origem: "encontrado",
        id: segunda.achado.id,
        tipo: tipoPadrao,
        documento: doc?.valor ?? segunda.achado.documento,
        ...(aviso ? { aviso } : {}),
      };
    }
  }

  const cfg = await lerConfig();

  if (cfg.id_cliente_padrao) {
    return {
      nome: nomeLimpo,
      origem: "padrao",
      id: cfg.id_cliente_padrao,
      tipo: tipoPadrao,
      documento: doc?.valor ?? null,
      aviso:
        `Falha ao criar: ${criada.erro ?? "sem detalhe"}. ` +
        `Uso o cliente padrão da configuração.`,
    };
  }

  throw new Error(
    `Cliente "${nomeLimpo}" não encontrado e não foi possível cadastrar no Conta Azul: ` +
      `${criada.erro ?? "sem detalhe"}. ` +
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