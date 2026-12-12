// Small deterministic BM25 search over catalog records. No model calls.

const STOP = new Set(
  `a an and are as at be by for from get has have i in is it its of on or that the this to was
   with you your we our can will api apis endpoint endpoints service services data agent agents
   ai x402 pay paid per call calls usdc http https www com io dev app net org v1 v2 json`
    .split(/\s+/)
    .filter(Boolean),
);

function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('es') && !w.endsWith('ses')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export function tokenize(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  const spaced = text
    .slice(0, 4000)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');
  for (const raw of spaced.split(' ')) {
    if (raw.length < 2 || raw.length > 32 || STOP.has(raw)) continue;
    if (/^\d+$/.test(raw) || /^[0-9a-f]{12,}$/.test(raw)) continue; // ids, hashes
    const s = stem(raw);
    if (s.length >= 2 && !STOP.has(s)) out.push(s);
  }
  return out;
}

const FIELDS = [
  ['name', 3],
  ['tags', 2],
  ['category', 2],
  ['path', 1.5],
  ['host', 1],
  ['description', 1],
];

export function buildIndex(items) {
  const postings = new Map(); // term -> { docs: number[], tfs: number[] }
  const docLen = new Float64Array(items.length);
  let totalLen = 0;
  for (let d = 0; d < items.length; d++) {
    const item = items[d];
    const tf = new Map();
    for (const [field, weight] of FIELDS) {
      const value = field === 'tags' ? item.tags?.join(' ') : item[field];
      for (const t of tokenize(value ?? '')) tf.set(t, (tf.get(t) ?? 0) + weight);
    }
    let len = 0;
    for (const [term, f] of tf) {
      let p = postings.get(term);
      if (!p) postings.set(term, (p = { docs: [], tfs: [] }));
      p.docs.push(d);
      p.tfs.push(f);
      len += f;
    }
    docLen[d] = len;
    totalLen += len;
  }
  // Compact the postings into typed arrays: far less memory than arrays of numbers.
  for (const p of postings.values()) {
    p.docs = Int32Array.from(p.docs);
    p.tfs = Float32Array.from(p.tfs);
  }
  return { postings, docLen, avgLen: items.length ? totalLen / items.length : 0, size: items.length };
}

// Returns [{ doc, score, coverage }] sorted by score, restricted to documents that
// cover at least half of the query's distinct terms (all terms for 1-2 term queries).
export function search(index, query, { maxResults = 500 } = {}) {
  const terms = [...new Set(tokenize(query))].slice(0, 24);
  if (!index || !terms.length) return { terms, hits: [] };
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Map();
  const matched = new Map();
  for (const term of terms) {
    const p = index.postings.get(term);
    if (!p) continue;
    const idf = Math.log(1 + (index.size - p.docs.length + 0.5) / (p.docs.length + 0.5));
    for (let i = 0; i < p.docs.length; i++) {
      const d = p.docs[i];
      const f = p.tfs[i];
      const norm = f + k1 * (1 - b + (b * index.docLen[d]) / (index.avgLen || 1));
      scores.set(d, (scores.get(d) ?? 0) + (idf * f * (k1 + 1)) / norm);
      matched.set(d, (matched.get(d) ?? 0) + 1);
    }
  }
  const need = terms.length <= 2 ? terms.length : Math.ceil(terms.length / 2);
  const hits = [];
  for (const [doc, raw] of scores) {
    const m = matched.get(doc);
    if (m < need) continue;
    const coverage = m / terms.length;
    hits.push({ doc, score: raw * coverage * coverage, coverage });
  }
  hits.sort((x, y) => y.score - x.score || x.doc - y.doc);
  if (!hits.length) return { terms, hits };
  const floor = hits[0].score * 0.3;
  return { terms, hits: hits.filter((h) => h.score >= floor).slice(0, maxResults) };
}
