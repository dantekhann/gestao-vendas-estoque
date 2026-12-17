const BASE = "https://api-v2.contaazul.com";

// Tempo máximo por chamada. Sem isso, uma conexão pendurada trava a rota
// até o limite da Vercel, matando o lote no meio.
const TIMEOUT_MS = 20_000;

// Repetir um POST pode criar registro em dobro no ERP.
// Só métodos idempotentes são reenviados — exceto em 429, que é recusa
// antes do processamento e por isso nunca duplica.
const IDEMPOTENTES = new Set(["GET", "HEAD", "OPTIONS"]);

// Quantas mensagens de validação cabem numa mensagem de erro.
const MAX_MENSAGENS = 3;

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

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

function textoDaEntrada(entrada: unknown): string | null {
  if (typeof entrada === "string" && entrada.trim()) return entrada.trim();

  const obj = comoObjeto(entrada);

  // Erros de validação costumam trazer o campo culpado junto da mensagem.
  const msg = obj.mensagem ?? obj.message ?? obj.erro;
  const campo = obj.campo ?? obj.field ?? obj.path ?? obj.property;

  const partes: string[] = [];
  if (typeof campo === "string" && campo.trim()) partes.push(`[${campo}]`);
  if (typeof msg === "string" && msg.trim()) partes.push(msg.trim());

  if (partes.length > 0) return partes.join(" ");

  // Alguns formatos aninham ainda mais um nível.
  const aninhado = obj.erro ?? obj.error;
  if (aninhado && typeof aninhado === "object") return textoDaEntrada(aninhado);

  return null;
}

// Antes isto devolvia só a primeira mensagem. Num 400 de payload com vários
// campos inválidos, a primeira costuma ser genérica e a específica vem depois.
function mensagemDaResposta(dados: unknown, status: number): string {
  if (typeof dados === "string" && dados.trim()) return dados;

  const obj = comoObjeto(dados);

  for (const chave of ["error", "mensagem", "message"]) {
    const valor = obj[chave];
    if (typeof valor === "string" && valor.trim()) return valor;
  }

  for (const chave of ["detalhes", "details", "erros", "errors", "violacoes"]) {
    const lista = obj[chave];
    if (!Array.isArray(lista) || lista.length === 0) continue;

    const mensagens = lista
      .map(textoDaEntrada)
      .filter((m): m is string => Boolean(m))
      .slice(0, MAX_MENSAGENS);

    if (mensagens.length === 1) return mensagens[0];

    if (mensagens.length > 1) {
      const restantes = lista.length - mensagens.length;
      return (
        mensagens.join(" | ") + (restantes > 0 ? ` (+${restantes})` : "")
      );
    }
  }

  return `HTTP ${status}`;
}

// Respeita Retry-After quando o servidor informa quanto esperar.
function esperaDoRetry(res: Response, tentativa: number): number {
  const bruto = res.headers.get("retry-after");

  if (bruto) {
    const segundos = Number(bruto);
    if (Number.isFinite(segundos) && segundos >= 0) {
      // Teto de 10s: esperar mais que isso estoura o tempo da função.
      return Math.min(segundos * 1000, 10_000);
    }

    const data = Date.parse(bruto);
    if (!Number.isNaN(data)) {
      return Math.min(Math.max(0, data - Date.now()), 10_000);
    }
  }

  return 500 * (tentativa + 1);
}

// Chamada única com retry seguro: repete apenas métodos idempotentes,
// mais qualquer método quando o status é 429 (recusa sem processamento).
export async function caFetch<T = unknown>(
  token: string,
  caminho: string,
  init: RequestInit = {},
  tentativas = 3,
): Promise<RespostaCA<T>> {
  const metodo = String(init.method ?? "GET").toUpperCase();
  const idempotente = IDEMPOTENTES.has(metodo);
  const maximo = Math.max(1, tentativas);

  let ultimoStatus = 0;
  let ultimoErro = "Falha de rede.";
  let ultimosDados: unknown = null;

  for (let i = 0; i < maximo; i++) {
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
      if (!idempotente) {
        return {
          ok: false,
          status: 0,
          dados: null,
          erro:
            `${ultimoErro}. A requisição ${metodo} não foi repetida para evitar ` +
            `duplicidade — confira no Conta Azul antes de reenviar.`,
        };
      }

      await esperar(500 * (i + 1));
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
    ultimosDados = dados;

    // 429 é sempre recusa antes do processamento: seguro repetir até um POST.
    // 5xx em POST é ambíguo — pode ter gravado — e não é repetido.
    const repetivel =
      res.status === 429 ||
      (res.status >= 500 && idempotente);

    if (repetivel && i < maximo - 1) {
      await esperar(esperaDoRetry(res, i));
      continue;
    }

    return {
      ok: false,
      status: res.status,
      dados: dados as T | null,
      erro: ultimoErro,
    };
  }

  // Esgotou as tentativas transitórias: preserva o último corpo para o log.
  return {
    ok: false,
    status: ultimoStatus,
    dados: ultimosDados as T | null,
    erro: ultimoErro,
  };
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

  // O caminho pode já trazer query string; nesse caso o "&" é o separador.
  const separador = caminho.includes("?") ? "&" : "?";

  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    const qs = new URLSearchParams({
      pagina: String(pagina),
      tamanho_pagina: String(tamanhoPagina),
    });

    for (const [chave, valor] of Object.entries(params)) {
      if (valor !== undefined && valor !== "") qs.set(chave, String(valor));
    }

    const r = await caFetch<unknown>(
      token,
      `${caminho}${separador}${qs.toString()}`,
    );

    if (!r.ok) {
      return {
        ok: false,
        itens: acumulado,
        total,
        // Diz em qual página parou: sem isso o "falhou" não localiza a causa.
        erro: `Falha na página ${pagina} de ${caminho}: ${r.erro ?? "sem detalhe"}`,
      };
    }

    const lista = listaDe(r.dados) as T[];
    acumulado.push(...lista);

    const t = totalDe(r.dados);
    if (t !== null) total = t;

    if (lista.length < tamanhoPagina) break;
    if (total !== null && acumulado.length >= total) break;
  }

  return { ok: true, itens: acumulado, total };
}