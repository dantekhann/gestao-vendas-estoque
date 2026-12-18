"use client";

import { useCallback, useEffect, useState } from "react";
import RateioProdutos from "./conta-azul/RateioProdutos";

// Quantas pendências o botão de lote envia. O rótulo usa este mesmo número,
// então botão e ação nunca discordam.
const LOTE = 10;

type Opcao = { id: string; nome: string };

type Config = {
  id_categoria: string | null;
  id_conta_financeira: string | null;
  id_centro_custo: string | null;
  id_centro_custo_padrao: string | null;
  id_cliente_padrao: string | null;
  usar_api_financeira: boolean;
  conectado: boolean;
};

type FilaItem = {
  id: string;
  cliente: string;
  valor_total: number;
  created_at: string;
  sync_status: string | null;
  sync_erro: string | null;
};

type Status = {
  config: Config;
  total: number;
  sincronizadas: number;
  pendentes: number;
  falhas: number;
  emEnvio?: number;
  fila: FilaItem[];
};

type Catalogo = {
  totalContaAzul: number;
  vinculados: { id: string; nome: string; criterio: string }[];
  semMatch: { id: string; nome: string; sku: string | null }[];
  ambiguos: { produto: string; porSku: string; porNome: string }[];
  catalogo: { id: string; nome: string; sku: string }[];
};

type LinhaRateio = {
  id_categoria: string;
  id_centro_custo?: string;
  valor: number;
};

// Resposta de /api/conta-azul/sync: lote e venda única no mesmo tipo.
type ResultadoSync = {
  ok?: boolean;
  vendaId?: string;
  contaAzulId?: string;
  processadas?: number;
  sucesso?: number;
  falhas?: number;
  ignorada?: string;
  numero?: number;
  aviso?: string;
  rateio?: LinhaRateio[];
  erro?: string;
  resultado?: { ok: boolean; vendaId: string; erro?: string }[];
};

type RespostaStatus = Status | { erro: string };
type Aviso = { texto: string; tipo: "ok" | "erro" } | null;

const brl = (n: number) =>
  new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(n);

const card = "bg-slate-900 border border-slate-800 rounded-2xl p-5";
const label =
  "block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1";
const select =
  "w-full p-2.5 border border-slate-700 rounded-lg bg-slate-950 text-slate-100 text-sm";
const botao =
  "px-4 py-2 rounded-lg text-sm font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50";

async function buscarStatus(): Promise<RespostaStatus> {
  const r = await fetch("/api/conta-azul/status", { cache: "no-store" });
  const d = await r.json();
  if (!r.ok) return { erro: d?.erro ?? "Falha ao carregar status." };
  return d as Status;
}

