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

type Aviso = { texto: string; tipo: "ok" | "erro" } | null;

const botao =
  "px-4 py-2 rounded-lg text-sm font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50";

const selectClasse =
  "w-full p-2 border border-slate-700 rounded-lg bg-slate-950 text-slate-100 text-xs";

export default function RateioProdutos() {
  const [produtos, setProdutos] = useState<Produto[]>([]);
  const [categorias, setCategorias] = useState<Opcao[]>([]);
  const [centros, setCentros] = useState<Opcao[]>([]);
  const [resumo, setResumo] = useState<Resumo | null>(null);
  const [rascunho, setRascunho] = useState<Record<string, Rascunho>>({});
  const [busca, setBusca] = useState("");
  const [carregando, setCarregando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [aviso, setAviso] = useState<Aviso>(null);

  // silencioso = true preserva a mensagem atual. Antes a recarga apagava o
  // "3 produto(s) atualizado(s)" no mesmo instante em que ele aparecia.
  const carregar = useCallback(async (silencioso = false) => {
    setCarregando(true);
    if (!silencioso) setAviso(null);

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

      if (dados.avisos?.length) {
        setAviso({ texto: dados.avisos.join(" • "), tipo: "erro" });
      }
    } catch (e) {
      setAviso({
        texto: e instanceof Error ? e.message : "Falha ao carregar.",
        tipo: "erro",
      });
    } finally {
      setCarregando(false);
    }
  }, []);

  useEffect(() => {
    void carregar();
  }, [carregar]);

  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    const base = termo
      ? produtos.filter(
          (p) =>
            p.nome.toLowerCase().includes(termo) ||
            (p.sku ?? "").toLowerCase().includes(termo),
        )
      : produtos;

    // Sem categoria primeiro: é onde o trabalho está.
    return [...base].sort((a, b) => {
      const ca = a.conta_azul_categoria_id ? 1 : 0;
      const cb = b.conta_azul_categoria_id ? 1 : 0;
      if (ca !== cb) return ca - cb;
      return a.nome.localeCompare(b.nome, "pt-BR");
    });
  }, [produtos, busca]);

  const alterar = (id: string, campo: keyof Rascunho, valor: string) => {
    setRascunho((atual) => {
      const anterior = atual[id] ?? {
        categoria_id: "",
        centro_id: "",
      };
      return { ...atual, [id]: { ...anterior, [campo]: valor } };
    });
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
    setAviso(null);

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

      const ok = dados.aplicados?.length ?? 0;
      const falhas = dados.falhas?.length ?? 0;
      const ignorados = dados.ignorados ?? 0;

      setAviso({
        texto:
          `${ok} produto(s) atualizado(s).` +
          (falhas ? ` ${falhas} falha(s).` : "") +
          (ignorados
            ? ` ${ignorados} não enviado(s): limite de 200 por vez.`
            : ""),
        tipo: falhas ? "erro" : "ok",
      });

      await carregar(true);
    } catch (e) {
      setAviso({
        texto: e instanceof Error ? e.message : "Falha ao salvar.",
        tipo: "erro",
      });
    } finally {
      setSalvando(false);
    }
  };

  const preencherPorNome = async (aplicar: boolean) => {
    setSalvando(true);
    setAviso(null);

    try {
      const res = await fetch("/api/conta-azul/produtos-rateio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acao: "auto", aplicar }),
      });

      const dados = await res.json();
      if (!res.ok) throw new Error(dados.erro ?? "Falha ao comparar.");

      const casados = dados.totalCasados ?? 0;
      const sem = dados.totalSemMatch ?? 0;
      const falhas = dados.falhas?.length ?? 0;

      setAviso({
        texto: aplicar
          ? `${casados} produto(s) vinculados por nome. ${sem} sem correspondência.` +
            (falhas ? ` ${falhas} falha(s).` : "")
          : `${casados} correspondência(s) por nome. ${sem} sem correspondência. ` +
            `Clique em "Aplicar por nome" para gravar.`,
        tipo: falhas ? "erro" : "ok",
      });

      if (aplicar) await carregar(true);
    } catch (e) {
      setAviso({
        texto: e instanceof Error ? e.message : "Falha ao comparar.",
        tipo: "erro",
      });
    } finally {
      setSalvando(false);
    }
  };

  const ocupado = salvando || carregando;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300">
          Rateio de produtos
        </h2>
        {resumo && (
          <span className="text-[11px] text-slate-500">
            {resumo.comCategoria}/{resumo.total} com categoria •{" "}
            {resumo.semCategoria} sem categoria
            {resumo.semVinculo > 0
              ? ` • ${resumo.semVinculo} sem vínculo CA`
              : ""}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void preencherPorNome(false)}
          disabled={ocupado}
          className={botao}
        >
          {salvando ? "Processando…" : "Comparar por nome"}
        </button>
        <button
          type="button"
          onClick={() => void preencherPorNome(true)}
          disabled={ocupado}
          className={botao}
        >
          Aplicar por nome
        </button>
        <button
          type="button"
          onClick={() => void salvar()}
          disabled={ocupado || pendentes.length === 0}
          className={botao}
        >
          {pendentes.length > 0
            ? `Salvar ${pendentes.length} alteração(ões)`
            : "Salvar alterações"}
        </button>
        <input
          value={busca}
          onChange={(ev) => setBusca(ev.target.value)}
          placeholder="Filtrar por nome ou SKU"
          className="ml-auto w-full sm:w-64 p-2 border border-slate-700 rounded-lg bg-slate-950 text-slate-100 text-sm placeholder:text-slate-600"
        />
      </div>

      {aviso && (
        <p
          className={`rounded-lg border px-3 py-2 text-xs ${
            aviso.tipo === "ok"
              ? "border-emerald-800 bg-emerald-950/40 text-emerald-300"
              : "border-amber-800 bg-amber-950/40 text-amber-300"
          }`}
        >
          {aviso.texto}
        </p>
      )}

      <div className="max-h-96 overflow-auto rounded-xl border border-slate-800">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-slate-900 text-left text-[11px] uppercase tracking-wider text-slate-400">
            <tr>
              <th className="px-3 py-2 font-semibold">Produto</th>
              <th className="px-3 py-2 font-semibold">Categoria</th>
              <th className="px-3 py-2 font-semibold">Centro de custo</th>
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
                <tr
                  key={p.id}
                  className="border-t border-slate-800 hover:bg-slate-800/40"
                >
                  <td className="px-3 py-2 text-slate-200">
                    {p.nome}
                    {p.sku ? (
                      <span className="ml-2 text-xs text-slate-500">
                        {p.sku}
                      </span>
                    ) : null}
                    {!p.conta_azul_id && (
                      <span className="ml-2 text-xs text-amber-400">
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
                      className={selectClasse}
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
                      className={selectClasse}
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
                <td
                  colSpan={3}
                  className="px-3 py-6 text-center text-xs text-slate-500"
                >
                  {carregando ? "Carregando..." : "Nenhum produto encontrado."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}