import { NextResponse } from "next/server";
import {
  usuarioAtual,
  supabaseAdmin,
  NAO_AUTENTICADO,
} from "@/lib/conta-azul/infra";
import { obterAccessToken } from "@/lib/conta-azul/token";
import { caListar, mensagemDeErro } from "@/lib/conta-azul/http";
import { opcoesDe, type OpcaoCA } from "@/lib/conta-azul/tipos";
import {
  ehUuid,
  idDoCentro,
  regraDoSku,
  skusSemRegra,
} from "@/lib/conta-azul/mapeamento";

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
        // Só UUID válido conta: a coluna é `text` e já teve placeholder
        // gravado (<uuid_atacado>), que é truthy mas não é categoria.
        comCategoria: lista.filter((p) => ehUuid(p.conta_azul_categoria_id)).length,
        semCategoria: lista.filter((p) => !ehUuid(p.conta_azul_categoria_id)).length,
        semVinculo: lista.filter((p) => !p.conta_azul_id).length,
        // SKUs sem regra no mapeamento: são os que caem na categoria padrão.
        semRegraSku: skusSemRegra(lista.map((p) => p.sku)).length,
      },
      skusSemRegra: skusSemRegra(lista.map((p) => p.sku)),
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

    /* ---------------------------------------------------------------- */
    /* Preenchimento automático                                         */
    /* ---------------------------------------------------------------- */
    if (corpo.acao === "auto") {
      const aplicar = Boolean(corpo.aplicar);

      const token = await obterAccessToken();
      const [{ categorias, centros }, produtos] = await Promise.all([
        carregarOpcoesCa(token),
        sb
          .from("produtos")
          .select(
            "id, nome, sku, conta_azul_categoria_id, conta_azul_centro_custo_id",
          )
          .order("nome", { ascending: true }),
      ]);

      if (!categorias.ok) throw new Error(`Categorias: ${categorias.erro}`);
      if (produtos.error) throw new Error(produtos.error.message);

      const listaProdutos = (produtos.data ?? []) as unknown as ProdutoRateio[];
      const centrosOk = centros.ok;

      // Lista por chave: duas categorias com o mesmo nome depois de remover o
      // código do plano de contas não podem se sobrescrever.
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

      /**
       * Candidatos para um produto. O piso de 5 caracteres evita que uma
       * sigla case com meio catálogo. Todos os candidatos são reunidos antes
       * de escolher: o primeiro `for` que casar não vence mais.
       */
      function candidatos(produtoChave: string): OpcaoCA[] {
        const porId = new Map<string, OpcaoCA>();

        const juntar = (lista: OpcaoCA[] | undefined) => {
          for (const o of lista ?? []) {
            if (o.id) porId.set(String(o.id), o);
          }
        };

        if (produtoChave) {
          for (const [chave, lista] of porChave) {
            if (chave.length >= 5 && produtoChave.includes(chave)) juntar(lista);
          }
        }

        if (produtoChave.length >= 5) {
          for (const [chave, lista] of porChave) {
            if (chave.includes(produtoChave)) juntar(lista);
          }
        }

        return [...porId.values()];
      }

      const casados: {
        produto_id: string;
        nome: string;
        categoria_id: string;
        categoria: string;
        centro_id: string | null;
        centro: string | null;
        motivo: "identico" | "aproximado";
      }[] = [];

      const ambiguos: {
        produto_id: string;
        nome: string;
        sku: string | null;
        candidatos: string[];
      }[] = [];

      const semMatch: {
        produto_id: string;
        nome: string;
        sku: string | null;
      }[] = [];

      for (const p of listaProdutos) {
        // Já tem categoria VÁLIDA: não é trabalho do auto.
        // O centro desses é tratado no bloco soCentro, mais abaixo.
        if (ehUuid(p.conta_azul_categoria_id)) continue;

        const nomeProduto = String(p.nome ?? "");
        const produtoChave = chaveDeBusca(nomeProduto);

        // 1) chave idêntica tem precedência e só é aceita se for única.
        const exatos = porChave.get(produtoChave) ?? [];
        let alvo: OpcaoCA | undefined;
        let motivo: "identico" | "aproximado" = "identico";

        if (exatos.length === 1) {
          alvo = exatos[0];
        } else if (exatos.length > 1) {
          ambiguos.push({
            produto_id: p.id,
            nome: nomeProduto,
            sku: p.sku ?? null,
            candidatos: exatos.map((c) => String(c.nome ?? c.id)),
          });
          continue;
        } else {
          // 2 e 3) correspondência aproximada: só vale se sobrar UMA.
          const cands = candidatos(produtoChave);
          if (cands.length === 1) {
            alvo = cands[0];
            motivo = "aproximado";
          } else if (cands.length > 1) {
            ambiguos.push({
              produto_id: p.id,
              nome: nomeProduto,
              sku: p.sku ?? null,
              candidatos: cands.map((c) => String(c.nome ?? c.id)),
            });
            continue;
          }
        }

        if (!alvo?.id) {
          semMatch.push({
            produto_id: p.id,
            nome: nomeProduto,
            sku: p.sku ?? null,
          });
          continue;
        }

        // Centro pelo SKU: a regra aponta para chave semântica ("atacado") e
        // o id sai do plano de centros do ERP. Sem a regra, fica null e o
        // produto cai no centro padrão da config — visível, não adivinhado.
        const regra = regraDoSku(p.sku);
        const centroId =
          regra && centrosOk ? idDoCentro(regra.centro, centros.itens) : null;

        casados.push({
          produto_id: p.id,
          nome: nomeProduto,
          categoria_id: String(alvo.id),
          categoria: String(alvo.nome ?? alvo.id),
          centro_id: centroId,
          centro: centroId
            ? String(
                centros.itens.find((c) => String(c.id) === centroId)?.nome ?? "",
              ) || null
            : null,
          motivo,
        });
      }

      /* -------------------------------------------------------------- */
      /* Produtos que já têm categoria e só falta o centro               */
      /* -------------------------------------------------------------- */
      const soCentro: {
        produto_id: string;
        nome: string;
        sku: string;
        centro_id: string;
      }[] = [];

      if (centrosOk) {
        for (const p of listaProdutos) {
          if (!ehUuid(p.conta_azul_categoria_id)) continue;
          if (ehUuid(p.conta_azul_centro_custo_id)) continue;

          const regra = regraDoSku(p.sku);
          if (!regra) continue;

          const centroId = idDoCentro(regra.centro, centros.itens);
          if (!centroId) continue;

          soCentro.push({
            produto_id: p.id,
            nome: String(p.nome ?? ""),
            sku: String(p.sku ?? ""),
            centro_id: centroId,
          });
        }
      }

      const falhas: { produto_id: string; erro: string }[] = [];
      const aplicados: string[] = [];
      const centrosAplicados: string[] = [];

      if (aplicar) {
        for (const c of casados) {
          // A coluna é `text`: sem validar aqui, um id inválido grava e só
          // explode no POST do título.
          if (!ehUuid(c.categoria_id)) {
            falhas.push({
              produto_id: c.produto_id,
              erro: `Categoria inválida para ${c.nome}: ${c.categoria_id}`,
            });
            continue;
          }

          const patch: Record<string, string> = {
            conta_azul_categoria_id: c.categoria_id,
          };
          if (c.centro_id && ehUuid(c.centro_id)) {
            patch.conta_azul_centro_custo_id = c.centro_id;
          }

          const { error } = await sb
            .from("produtos")
            .update(patch)
            .eq("id", c.produto_id);

          if (error) falhas.push({ produto_id: c.produto_id, erro: error.message });
          else aplicados.push(c.produto_id);
        }

        for (const s of soCentro) {
          if (!ehUuid(s.centro_id)) continue;

          const { error } = await sb
            .from("produtos")
            .update({ conta_azul_centro_custo_id: s.centro_id })
            .eq("id", s.produto_id);

          if (error) falhas.push({ produto_id: s.produto_id, erro: error.message });
          else centrosAplicados.push(s.produto_id);
        }
      }

      // "totalCasados" reflete o que realmente foi gravado quando aplicar=true.
      const comFalha = new Set(falhas.map((f) => f.produto_id));
      const gravados = aplicar
        ? casados.filter((c) => !comFalha.has(c.produto_id))
        : casados;

      const avisos: string[] = [];
      if (!centrosOk) {
        avisos.push(
          `Centros de custo não listados (${centros.erro}): o preenchimento ` +
            `automático gravou só a categoria.`,
        );
      }
      if (ambiguos.length > 0) {
        avisos.push(
          `${ambiguos.length} produto(s) com mais de uma categoria candidata: ` +
            `corrija à mão na lista.`,
        );
      }

      return NextResponse.json({
        aplicar,
        casados: gravados,
        semMatch,
        ambiguos,
        soCentro: aplicar
          ? soCentro.filter((s) => !comFalha.has(s.produto_id))
          : soCentro,
        totalCasados: gravados.length,
        totalSemMatch: semMatch.length,
        totalAmbiguos: ambiguos.length,
        totalSoCentro: soCentro.length,
        totalCorrespondencias: casados.length,
        aplicados,
        centrosAplicados,
        falhas,
        avisos,
      });
    }

    /* ---------------------------------------------------------------- */
    /* Gravação manual em lote                                          */
    /* ---------------------------------------------------------------- */
    const bruto = Array.isArray(corpo.atualizacoes) ? corpo.atualizacoes : [];
    const atualizacoes = bruto.slice(0, MAX_ATUALIZACOES);

    const aplicados: string[] = [];
    const falhas: { produto_id: string; erro: string }[] = [];
    const invalidos: { produto_id: string; campo: string; valor: unknown }[] = [];

    for (const a of atualizacoes) {
      if (!a?.produto_id) continue;

      // "" do select significa "sem categoria/centro". Qualquer outra coisa
      // precisa ser UUID — a coluna é `text` e aceita lixo sem reclamar.
      const categoriaId = a.categoria_id || null;
      const centroId = a.centro_id || null;

      if (categoriaId !== null && !ehUuid(categoriaId)) {
        invalidos.push({
          produto_id: a.produto_id,
          campo: "categoria_id",
          valor: a.categoria_id,
        });
        continue;
      }

      if (centroId !== null && !ehUuid(centroId)) {
        invalidos.push({
          produto_id: a.produto_id,
          campo: "centro_id",
          valor: a.centro_id,
        });
        continue;
      }

      const { error } = await sb
        .from("produtos")
        .update({
          conta_azul_categoria_id: categoriaId,
          conta_azul_centro_custo_id: centroId,
        })
        .eq("id", a.produto_id);

      if (error) falhas.push({ produto_id: a.produto_id, erro: error.message });
      else aplicados.push(a.produto_id);
    }

    return NextResponse.json({
      aplicados,
      falhas,
      invalidos,
      ignorados: Math.max(0, bruto.length - atualizacoes.length),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { erro: mensagemDeErro(e, "Falha ao salvar o rateio de produtos.") },
      { status: 422 },
    );
  }
}