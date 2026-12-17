"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

type Opcao = { id: string; nome: string };

type Produto = {
  id: string;
  nome: string;
  sku: string | null;
  conta_azul_id: string | null;
  conta_azul_categoria_id: string | null;
  conta_azul_centro_custo_id: string | null;
};

type Resumo = {
  total: number;
  comCategoria: number;
  semCategoria: number;
  semVinculo: number;
};

type Rascunho = { categoria_id: string; centro_id: string };

export default function RateioProdutos() {
  const [produtos, setProdutos] = useState<Produto[]>([]);
  const [categorias, setCategorias] = useState<Opcao[]>([]);
  const [centros, setCentros] = useState<Opcao[]>([]);
  const [resumo, setResumo] = useState<Resumo | null>(null);
  const [rascunho, setRascunho] = useState<Record<string, Rascunho>>({});
  const [busca, setBusca] = useState("");
  const [carregando, setCarregando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [mensagem, setMensagem] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    setCarregando(true);
    setMensagem(null);

    try {
      const res = await fetch("/api/conta-azul/produtos-rateio", {
        cache: "no-store",
      });
      const dados = await res.json();

      if (!res.ok) throw new Error(dados.erro ?? "Falha ao carregar.");

      setProdutos(dados.produtos ?? []);
      setCategorias(dados.categorias ?? []);
      setCentros(dados.centros ?? []);
      setResumo(dados.resumo ?? null);
      setRascunho({});

      if (dados.avisos?.length) setMensagem(dados.avisos.join(" • "));
    } catch (e) {
      setMensagem(e instanceof Error ? e.message : "Falha ao carregar.");
    } finally {
      setCarregando(false);
    }
  }, []);

  useEffect(() => {
    void carregar();
  }, [carregar]);

  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    if (!termo) return produtos;
    return produtos.filter(
      (p) =>
        p.nome.toLowerCase().includes(termo) ||
        (p.sku ?? "").toLowerCase().includes(termo),
    );
  }, [produtos, busca]);

  const alterar = (id: string, campo: keyof Rascunho, valor: string) => {
    setRascunho((atual) => ({
      ...atual,
      [id]: {
        categoria_id: atual[id]?.categoria_id ?? "",
        centro_id: atual[id]?.centro_id ?? "",
        ...{ [campo]: valor },
      },
    }));
  };

  const pendentes = Object.keys(rascunho).filter((id) => {
    const r = rascunho[id];
    const p = produtos.find((x) => x.id === id);
    if (!p) return false;
    return (
      (r.categoria_id || "") !== (p.conta_azul_categoria_id ?? "") ||
      (r.centro_id || "") !== (p.conta_azul_centro_custo_id ?? "")
    );
  });

  const salvar = async () => {
    if (pendentes.length === 0) return;

    setSalvando(true);
    setMensagem(null);

    try {
      const atualizacoes = pendentes.map((id) => ({
        produto_id: id,
        categoria_id: rascunho[id].categoria_id || null,
        centro_id: rascunho[id].centro_id || null,
      }));

      const res = await fetch("/api/conta-azul/produtos-rateio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ atualizacoes }),
      });
      const dados = await res.json();

      if (!res.ok) throw new Error(dados.erro ?? "Falha ao salvar.");

      setMensagem(
        `${dados.aplicados?.length ?? 0} produto(s) atualizado(s).` +
          (dados.falhas?.length ? ` ${dados.falhas.length} falha(s).` : ""),
      );

      await carregar();
    } catch (e) {
      setMensagem(e instanceof Error ? e.message : "Falha ao salvar.");
    } finally {
      setSalvando(false);
    }
  };

  const preencherPorNome = async (aplicar: boolean) => {
    setSalvando(true);
    setMensagem(null);

    try {
      const res = await fetch("/api/conta-azul/produtos-rateio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acao: "auto", aplicar }),
      });
      const dados = await res.json();

      if (!res.ok) throw new Error(dados.erro ?? "Falha ao comparar.");

      setMensagem(
        aplicar
          ? `${dados.totalCasados} produto(s) vinculados por nome. ${dados.totalSemMatch} sem correspondência.`
          : `${dados.totalCasados} correspondência(s) por nome. ${dados.totalSemMatch} sem correspondência. Clique em "Aplicar" para gravar.`,
      );

      if (aplicar) await carregar();
    } catch (e) {
      setMensagem(e instanceof Error ? e.message : "Falha ao comparar.");
    } finally {
      setSalvando(false);
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide">
          Rateio de produtos
        </h2>

        {resumo && (
          <span className="text-xs opacity-70">
            {resumo.comCategoria}/{resumo.total} com categoria •{" "}
            {resumo.semCategoria} sem categoria
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void preencherPorNome(false)}
          disabled={salvando || carregando}
          className="rounded border px-3 py-1 text-sm disabled:opacity-50"
        >
          Comparar por nome
        </button>

        <button
          type="button"
          onClick={() => void preencherPorNome(true)}
          disabled={salvando || carregando}
          className="rounded border px-3 py-1 text-sm disabled:opacity-50"
        >
          Aplicar por nome
        </button>

        <button
          type="button"
          onClick={() => void salvar()}
          disabled={salvando || pendentes.length === 0}
          className="rounded border px-3 py-1 text-sm disabled:opacity-50"
        >
          {pendentes.length > 0
            ? `Salvar ${pendentes.length} alteração(ões)`
            : "Salvar alterações"}
        </button>

        <input
          value={busca}
          onChange={(ev) => setBusca(ev.target.value)}
          placeholder="Filtrar por nome ou SKU"
          className="ml-auto rounded border px-3 py-1 text-sm"
        />
      </div>

      {mensagem && (
        <p className="rounded border border-yellow-400/50 bg-yellow-400/10 px-3 py-2 text-xs">
          {mensagem}
        </p>
      )}

      <div className="max-h-96 overflow-auto rounded border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-black/5 text-left text-xs uppercase">
            <tr>
              <th className="px-3 py-2">Produto</th>
              <th className="px-3 py-2">Categoria</th>
              <th className="px-3 py-2">Centro de custo</th>
            </tr>
          </thead>
          <tbody>
            {filtrados.map((p) => {
              const r = rascunho[p.id];
              const categoria =
                r?.categoria_id ?? p.conta_azul_categoria_id ?? "";
              const centro =
                r?.centro_id ?? p.conta_azul_centro_custo_id ?? "";

              return (
                <tr key={p.id} className="border-t">
                  <td className="px-3 py-2">
                    {p.nome}
                    {p.sku ? (
                      <span className="ml-2 text-xs opacity-60">{p.sku}</span>
                    ) : null}
                    {!p.conta_azul_id && (
                      <span className="ml-2 text-xs text-yellow-700">
                        sem vínculo CA
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={categoria}
                      onChange={(ev) =>
                        alterar(p.id, "categoria_id", ev.target.value)
                      }
                      className="w-full rounded border px-2 py-1"
                    >
                      <option value="">Selecione...</option>
                      {categorias.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.nome}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={centro}
                      onChange={(ev) =>
                        alterar(p.id, "centro_id", ev.target.value)
                      }
                      className="w-full rounded border px-2 py-1"
                    >
                      <option value="">Padrão</option>
                      {centros.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.nome}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              );
            })}

            {filtrados.length === 0 && (
              <tr>
                <td colSpan={3} className="px-3 py-6 text-center text-xs opacity-70">
                  {carregando ? "Carregando..." : "Nenhum produto encontrado."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}