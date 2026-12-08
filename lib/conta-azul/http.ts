const BASE = "https://api-v2.contaazul.com";

export type RespostaCA<T = any> = {
  ok: boolean;
  status: number;
  dados: T | null;
  erro?: string;
};

function extrairMensagem(dados: any, status: number): string {
  if (typeof dados === "string" && dados.trim()) return dados;
  return (
    dados?.error ??
    dados?.mensagem ??
    dados?.message ??
    `HTTP ${status}`
  );
}

// Chamada única, com retry para 429 e 5xx. Não repete 4xx de negócio.
export async function caFetch<T = any>(
  token: string,
  caminho: string,
  init: RequestInit = {},
  tentativas = 3,
): Promise<RespostaCA<T>> {
  let ultimoStatus = 0;
  let ultimoErro = "Falha de rede.";

  for (let i = 0; i < tentativas; i++) {
    let res: Response;

    try {
      res = await fetch(`${BASE}${caminho}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
        cache: "no-store",
      });
    } catch (e: any) {
      ultimoErro = `Falha de rede: ${e?.message ?? "desconhecida"}`;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      continue;
    }

    const texto = await res.text();
    let dados: any = null;
    if (texto) {
      try {
        dados = JSON.parse(texto);
      } catch {
        dados = texto;
      }
    }

    if (res.ok) return { ok: true, status: res.status, dados };

    ultimoStatus = res.status;
    ultimoErro = extrairMensagem(dados, res.status);

    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      continue;
    }

    return { ok: false, status: res.status, dados, erro: ultimoErro };
  }

  return { ok: false, status: ultimoStatus, dados: null, erro: ultimoErro };
}

export type OpcoesListagem = {
  tamanhoPagina?: number;
  maxPaginas?: number;
  params?: Record<string, string | number | boolean | undefined>;
};

// Percorre as páginas até esgotar. Aceita "itens" e "items" como array raiz.
export async function caListar<T = any>(
  token: string,
  caminho: string,
  opcoes: OpcoesListagem = {},
): Promise<{ ok: boolean; itens: T[]; total: number | null; erro?: string }> {
  const { tamanhoPagina = 200, maxPaginas = 25, params = {} } = opcoes;
  const acumulado: T[] = [];
  let total: number | null = null;

  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    const qs = new URLSearchParams({
      pagina: String(pagina),
      tamanho_pagina: String(tamanhoPagina),
    });

    for (const [chave, valor] of Object.entries(params)) {
      if (valor !== undefined && valor !== "") qs.set(chave, String(valor));
    }

    const r = await caFetch<any>(token, `${caminho}?${qs.toString()}`);
    if (!r.ok) return { ok: false, itens: acumulado, total, erro: r.erro };

    const lista: T[] = r.dados?.itens ?? r.dados?.items ?? [];
    acumulado.push(...lista);

    const t = r.dados?.itens_totais ?? r.dados?.total ?? null;
    if (typeof t === "number") total = t;

    if (lista.length < tamanhoPagina) break;
    if (total !== null && acumulado.length >= total) break;
  }

  return { ok: true, itens: acumulado, total };
}