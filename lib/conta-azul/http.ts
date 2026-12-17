const BASE = "https://api-v2.contaazul.com";

// Tempo máximo por chamada. Sem isso, uma conexão pendurada trava a rota
// até o limite da Vercel, matando o lote no meio.
const TIMEOUT_MS = 20_000;

// Repetir um POST pode criar registro em dobro no ERP.
// Só métodos idempotentes são reenviados.
const IDEMPOTENTES = new Set(["GET", "HEAD", "OPTIONS"]);

export type Json = Record<string, unknown>;

export type RespostaCA<T = unknown> = {
  ok: boolean;
  status: number;
  dados: T | null;
  erro?: string;
};

function comoObjeto(valor: unknown): Json {
  return valor !== null && typeof valor === "object" ? (valor as Json) : {};
}

// Mensagem legível de qualquer coisa que tenha sido lançada como erro.
export function mensagemDeErro(
  erro: unknown,
  padrao = "Erro desconhecido.",
): string {
  if (erro instanceof Error) return erro.message;
  if (typeof erro === "string" && erro.trim()) return erro;

  const obj = comoObjeto(erro);
  for (const chave of ["message", "error", "mensagem"]) {
    const valor = obj[chave];
    if (typeof valor === "string" && valor.trim()) return valor;
  }

  return padrao;
}

function mensagemDaResposta(dados: unknown, status: number): string {
  if (typeof dados === "string" && dados.trim()) return dados;

  const obj = comoObjeto(dados);
  for (const chave of ["error", "mensagem", "message"]) {
    const valor = obj[chave];
    if (typeof valor === "string" && valor.trim()) return valor;
  }

  // Erros de validação vêm em lista; a primeira mensagem costuma bastar.
  for (const chave of ["detalhes", "details", "erros", "errors"]) {
    const lista = obj[chave];
    if (Array.isArray(lista) && lista.length > 0) {
      const primeira = lista[0];
      if (typeof primeira === "string") return primeira;
      const msg = comoObjeto(primeira).mensagem ?? comoObjeto(primeira).message;
      if (typeof msg === "string" && msg.trim()) return msg;
    }
  }

  return `HTTP ${status}`;
}

// Chamada única com retry seguro: repete apenas métodos idempotentes.
export async function caFetch<T = unknown>(
  token: string,
  caminho: string,
  init: RequestInit = {},
  tentativas = 3,
): Promise<RespostaCA<T>> {
  const metodo = String(init.method ?? "GET").toUpperCase();
  const podeRepetir = IDEMPOTENTES.has(metodo);
  const total = podeRepetir ? Math.max(1, tentativas) : 1;

  let ultimoStatus = 0;
  let ultimoErro = "Falha de rede.";

  for (let i = 0; i < total; i++) {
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
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e: unknown) {
      ultimoStatus = 0;
      ultimoErro = `Falha de rede ou tempo esgotado: ${mensagemDeErro(e)}`;

      // Sem retry, avisa que a operação pode ter sido gravada do outro lado.
      if (!podeRepetir) {
        return {
          ok: false,
          status: 0,
          dados: null,
          erro:
            `${ultimoErro}. A requisição ${metodo} não foi repetida para evitar ` +
            `duplicidade — confira no Conta Azul antes de reenviar.`,
        };
      }

      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      continue;
    }

    const texto = await res.text();
    let dados: unknown = null;

    if (texto) {
      try {
        dados = JSON.parse(texto);
      } catch {
        dados = texto;
      }
    }

    if (res.ok) {
      return { ok: true, status: res.status, dados: dados as T | null };
    }

    ultimoStatus = res.status;
    ultimoErro = mensagemDaResposta(dados, res.status);

    // 429 e 5xx são transitórios; 4xx de negócio não se resolve repetindo.
    const transitorio = res.status === 429 || res.status >= 500;

    if (transitorio && podeRepetir) {
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      continue;
    }

    return {
      ok: false,
      status: res.status,
      dados: dados as T | null,
      erro: ultimoErro,
    };
  }

  return { ok: false, status: ultimoStatus, dados: null, erro: ultimoErro };
}

export type OpcoesListagem = {
  tamanhoPagina?: number;
  maxPaginas?: number;
  params?: Record<string, string | number | boolean | undefined>;
};

function listaDe(dados: unknown): unknown[] {
  const obj = comoObjeto(dados);
  const bruto = obj.itens ?? obj.items;
  return Array.isArray(bruto) ? bruto : [];
}

function totalDe(dados: unknown): number | null {
  const obj = comoObjeto(dados);
  const bruto = obj.itens_totais ?? obj.total;
  return typeof bruto === "number" ? bruto : null;
}

// Percorre as páginas até esgotar. Aceita "itens" e "items" como array raiz.
export async function caListar<T = unknown>(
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

    const r = await caFetch<unknown>(token, `${caminho}?${qs.toString()}`);
    if (!r.ok) return { ok: false, itens: acumulado, total, erro: r.erro };

    const lista = listaDe(r.dados) as T[];
    acumulado.push(...lista);

    const t = totalDe(r.dados);
    if (t !== null) total = t;

    if (lista.length < tamanhoPagina) break;
    if (total !== null && acumulado.length >= total) break;
  }

  return { ok: true, itens: acumulado, total };
}