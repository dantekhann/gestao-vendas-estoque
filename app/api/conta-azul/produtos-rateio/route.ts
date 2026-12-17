import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { caListar, mensagemDeErro } from "@/lib/conta-azul/http";
import { opcoesDe, type OpcaoCA } from "@/lib/conta-azul/tipos";

const MAX_ATUALIZACOES = 200;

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
  const util =
    primeiraEhCodigo && partes.length > 1 ? partes.slice(1) : partes;

  return util.join(" - ").trim();
}

// Compara sem depender de parênteses, hífens ou ordem de palavras.
// "Yerba Bolado (Display)" casa com "Display Yerba Bolado".
function chaveDeBusca(nome: string): string {
  return nomeDaCategoria(nome)
    .replace(/[()]/g, " ")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type ProdutoRateio = {
  id: string;
  nome: string;
  sku: string | null;
  conta_azul_id: string | null;
  conta_azul_categoria_id: string | null;
  conta_azul_centro_custo_id: string | null;
};

async function carregarOpcoesCa(token: string) {
  const [categorias, centros] = await Promise.all([
    caListar<OpcaoCA>(token, "/v1/financeiro/categorias", {
      params: { tipo: "RECEITA" },
    }),
    caListar<OpcaoCA>(token, "/v1/financeiro/centros-de-custo", {
      params: { status: "ATIVO" },
    }),
  ]);

  return { categorias, centros };
}

export async function GET() {
  if (!(await usuarioAtual())) {
    return NextResponse.json(NAO_AUTENTICADO, { status: 401 });
  }

  try {
    const token = await obterAccessToken();
    const sb = supabaseAdmin();

    const [{ categorias, centros }, produtos] = await Promise.all([
      carregarOpcoesCa(token),
      // Lista de colunas numa única string literal: concatenar faz o
      // supabase-js devolver GenericStringError em vez das linhas.
      sb
        .from("produtos")
        .select(
          "id, nome, sku, conta_azul_id, conta_azul_categoria_id, conta_azul_centro_custo_id",
        )
        .order("nome", { ascending: true }),
    ]);

    if (produtos.error) throw new Error(produtos.error.message);

    const lista = (produtos.data ?? []) as unknown as ProdutoRateio[];

    return NextResponse.json({
      categorias: opcoesDe(categorias.itens),
      centros: opcoesDe(centros.itens),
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

      const token = await obterAccessToken();
      const [{ categorias }, produtos] = await Promise.all([
        carregarOpcoesCa(token),
        sb
          .from("produtos")
          .select("id, nome, sku, conta_azul_categoria_id")
          .order("nome", { ascending: true }),
      ]);

      if (!categorias.ok) throw new Error(`Categorias: ${categorias.erro}`);
      if (produtos.error) throw new Error(produtos.error.message);

      // Lista por chave: duas categorias com o mesmo nome depois de remover o
      // código do plano de contas não podem se sobrescrever. Com um Map
      // simples, o produto recebia a última da lista sem qualquer aviso.
      const porChave = new Map<string, OpcaoCA[]>();
      for (const c of categorias.itens) {
        const nome = String(c.nome ?? "");
        if (!c.id || !nome) continue;

        const chave = chaveDeBusca(nome);
        if (!chave) continue;

        const atual = porChave.get(chave);
        if (atual) atual.push(c);
        else porChave.set(chave, [c]);
      }

      // Só devolve quando existir exatamente um candidato. Categoria ambígua
      // vai para "sem correspondência" e o usuário corrige à mão.
      const unica = (lista: OpcaoCA[] | undefined) =>
        lista && lista.length === 1 ? lista[0] : undefined;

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

        const nomeProduto = String(p.nome ?? "");
        const produtoChave = chaveDeBusca(nomeProduto);

        // 1) chave idêntica
        let alvo = unica(porChave.get(produtoChave));

        // 2) chave da categoria contida no nome do produto.
        //    O piso de 5 caracteres evita que uma sigla case com meio catálogo.
        if (!alvo && produtoChave) {
          for (const [chave, lista] of porChave) {
            if (chave.length >= 5 && produtoChave.includes(chave)) {
              alvo = unica(lista);
              if (alvo) break;
            }
          }
        }

        // 3) nome do produto contido na chave da categoria.
        if (!alvo && produtoChave.length >= 5) {
          for (const [chave, lista] of porChave) {
            if (chave.includes(produtoChave)) {
              alvo = unica(lista);
              if (alvo) break;
            }
          }
        }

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

      const falhas: { produto_id: string; erro: string }[] = [];
      const aplicados: string[] = [];

      if (aplicar && casados.length > 0) {
        for (const c of casados) {
          const { error } = await sb
            .from("produtos")
            .update({ conta_azul_categoria_id: c.categoria_id })
            .eq("id", c.produto_id);

          if (error) falhas.push({ produto_id: c.produto_id, erro: error.message });
          else aplicados.push(c.produto_id);
        }
      }

      // "totalCasados" reflete o que realmente foi gravado quando aplicar=true.
      // Sem isso, a tela somava as falhas como sucesso.
      const comFalha = new Set(falhas.map((f) => f.produto_id));
      const gravados = aplicar
        ? casados.filter((c) => !comFalha.has(c.produto_id))
        : casados;

      return NextResponse.json({
        aplicar,
        casados: gravados,
        semMatch,
        totalCasados: gravados.length,
        totalSemMatch: semMatch.length,
        totalCorrespondencias: casados.length,
        falhas,
      });
    }

    // Gravação manual em lote
    const bruto = Array.isArray(corpo.atualizacoes) ? corpo.atualizacoes : [];
    const atualizacoes = bruto.slice(0, MAX_ATUALIZACOES);

    const aplicados: string[] = [];
    const falhas: { produto_id: string; erro: string }[] = [];

    for (const a of atualizacoes) {
      if (!a?.produto_id) continue;

      const { error } = await sb
        .from("produtos")
        .update({
          // "" do select significa "sem categoria/centro", não string vazia
          // numa coluna uuid.
          conta_azul_categoria_id: a.categoria_id || null,
          conta_azul_centro_custo_id: a.centro_id || null,
        })
        .eq("id", a.produto_id);

      if (error) falhas.push({ produto_id: a.produto_id, erro: error.message });
      else aplicados.push(a.produto_id);
    }

    return NextResponse.json({
      aplicados,
      falhas,
      ignorados: Math.max(0, bruto.length - atualizacoes.length),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao salvar o rateio de produtos.") },
      { status: 422 },
    );
  }
}