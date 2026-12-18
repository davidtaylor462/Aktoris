export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

const STOPWORDS = new Set(["a", "an", "the", "is", "are", "was", "of", "to", "in", "on", "and", "or", "what", "does", "do", "has", "have", "with"]);

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Offline, deterministic bag-of-words feature-hashing embedder. Good enough for local dev and tests. */
export class HashEmbedder implements Embedder {
  constructor(private readonly dim = 256) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.one(t));
  }

  private one(text: string): number[] {
    const v = new Array<number>(this.dim).fill(0);
    for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      if (STOPWORDS.has(raw)) continue;
      const token = raw.length > 3 ? raw.replace(/s$/, "") : raw;
      const h = fnv1a(token);
      v[h % this.dim]! += (h & 0x80000000) === 0 ? 1 : -1;
    }
    const norm = Math.hypot(...v);
    return norm === 0 ? v : v.map((x) => x / norm);
  }
}

export interface OpenAICompatEmbedderOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

export function createOpenAICompatEmbedder(opts: OpenAICompatEmbedderOptions): Embedder {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    async embed(texts) {
      const res = await f(`${base}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
        body: JSON.stringify({ model: opts.model, input: texts }),
      });
      if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
      const body = (await res.json()) as { data: Array<{ index: number; embedding: number[] }> };
      return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },
  };
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
