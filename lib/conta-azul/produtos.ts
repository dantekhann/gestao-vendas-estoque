import { caListar } from "./http";
import { supabaseAdmin } from "./infra";

// Remove acento, caixa e pontuação. "Yerba 30g (Caixa)" vira "yerba 30g caixa".
const normalizar = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// conta_azul_id é uuid no Postgres: gravar fora do formato derruba o update.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Quantos vínculos gravar em paralelo. Sequencial puro leva 200 round-trips.
const LOTE_ESCRITA = 10;

// Teto do catálogo devolvido ao painel. Acima disso o JSON fica pesado demais
// para o navegador e o <select> de vínculo manual congela.
const MAX_CATALOGO = 2000;

type ProdutoCA = {
  id?: string;
  nome?: string;
  codigo_sku?: string;
  sku?: string;
  codigo_ean?: string;
};

export type RelatorioCatalogo = {
  aplicar: boolean;
  totalContaAzul: number;
  vinculados: {
    id: string;
    nome: string;
    conta_azul_id: string;
    criterio: "sku" | "nome";
  }[];
  semMatch: { id: string; nome: string; sku: string | null }[];
  ambiguos: {
    produto: string;
    porSku: string;
    porNome: string;
    motivo: string;
  }[];
  catalogo: { id: string; nome: string; sku: string }[];
  catalogoTruncado: boolean;
  erros: { produto_id: string; nome: string; erro: string }[];
};

async function emLotes<T>(
  itens: T[],
  tamanho: number,
  fn: (item: T) => Promise<void>,
) {
  for (let i = 0; i < itens.length; i += tamanho) {
    await Promise.all(itens.slice(i, i + tamanho).map(fn));
  }
}

function skuDe(p: ProdutoCA): string {
  return String(p.codigo_sku ?? p.sku ?? "").trim().toLowerCase();
}

// Agrupa por chave preservando TODOS os candidatos. Com um Map simples, dois
// produtos de mesmo nome no ERP se sobrescrevem e o vínculo vai para o errado.
function agrupar<T>(
  itens: T[],
  chaveDe: (item: T) => string,
): Map<string, T[]> {
  const mapa = new Map<string, T[]>();

  for (const item of itens) {
    const chave = chaveDe(item);
    if (!chave) continue;

    const atual = mapa.get(chave);
    if (atual) atual.push(item);
    else mapa.set(chave, [item]);
  }

  return mapa;
}

function textoDosCandidatos(lista: ProdutoCA[]): string {
  return lista.map((p) => String(p.nome ?? p.id ?? "?")).join(", ");
}

