import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { caListar, mensagemDeErro } from "@/lib/conta-azul/http";
import { opcoesDe, type OpcaoCA } from "@/lib/conta-azul/tipos";

const normalizar = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    // Uniformiza hífen, en dash, em dash e meia-risca num só caractere.
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// Remove o prefixo do plano de contas: "3.01.02.01 - Yerba 30g (Caixa)"
// vira "yerba 30g (caixa)". Nome que não começa com código fica inteiro.
function nomeDaCategoria(nome: string): string {
  const normalizado = normalizar(nome);
  const partes = normalizado.split(/\s*-\s*/);

  const primeiraEhCodigo = /^\d[\d.]*$/.test(partes[0] ?? "");
  const util = primeiraEhCodigo && partes.length > 1 ? partes.slice(1) : partes;

  return util.join(" - ").trim();
}

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const token = await obterAccessToken();
    const sb = supabaseAdmin();

    const [categorias, centros, contas, produtos] = await Promise.all([
      caListar<OpcaoCA>(token, "/v1/financeiro/categorias", {
        params: { tipo: "RECEITA" },
      }),
      caListar<OpcaoCA>(token, "/v1/financeiro/centros-de-custo", {
        params: { status: "ATIVO" },
      }),
      // Contas bancárias, cartões e caixinhas. Sem esta chamada o select
      // CONTA FINANCEIRA abre vazio e o envio fica bloqueado.
      caListar<OpcaoCA>(token, "/v1/financeiro/contas-financeiras", {
        params: { apenas_ativo: "true", mostrar_caixinha: "true" },
      }),
      sb
        .from("produtos")
        .select(
          "id, nome, sku, conta_azul_id, conta_azul_categoria_id, conta_azul_centro_custo_id",
        )
        .order("nome", { ascending: true }),
    ]);

    if (produtos.error) throw new Error(produtos.error.message);

    const lista = produtos.data ?? [];

    return NextResponse.json({
      categorias: opcoesDe(categorias.itens),
      centros: opcoesDe(centros.itens),
      contas: opcoesDe(contas.itens),
      produtos: lista,
      resumo: {
        total: lista.length,
        comCategoria: lista.filter((p) => p.conta_azul_categoria_id).length,
        semCategoria: lista.filter((p) => !p.conta_azul_categoria_id).length,
        semVinculo: lista.filter((p) => !p.conta_azul_id).length,
      },
      avisos: [
        categorias.ok ? null : `Categorias: ${categorias.erro}`,
        centros.ok ? null : `Centros de custo: ${centros.erro}`,
        contas.ok ? null : `Contas financeiras: ${contas.erro}`,
      ].filter(Boolean),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao carregar o rateio de produtos.") },
      { status: 422 },
    );
  }
}

export async function POST(request: Request) {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const corpo = await request.json();
    const sb = supabaseAdmin();

    // Preenchimento automático: casa o nome do produto com o nome da categoria.
    if (corpo.acao === "auto") {
      const aplicar = Boolean(corpo.aplicar);

      const [categorias, produtos] = await Promise.all([
        obterAccessToken().then((token) =>
          caListar<OpcaoCA>(token, "/v1/financeiro/categorias", {
            params: { tipo: "RECEITA" },
          }),
        ),
        sb
          .from("produtos")
          .select("id, nome, sku, conta_azul_categoria_id")
          .order("nome", { ascending: true }),
      ]);

      if (!categorias.ok) throw new Error(`Categorias: ${categorias.erro}`);
      if (produtos.error) throw new Error(produtos.error.message);

      const porNome = new Map<string, OpcaoCA>();
      for (const c of categorias.itens) {
        const nome = String(c.nome ?? "");
        if (c.id && nome) porNome.set(normalizar(nome), c);
      }

      const casados: {
        produto_id: string;
        nome: string;
        categoria_id: string;
        categoria: string;
      }[] = [];
      const semMatch: {
        produto_id: string;
        nome: string;
        sku: string | null;
      }[] = [];

      for (const p of produtos.data ?? []) {
        if (p.conta_azul_categoria_id) continue;

        const nomeProduto = String(p.nome);
        const produtoNormalizado = normalizar(nomeProduto);

        // 1) nome idêntico; 2) nome da categoria contido no nome do produto.
        // O piso de 4 caracteres evita que uma sigla case com meio catálogo.
        const alvo =
          porNome.get(produtoNormalizado) ??
          [...porNome.entries()].find(([chave]) => {
            const trecho = nomeDaCategoria(chave);
            return trecho.length >= 4 && produtoNormalizado.includes(trecho);
          })?.[1];

        if (alvo?.id) {
          casados.push({
            produto_id: p.id,
            nome: nomeProduto,
            categoria_id: alvo.id,
            categoria: String(alvo.nome ?? alvo.id),
          });
        } else {
          semMatch.push({
            produto_id: p.id,
            nome: nomeProduto,
            sku: p.sku ?? null,
          });
        }
      }

      if (aplicar && casados.length > 0) {
        for (const c of casados) {
          await sb
            .from("produtos")
            .update({ conta_azul_categoria_id: c.categoria_id })
            .eq("id", c.produto_id);
        }
      }

      return NextResponse.json({
        aplicar,
        casados,
        semMatch,
        totalCasados: casados.length,
        totalSemMatch: semMatch.length,
      });
    }

    // Gravação manual em lote
    const atualizacoes = Array.isArray(corpo.atualizacoes)
      ? corpo.atualizacoes.slice(0, 200)
      : [];

    const aplicados: string[] = [];
    const falhas: { produto_id: string; erro: string }[] = [];

    for (const a of atualizacoes) {
      if (!a?.produto_id) continue;

      const { error } = await sb
        .from("produtos")
        .update({
          conta_azul_categoria_id: a.categoria_id || null,
          conta_azul_centro_custo_id: a.centro_id || null,
        })
        .eq("id", a.produto_id);

      if (error) falhas.push({ produto_id: a.produto_id, erro: error.message });
      else aplicados.push(a.produto_id);
    }

    return NextResponse.json({ aplicados, falhas });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao salvar o rateio de produtos.") },
      { status: 422 },
    );
  }
}