export default function ContaAzulPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [opcoes, setOpcoes] = useState<{
    categorias: Opcao[];
    contas: Opcao[];
    centros: Opcao[];
  }>({ categorias: [], contas: [], centros: [] });
  const [catalogo, setCatalogo] = useState<Catalogo | null>(null);
  const [manual, setManual] = useState<Record<string, string>>({});
  const [aviso, setAviso] = useState<Aviso>(null);
  const [ocupado, setOcupado] = useState<string | null>(null);

  const carregarStatus = useCallback(async () => {
    const d = await buscarStatus();
    if ("erro" in d) {
      setAviso({ texto: d.erro, tipo: "erro" });
      return;
    }
    setStatus(d);
    setConfig(d.config);
  }, []);

  useEffect(() => {
    let ativo = true;
    void (async () => {
      const d = await buscarStatus();
      if (!ativo) return;
      if ("erro" in d) {
        setAviso({ texto: d.erro, tipo: "erro" });
        return;
      }
      setStatus(d);
      setConfig(d.config);
    })();
    return () => {
      ativo = false;
    };
  }, []);

  async function carregarOpcoes() {
    setOcupado("opcoes");
    setAviso(null);
    // /opcoes é a rota que consulta categorias, contas e centros no Conta Azul.
    // /config devolve só a configuração salva — por isso os selects ficavam vazios.
    const r = await fetch("/api/conta-azul/opcoes", { cache: "no-store" });
    const d = await r.json();
    if (!r.ok) {
      setAviso({
        texto: d.erro ?? "Falha ao carregar opções.",
        tipo: "erro",
      });
    } else {
      setOpcoes({
        categorias: d.categorias ?? [],
        contas: d.contas ?? [],
        centros: d.centros ?? [],
      });
      if (d.avisos?.length) {
        setAviso({ texto: d.avisos.join(" | "), tipo: "erro" });
      } else if (!d.categorias?.length && !d.contas?.length) {
        // Falha silenciosa nunca mais: se voltar vazio, aparece aqui.
        setAviso({
          texto: "O Conta Azul não retornou categorias nem contas financeiras.",
          tipo: "erro",
        });
      }
    }
    setOcupado(null);
  }

  async function salvar() {
    if (!config) return;
    setOcupado("config");
    setAviso(null);
    const r = await fetch("/api/conta-azul/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    const d = await r.json();
    setAviso(
      r.ok
        ? { texto: "Configuração salva.", tipo: "ok" }
        : { texto: d.erro ?? "Falha ao salvar.", tipo: "erro" },
    );
    setOcupado(null);
    void carregarStatus();
  }

  async function compararCatalogo() {
    setOcupado("catalogo");
    setAviso(null);
    const r = await fetch("/api/conta-azul/catalogo", { cache: "no-store" });
    const d = await r.json();
    if (!r.ok) {
      setAviso({
        texto: d.erro ?? "Falha ao comparar catálogos.",
        tipo: "erro",
      });
    } else {
      setCatalogo(d);
    }
    setOcupado(null);
  }

  async function aplicarAuto() {
    setOcupado("auto");
    setAviso(null);
    const r = await fetch("/api/conta-azul/catalogo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ aplicar: true }),
    });
    const d = await r.json();
    if (r.ok) {
      setCatalogo(d);
      setAviso({
        texto: `${d.vinculados?.length ?? 0} produto(s) vinculado(s).`,
        tipo: "ok",
      });
    } else {
      setAviso({ texto: d.erro ?? "Falha ao vincular.", tipo: "erro" });
    }
    setOcupado(null);
    void carregarStatus();
  }

  async function aplicarManual() {
    const vinculos = Object.entries(manual)
      .filter(([, ca]) => ca)
      .map(([produto_id, conta_azul_id]) => ({ produto_id, conta_azul_id }));

    if (vinculos.length === 0) {
      setAviso({ texto: "Selecione ao menos um produto.", tipo: "erro" });
      return;
    }

    setOcupado("manual");
    setAviso(null);
    const r = await fetch("/api/conta-azul/catalogo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vinculos }),
    });
    const d = await r.json();
    setAviso(
      r.ok
        ? {
            texto: `${d.aplicados?.length ?? 0} vínculo(s) salvo(s).`,
            tipo: "ok",
          }
        : { texto: d.erro ?? "Falha ao salvar vínculos.", tipo: "erro" },
    );
    setManual({});
    setOcupado(null);
    void compararCatalogo();
  }

  async function sincronizar(payload: Record<string, unknown>, rotulo: string) {
    setOcupado(rotulo);
    setAviso(null);
    const r = await fetch("/api/conta-azul/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = (await r.json()) as ResultadoSync;

    if (!r.ok || d.erro) {
      setAviso({ texto: d.erro ?? "Falha ao sincronizar.", tipo: "erro" });
    } else if (d.processadas !== undefined) {
      // Lote: mostra também o primeiro erro, senão "3 com erro" não diz nada.
      const primeiroErro = d.resultado?.find((x) => !x.ok)?.erro;
      const base = `${d.sucesso ?? 0} enviada(s), ${d.falhas ?? 0} com erro.`;
      setAviso({
        texto: primeiroErro ? `${base} ${primeiroErro}` : base,
        tipo: d.falhas ? "erro" : "ok",
      });
    } else {
      const linhas = d.rateio?.length ?? 0;
      setAviso({
        texto:
          d.ignorada ??
          `Enviada. Número ${d.numero ?? "—"}.` +
            (linhas > 0 ? ` Rateio com ${linhas} linha(s).` : "") +
            (d.aviso ? ` ${d.aviso}` : ""),
        tipo: d.aviso ? "erro" : "ok",
      });
    }

    setOcupado(null);
    void carregarStatus();
  }

  const semCategoriaRateio =
    config?.usar_api_financeira && !config?.id_categoria;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto space-y-6">
        <header className="flex flex-wrap justify-between items-center gap-3">
          <div>
            <h1 className="text-2xl font-bold text-white">Conta Azul</h1>
            <p className="text-xs text-slate-400 mt-1">
              Sincronização de vendas, catálogo e pendências.
            </p>
          </div>
          <a
            href="/api/conta-azul/oauth"
            className="px-4 py-2 rounded-lg text-sm font-semibold bg-slate-800 hover:bg-slate-700"
          >
            {config?.conectado ? "Reautorizar" : "Conectar"}
          </a>
        </header>

        {aviso && (
          <div
            className={`text-sm rounded-xl p-3 border ${
              aviso.tipo === "ok"
                ? "bg-slate-900 border-emerald-800 text-emerald-300"
                : "bg-slate-900 border-red-800 text-red-300"
            }`}
          >
            {aviso.texto}
          </div>
        )}

        <section className={card}>
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300 mb-3">
            Situação
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-center">
            {(
              [
                ["Vendas", status?.total ?? 0],
                ["Sincronizadas", status?.sincronizadas ?? 0],
                ["Pendentes", status?.pendentes ?? 0],
                ["Com erro", status?.falhas ?? 0],
                ["Em envio", status?.emEnvio ?? 0],
              ] as [string, number][]
            ).map(([rotulo, valor]) => (
              <div key={rotulo} className="bg-slate-950 rounded-xl p-3">
                <div className="text-xl font-bold text-white">{valor}</div>
                <div className="text-[11px] uppercase tracking-wider text-slate-500">
                  {rotulo}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className={card}>
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300 mb-3">
            Configuração
          </h2>
          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <span className={label}>Categoria padrão (receita)</span>
              <select
                className={select}
                value={config?.id_categoria ?? ""}
                onChange={(e) =>
                  setConfig((c) =>
                    c ? { ...c, id_categoria: e.target.value } : c,
                  )
                }
              >
                <option value="">—</option>
                {opcoes.categorias.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.nome}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className={label}>Conta financeira</span>
              <select
                className={select}
                value={config?.id_conta_financeira ?? ""}
                onChange={(e) =>
                  setConfig((c) =>
                    c ? { ...c, id_conta_financeira: e.target.value } : c,
                  )
                }
              >
                <option value="">—</option>
                {opcoes.contas.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.nome}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className={label}>Centro de custo padrão</span>
              <select
                className={select}
                value={config?.id_centro_custo_padrao ?? ""}
                onChange={(e) =>
                  setConfig((c) =>
                    c ? { ...c, id_centro_custo_padrao: e.target.value } : c,
                  )
                }
              >
                <option value="">—</option>
                {opcoes.centros.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.nome}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                Usado quando o produto não tem centro de custo próprio.
              </p>
            </div>

            <div>
              <span className={label}>Cliente padrão (UUID)</span>
              <input
                className={select}
                value={config?.id_cliente_padrao ?? ""}
                onChange={(e) =>
                  setConfig((c) =>
                    c ? { ...c, id_cliente_padrao: e.target.value } : c,
                  )
                }
                placeholder="Opcional"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Usado quando o cliente não existe e não pode ser criado.
              </p>
            </div>
          </div>

          <label className="flex items-center gap-2 mt-4 text-sm text-slate-300">
            <input
              type="checkbox"
              checked={Boolean(config?.usar_api_financeira)}
              onChange={(e) =>
                setConfig((c) =>
                  c ? { ...c, usar_api_financeira: e.target.checked } : c,
                )
              }
            />
            Também criar o título em Contas a Receber pela API
          </label>
          <p className="text-[11px] text-slate-500 mt-1">
            Necessário para enviar categoria e centro de custo por produto. Se a
            venda aprovada já gera o título sozinha, o valor entra duplicado.
          </p>
          {semCategoriaRateio && (
            <p className="text-[11px] text-amber-400 mt-2">
              O rateio exige uma categoria. Defina a categoria padrão acima ou a
              categoria de cada produto.
            </p>
          )}

          <div className="flex flex-wrap gap-2 mt-4">
            <button
              className={botao}
              onClick={carregarOpcoes}
              disabled={ocupado !== null}
            >
              {ocupado === "opcoes" ? "Carregando…" : "Carregar opções"}
            </button>
            <button
              className={botao}
              onClick={salvar}
              disabled={ocupado !== null}
            >
              {ocupado === "config" ? "Salvando…" : "Salvar configuração"}
            </button>
          </div>
        </section>

        <section className={card}>
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300 mb-3">
            Catálogo de produtos
          </h2>
          <div className="flex flex-wrap gap-2 mb-3">
            <button
              className={botao}
              onClick={compararCatalogo}
              disabled={ocupado !== null}
            >
              {ocupado === "catalogo" ? "Comparando…" : "Comparar catálogos"}
            </button>
            <button
              className={botao}
              onClick={aplicarAuto}
              disabled={ocupado !== null || !catalogo}
            >
              {ocupado === "auto" ? "Vinculando…" : "Vincular por SKU/nome"}
            </button>
          </div>

          {catalogo && (
            <div className="space-y-2 text-sm">
              <p className="text-slate-400">
                {catalogo.totalContaAzul} produto(s) no Conta Azul •{" "}
                {catalogo.vinculados.length} correspondência(s) •{" "}
                {catalogo.semMatch.length} sem correspondência •{" "}
                {catalogo.ambiguos.length} conflito(s)
              </p>

              {catalogo.ambiguos.map((a) => (
                <p key={a.produto} className="text-amber-400 text-xs">
                  Conflito em {a.produto}: SKU aponta para {a.porSku}, nome para{" "}
                  {a.porNome}.
                </p>
              ))}

              {catalogo.semMatch.length > 0 && (
                <div className="mt-3 space-y-2">
                  <p className="text-xs uppercase tracking-wider text-slate-500">
                    Vínculo manual
                  </p>
                  {catalogo.semMatch.map((p) => (
                    <div
                      key={p.id}
                      className="flex flex-wrap gap-2 items-center"
                    >
                      <span className="text-slate-300 text-xs flex-1 min-w-[180px]">
                        {p.nome} {p.sku ? `(${p.sku})` : ""}
                      </span>
                      <select
                        className="p-2 border border-slate-700 rounded-lg bg-slate-950 text-slate-100 text-xs"
                        value={manual[p.id] ?? ""}
                        onChange={(e) =>
                          setManual((m) => ({ ...m, [p.id]: e.target.value }))
                        }
                      >
                        <option value="">Selecione…</option>
                        {catalogo.catalogo.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.nome} {c.sku ? `— ${c.sku}` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                  <button
                    className={botao}
                    onClick={aplicarManual}
                    disabled={ocupado !== null}
                  >
                    {ocupado === "manual"
                      ? "Salvando…"
                      : "Salvar vínculos selecionados"}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        <section className={card}>
          <RateioProdutos />
        </section>

        <section className={card}>
          <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300 mb-3">
            Pendências
          </h2>
          <button
            className={`${botao} mb-3`}
            onClick={() => sincronizar({ pendentes: LOTE }, "lote")}
            disabled={ocupado !== null}
          >
            {ocupado === "lote" ? "Enviando…" : `Reprocessar ${LOTE} pendentes`}
          </button>
          <div className="space-y-2">
            {(status?.fila ?? []).map((v) => (
              <div
                key={v.id}
                className="flex flex-wrap gap-2 justify-between items-center bg-slate-950 rounded-xl p-3"
              >
                <div className="text-xs">
                  <div className="text-slate-200 font-semibold">
                    {v.cliente}
                  </div>
                  <div className="text-slate-500">
                    {brl(Number(v.valor_total))} •{" "}
                    {new Date(v.created_at).toLocaleDateString("pt-BR")}
                  </div>
                  {v.sync_erro && (
                    <div
                      className="text-red-400 mt-1 max-w-md truncate"
                      title={v.sync_erro}
                    >
                      {v.sync_erro}
                    </div>
                  )}
                </div>
                <button
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 disabled:opacity-50"
                  onClick={() => sincronizar({ vendaId: v.id }, v.id)}
                  disabled={ocupado !== null}
                >
                  {ocupado === v.id ? "Enviando…" : "Enviar"}
                </button>
              </div>
            ))}
            {(status?.fila ?? []).length === 0 && (
              <p className="text-slate-500 text-sm">Nenhuma pendência.</p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
