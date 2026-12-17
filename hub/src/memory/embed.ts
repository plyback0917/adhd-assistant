/**
 * Small local embeddings through Ollama (/api/embed), for "find memories that mean the same
 * thing" on top of keyword search. Optional: if the model is missing or slow, search falls back
 * to keywords only. Vectors are cut to a few hundred dimensions and normalised, so a scan of
 * tens of thousands of memories in plain JS takes milliseconds.
 */
export interface Embedder {
  model: string;
  embed(texts: string[], mode: "document" | "query", timeoutMs?: number): Promise<Float32Array[]>;
  /** False while the circuit breaker is open after a failure. */
  available(): boolean;
}

const PREFIXES: Record<string, { document: string; query: string }> = {
  "nomic-embed-text": { document: "search_document: ", query: "search_query: " },
  embeddinggemma: { document: "title: none | text: ", query: "task: search result | query: " },
};

function prefixFor(model: string) {
  const base = model.split(":")[0];
  return PREFIXES[base] ?? { document: "", query: "" };
}

export function normalise(v: ArrayLike<number>, dims: number): Float32Array {
  const n = Math.min(dims, v.length);
  const out = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    out[i] = v[i];
    sum += v[i] * v[i];
  }
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < n; i++) out[i] /= norm;
  return out;
}

export function decode(buf: Buffer): Float32Array {
  // Copy: a Buffer from SQLite may not be 4-byte aligned.
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

export function ollamaEmbedder(baseUrl: string, model: string, dims: number, fetchImpl: typeof fetch = fetch): Embedder {
  const prefix = prefixFor(model);
  let brokenUntil = 0;
  return {
    model: `${model}@${dims}`,
    available: () => Date.now() >= brokenUntil,
    async embed(texts, mode, timeoutMs = 30_000) {
      if (Date.now() < brokenUntil) throw new Error("embeddings paused after a failure");
      try {
        const res = await fetchImpl(new URL("/api/embed", baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            input: texts.map((t) => prefix[mode] + t.slice(0, 2000)),
            truncate: true,
            // Small model (~300 MB). Kept a little longer after a question so follow-ups are quick.
            keep_alive: mode === "query" ? "10m" : "1m",
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`Ollama embed ${res.status}`);
        const body = (await res.json()) as { embeddings?: number[][] };
        if (!body.embeddings || body.embeddings.length !== texts.length) throw new Error("bad embed response");
        return body.embeddings.map((v) => normalise(v, dims));
      } catch (err) {
        // A quick query timing out while the model loads next to the chat model is normal:
        // fall back to keywords this once, and pause only on real failures.
        const timedOut = (err as Error).name === "TimeoutError" || (err as Error).name === "AbortError";
        if (!(timedOut && mode === "query")) brokenUntil = Date.now() + (timedOut ? 2 : 10) * 60_000;
        throw err;
      }
    },
  };
}
