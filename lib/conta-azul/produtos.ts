import { caListar } from "./http";
import { supabaseAdmin } from "./infra";

const normalizar = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

type ProdutoCA = {
  id: string;
  nome?: string;
  codigo_sku?: string;
  sku?: string;
  codigo_ean?: string;
};

export type RelatorioCatalogo = {
  aplicar: boolean;
  totalContaAzul: number;
  vinculados: { id: string; nome: string; conta_azul_id: string; criterio: string }[];
  semMatch: { id: string; nome: string; sku: string | null }[];
  ambiguos: { produto: string; porSku: string; porNome: string }[];
  catalogo: { id: string; nome: string; sku: string }[];
};

// Vincula produtos locais aos do Conta Azul.
// Critério: SKU exato; se não houver, nome normalizado exato.
// SKU e nome apontando para produtos diferentes é conflito — não vincula.
export async function sincronizarCatalogo(
  token: string,
  aplicar = false,
  busca?: string,
): Promise<RelatorioCatalogo> {
  const sb = supabaseAdmin();

  const ca = await caListar<ProdutoCA>(token, "/v1/produto/busca", {
    tamanhoPagina: 200,
    params: { status: "ATIVO", ...(busca ? { busca } : {}) },
  });

  if (!ca.ok) throw new Error(`Falha ao listar produtos: ${ca.erro}`);

  const { data: locais, error } = await sb
    .from("produtos")
    .select("id, nome, sku, conta_azul_id");

  if (error) throw new Error(error.message);

  const porSku = new Map<string, ProdutoCA>();
  const porNome = new Map<string, ProdutoCA>();

  for (const p of ca.itens) {
    const sku = String(p.codigo_sku ?? p.sku ?? "").trim().toLowerCase();
    if (sku) porSku.set(sku, p);
    if (p.nome) porNome.set(normalizar(p.nome), p);
  }

  const relatorio: RelatorioCatalogo = {
    aplicar,
    totalContaAzul: ca.itens.length,
    vinculados: [],
    semMatch: [],
    ambiguos: [],
    catalogo: ca.itens.map((p) => ({
      id: p.id,
      nome: String(p.nome ?? ""),
      sku: String(p.codigo_sku ?? p.sku ?? ""),
    })),
  };

  for (const local of locais ?? []) {
    if (local.conta_azul_id) continue;

    const sku = String(local.sku ?? "").trim().toLowerCase();
    const porSkuHit = sku ? porSku.get(sku) : undefined;
    const porNomeHit = porNome.get(normalizar(String(local.nome)));

    if (porSkuHit && porNomeHit && porSkuHit.id !== porNomeHit.id) {
      relatorio.ambiguos.push({
        produto: String(local.nome),
        porSku: String(porSkuHit.nome ?? porSkuHit.id),
        porNome: String(porNomeHit.nome ?? porNomeHit.id),
      });
      continue;
    }

    const alvo = porSkuHit ?? porNomeHit;

    if (!alvo) {
      relatorio.semMatch.push({
        id: local.id,
        nome: String(local.nome),
        sku: local.sku ?? null,
      });
      continue;
    }

    if (aplicar) {
      const { error: errUp } = await sb
        .from("produtos")
        .update({ conta_azul_id: alvo.id })
        .eq("id", local.id);

      if (errUp) {
        relatorio.semMatch.push({
          id: local.id,
          nome: `${local.nome} (erro: ${errUp.message})`,
          sku: local.sku ?? null,
        });
        continue;
      }
    }

    relatorio.vinculados.push({
      id: local.id,
      nome: String(local.nome),
      conta_azul_id: alvo.id,
      criterio: porSkuHit ? "sku" : "nome",
    });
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

  for (const v of vinculos) {
    if (!v?.produto_id || !v?.conta_azul_id) continue;

    const { error } = await sb
      .from("produtos")
      .update({ conta_azul_id: v.conta_azul_id })
      .eq("id", v.produto_id);

    if (error) falhas.push({ produto_id: v.produto_id, erro: error.message });
    else aplicados.push(v.produto_id);
  }

  return { aplicados, falhas };
}