// Vincula produtos locais aos do Conta Azul.
// Critério: SKU exato; se não houver, nome normalizado exato.
// Qualquer ambiguidade — SKU ou nome com mais de um candidato, ou os dois
// critérios apontando para produtos diferentes — recusa o vínculo.
export async function sincronizarCatalogo(
  token: string,
  aplicar = false,
  busca?: string,
): Promise<RelatorioCatalogo> {
  const sb = supabaseAdmin();
  const termo = busca?.trim() || undefined;

  const ca = await caListar<ProdutoCA>(token, "/v1/produto/busca", {
    tamanhoPagina: 200,
    params: { status: "ATIVO", ...(termo ? { busca: termo } : {}) },
  });

  if (!ca.ok) throw new Error(`Falha ao listar produtos: ${ca.erro}`);

  const remotos = ca.itens.filter(
    (p): p is ProdutoCA & { id: string } => typeof p.id === "string",
  );

  const { data: locais, error } = await sb
    .from("produtos")
    .select("id, nome, sku, conta_azul_id");

  if (error) throw new Error(error.message);

  const porSku = agrupar(remotos, skuDe);
  const porNome = agrupar(remotos, (p) => normalizar(String(p.nome ?? "")));

  const relatorio: RelatorioCatalogo = {
    aplicar,
    totalContaAzul: remotos.length,
    vinculados: [],
    semMatch: [],
    ambiguos: [],
    catalogo: remotos.slice(0, MAX_CATALOGO).map((p) => ({
      id: p.id,
      nome: String(p.nome ?? ""),
      sku: skuDe(p),
    })),
    catalogoTruncado: remotos.length > MAX_CATALOGO,
    erros: [],
  };

  const termoNormal = termo ? normalizar(termo) : null;

  for (const local of locais ?? []) {
    if (local.conta_azul_id) continue;

    const nomeLocal = String(local.nome ?? "");

    // Com busca ativa, o catálogo remoto já vem filtrado. Sem filtrar o local
    // também, todo produto fora do termo virava "sem correspondência".
    if (termoNormal) {
      const alvo =
        normalizar(nomeLocal) + " " + String(local.sku ?? "").toLowerCase();
      if (!alvo.includes(termoNormal)) continue;
    }

    const sku = String(local.sku ?? "").trim().toLowerCase();
    const porSkuHit = sku ? porSku.get(sku) ?? [] : [];
    const porNomeHit = porNome.get(normalizar(nomeLocal)) ?? [];

    if (porSkuHit.length > 1) {
      relatorio.ambiguos.push({
        produto: nomeLocal,
        porSku: textoDosCandidatos(porSkuHit),
        porNome: textoDosCandidatos(porNomeHit),
        motivo: `SKU ${sku} existe em ${porSkuHit.length} produtos do Conta Azul`,
      });
      continue;
    }

    if (porNomeHit.length > 1) {
      relatorio.ambiguos.push({
        produto: nomeLocal,
        porSku: textoDosCandidatos(porSkuHit),
        porNome: textoDosCandidatos(porNomeHit),
        motivo: `nome repetido em ${porNomeHit.length} produtos do Conta Azul`,
      });
      continue;
    }

    const porSkuUm = porSkuHit[0] ?? null;
    const porNomeUm = porNomeHit[0] ?? null;

    if (porSkuUm && porNomeUm && porSkuUm.id !== porNomeUm.id) {
      relatorio.ambiguos.push({
        produto: nomeLocal,
        porSku: String(porSkuUm.nome ?? porSkuUm.id),
        porNome: String(porNomeUm.nome ?? porNomeUm.id),
        motivo: "SKU e nome apontam para produtos diferentes",
      });
      continue;
    }

    const alvo = porSkuUm ?? porNomeUm;

    if (!alvo?.id) {
      relatorio.semMatch.push({
        id: local.id,
        nome: nomeLocal,
        sku: local.sku ?? null,
      });
      continue;
    }

    relatorio.vinculados.push({
      id: local.id,
      nome: nomeLocal,
      conta_azul_id: alvo.id,
      criterio: porSkuUm ? "sku" : "nome",
    });
  }

  // Falha de update ia para dentro de "semMatch", contaminando a contagem e
  // escondendo o produto real que não casou.
  if (aplicar) {
    await emLotes(relatorio.vinculados, LOTE_ESCRITA, async (v) => {
      if (!UUID.test(v.conta_azul_id)) {
        relatorio.erros.push({
          produto_id: v.id,
          nome: v.nome,
          erro: `Conta Azul devolveu um id fora do formato uuid (${v.conta_azul_id}).`,
        });
        return;
      }

      const { error: errUp } = await sb
        .from("produtos")
        .update({ conta_azul_id: v.conta_azul_id })
        .eq("id", v.id);

      if (errUp) {
        relatorio.erros.push({
          produto_id: v.id,
          nome: v.nome,
          erro: errUp.message,
        });
      }
    });

    // Só é vinculado o que realmente foi gravado. Sem isso, a tela soma as
    // falhas como sucesso e a venda falha depois por produto sem vínculo.
    const comFalha = new Set(relatorio.erros.map((e) => e.produto_id));
    relatorio.vinculados = relatorio.vinculados.filter(
      (v) => !comFalha.has(v.id),
    );
  }

  return relatorio;
}

// Vínculo manual escolhido no painel.
export async function aplicarVinculosManuais(
  vinculos: { produto_id: string; conta_azul_id: string }[],
) {
  const sb = supabaseAdmin();
  const aplicados: string[] = [];
  const falhas: { produto_id: string; erro: string }[] = [];

  // O painel pode mandar o mesmo produto duas vezes se o usuário mexer
  // enquanto a lista carrega. O último valor vence.
  const unicos = new Map<string, string>();
  for (const v of vinculos) {
    if (!v?.produto_id || !v?.conta_azul_id) continue;
    unicos.set(v.produto_id, v.conta_azul_id);
  }

  await emLotes(
    [...unicos.entries()],
    LOTE_ESCRITA,
    async ([produtoId, idCa]) => {
      if (!UUID.test(idCa)) {
        falhas.push({
          produto_id: produtoId,
          erro: `id do Conta Azul fora do formato uuid (${idCa}).`,
        });
        return;
      }

      const { error } = await sb
        .from("produtos")
        .update({ conta_azul_id: idCa })
        .eq("id", produtoId);

      if (error) falhas.push({ produto_id: produtoId, erro: error.message });
      else aplicados.push(produtoId);
    },
  );

  return { aplicados, falhas };
}