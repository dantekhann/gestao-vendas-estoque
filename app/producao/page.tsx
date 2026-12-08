"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  listarMetasProducao,
  atualizarMetaProducao,
  type MetaProducao,
} from "@/lib/producao";
import { buscarDadosRelatorio, montarMensagemRelatorio } from "@/lib/relatorio";
import HistoricoProducao from "./historico";

type Mensagem = { tipo: "ok" | "info" | "erro"; texto: string } | null;

export default function ProducaoPage() {
  const router = useRouter();
  // Referência estável: o cliente deixa de ser recriado a cada render
  const [supabase] = useState(() => createClient());

  const [metas, setMetas] = useState<MetaProducao[]>([]);
  const [valores, setValores] = useState<Record<string, string>>({});
  const [carregando, setCarregando] = useState(true);
  const [salvandoId, setSalvandoId] = useState<string | null>(null);
  const [gerandoRelatorio, setGerandoRelatorio] = useState(false);
  const [mensagem, setMensagem] = useState<Mensagem>(null);

  const carregar = useCallback(async () => {
    try {
      const lista = await listarMetasProducao();
      setMetas(lista);
      setValores(
        Object.fromEntries(
          lista.map(
            (m) => [m.id, String(m.quantidade_alvo)] as [string, string],
          ),
        ),
      );
      if (lista.length === 0) {
        setMensagem({
          tipo: "erro",
          texto:
            "Nenhuma meta encontrada — rode o SQL de criação da tabela metas_producao.",
        });
      }
    } catch (err) {
      setMensagem({
        tipo: "erro",
        texto: `Erro ao carregar: ${err instanceof Error ? err.message : "desconhecido"}`,
      });
    }
  }, []);

  // Autentica e carrega num único fluxo: nada de setState no corpo do efeito
  useEffect(() => {
    let ativo = true;

    void (async () => {
      const { data } = await supabase.auth.getUser();
      if (!ativo) return;

      if (!data.user) {
        router.replace("/login");
        return;
      }

      await carregar();
      if (!ativo) return;

      setCarregando(false);
    })();

    return () => {
      ativo = false;
    };
  }, [supabase, router, carregar]);

  async function enviarRelatorioWhatsApp() {
    setGerandoRelatorio(true);
    setMensagem(null);
    try {
      const dados = await buscarDadosRelatorio();
      const texto = montarMensagemRelatorio(dados);
      window.open(`https://wa.me/?text=${encodeURIComponent(texto)}`, "_blank");
    } catch (err) {
      setMensagem({
        tipo: "erro",
        texto: `Erro ao gerar relatório: ${err instanceof Error ? err.message : "desconhecido"}`,
      });
    } finally {
      setGerandoRelatorio(false);
    }
  }

  async function salvar(meta: MetaProducao) {
    const bruto = (valores[meta.id] ?? "").trim();
    const numero = Number(bruto.replace(/\./g, "").replace(",", "."));
    if (bruto === "" || Number.isNaN(numero)) {
      setMensagem({ tipo: "erro", texto: "Digite um número válido." });
      return;
    }

    setSalvandoId(meta.id);
    setMensagem(null);
    try {
      const resultado = await atualizarMetaProducao(meta, numero);

      if (resultado.produziu > 0) {
        setMensagem({
          tipo: "ok",
          texto: `✅ Produção registrada: ${resultado.produziu} unidade(s) de ${meta.nome_produto} lançadas no estoque.`,
        });
      } else if (resultado.aumentouDemanda) {
        setMensagem({
          tipo: "info",
          texto: `ℹ️ Meta atualizada (${meta.quantidade_alvo} → ${numero}): demanda maior não lança produção.`,
        });
      } else {
        setMensagem({ tipo: "info", texto: "Nada mudou — o valor é o mesmo." });
      }

      await carregar();
    } catch (err) {
      setMensagem({
        tipo: "erro",
        texto: `Erro ao salvar: ${err instanceof Error ? err.message : "desconhecido"}`,
      });
    } finally {
      setSalvandoId(null);
    }
  }

  if (carregando) {
    return <p className="p-8 text-center text-slate-400">Carregando…</p>;
  }

  return (
    <main className="mx-auto max-w-xl space-y-6 px-4 py-8">
      <header>
        <h1 className="text-2xl font-bold text-slate-100">Precisa Produzir</h1>
        <p className="mt-1 text-sm text-slate-400">
          Quando o número <strong className="text-amber-400">diminui</strong>, a
          diferença é lançada como produção — com desconto da caixa
          correspondente. Quando{" "}
          <strong className="text-slate-200">aumenta</strong>, só a meta é
          atualizada.
        </p>

        <button
          onClick={() => void enviarRelatorioWhatsApp()}
          disabled={gerandoRelatorio}
          className="mt-4 w-full rounded-lg bg-green-600 px-4 py-3 font-semibold text-white transition-colors hover:bg-green-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {gerandoRelatorio
            ? "Gerando relatório…"
            : "📱 Enviar relatório por WhatsApp"}
        </button>
      </header>

      {mensagem && (
        <div
          className={`rounded-lg border p-3 text-sm ${
            mensagem.tipo === "ok"
              ? "border-green-800 bg-green-950/60 text-green-300"
              : mensagem.tipo === "info"
                ? "border-blue-800 bg-blue-950/60 text-blue-300"
                : "border-red-800 bg-red-950/60 text-red-300"
          }`}
        >
          {mensagem.texto}
        </div>
      )}

      <section className="space-y-4">
        {metas.map((meta) => {
          const abaixoDoMinimo =
            meta.estoque_minimo !== null &&
            meta.estoque_minimo > 0 &&
            meta.estoque_atual < meta.estoque_minimo;

          return (
            <div
              key={meta.id}
              className="rounded-xl border border-slate-800 bg-slate-900 p-5 shadow-lg"
            >
              <h2 className="text-sm font-medium text-slate-400">
                {meta.nome_produto}
              </h2>
              <p className="mt-1 text-4xl font-bold tracking-tight text-amber-400">
                {meta.quantidade_alvo.toLocaleString("pt-BR")}
              </p>
              <p
                className={`mt-2 text-xs font-semibold ${
                  abaixoDoMinimo ? "text-amber-400" : "text-emerald-400"
                }`}
              >
                {abaixoDoMinimo ? "⚠️ " : "✓ "}
                estoque: {meta.estoque_atual.toLocaleString("pt-BR")}
                {meta.estoque_minimo !== null &&
                  ` • mínimo: ${meta.estoque_minimo.toLocaleString("pt-BR")}`}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                precisa produzir • atualizado em{" "}
                {new Date(meta.atualizado_em).toLocaleString("pt-BR")}
              </p>

              <div className="mt-4 flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  value={valores[meta.id] ?? ""}
                  onChange={(e) =>
                    setValores((v) => ({ ...v, [meta.id]: e.target.value }))
                  }
                  className="w-32 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                  placeholder="Novo nº"
                />
                <button
                  onClick={() => salvar(meta)}
                  disabled={salvandoId === meta.id}
                  className="rounded-lg bg-amber-600 px-4 py-2 font-semibold text-white transition-colors hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {salvandoId === meta.id ? "Salvando…" : "Atualizar"}
                </button>
              </div>
            </div>
          );
        })}
      </section>

      <HistoricoProducao />
    </main>
  );
}