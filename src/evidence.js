/** Source-backed symbol retrieval for a deeper investigation. */
import fs from "node:fs";
import path from "node:path";
import { listFiles, scanProject } from "./scan.js";

const STOP = new Set(
  "a an and are as at be by can deeper do does done drill explain for from go goes going handle handled handles how in into is it its let look managed manage manages management me more of on or our please show tell that the their them then there these this through to up us use used uses using want we what when where which who why will with work works you your part parts piece side box diagram".split(
    " ",
  ),
);
const RELATED = {
  credential: ["token", "secret", "oauth", "auth"],
  auth: ["token", "oauth", "credential"],
  secret: ["credential", "vault", "encrypt"],
  token: ["oauth", "refresh", "credential"],
  cache: ["redis", "ttl"],
  queue: ["kafka", "consumer", "producer"],
  billing: ["spend", "budget", "cost"],
  rate: ["limit", "throttle"],
  key: ["api_key", "virtual_key"],
};
export const EVIDENCE_CHARS = 24000;
function stem(word) {
  return word
    .replace(/(?:ies)$/, "y")
    .replace(/(?:ses|xes)$/, (m) => m.slice(0, -2))
    .replace(/s$/, "");
}
export function searchTerms(phrase, targetName = "") {
  const words = (text) =>
    String(text || "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length >= 3 && !STOP.has(w))
      .map(stem);
  const primary = [...new Set(words(phrase))],
    named = [...new Set(words(targetName))].filter((w) => !primary.includes(w));
  const related = [...new Set(primary.flatMap((w) => RELATED[w] || []))].filter(
    (w) => !primary.includes(w) && !named.includes(w),
  );
  return { primary, named, related };
}

export function sourceSpan(
  root,
  span,
  readSource = (file) => fs.readFileSync(path.join(root, file), "utf8"),
) {
  try {
    const text = readSource(span.file);
    if (typeof text !== "string") return "";
    const lines = text.split("\n");
    if (
      !Number.isInteger(span.startLine) ||
      !Number.isInteger(span.endLine) ||
      span.startLine < 1 ||
      span.endLine < span.startLine ||
      span.endLine > lines.length
    )
      return "";
    return lines
      .slice(span.startLine - 1, span.endLine)
      .map((line, i) => `${span.startLine + i}: ${line}`)
      .join("\n");
  } catch {
    return "";
  }
}

/** Query identifiers and evidence facts, then follow real caller/callee and import edges. */
export function rankSymbols(index, terms) {
  const all = [...terms.primary, ...terms.named, ...terms.related];
  if (!all.length) return [];
  const facts = new Map();
  for (const fact of index.facts || []) {
    if (!facts.has(fact.source.symbol)) facts.set(fact.source.symbol, []);
    facts.get(fact.source.symbol).push(fact.value);
  }
  const ranked = [];
  for (const s of index.symbols || []) {
    if (s.readable === false || s.kind === "module") continue;
    const own = [s.name, ...(s.terms || []), ...(facts.get(s.id) || [])]
      .join(" ")
      .toLowerCase();
    const inPath = s.file.toLowerCase(),
      found = all.filter((term) => own.includes(term) || inPath.includes(term));
    const primary = terms.primary.filter((term) => found.includes(term));
    const named = terms.named.filter((term) => found.includes(term));
    // A target-name match alone does not fabricate evidence for an unrelated requested phrase.
    if (terms.primary.length ? !primary.length : !named.length) continue;
    const score =
      primary.length * 12 +
      named.length * 3 +
      terms.related.filter((t) => found.includes(t)).length * 2 +
      primary.filter((t) => s.name.toLowerCase().includes(t)).length * 9 +
      primary.filter((t) => inPath.includes(t)).length * 4 +
      (s.reachable ? 5 : 0);
    ranked.push({ symbol: s, score, matched: found });
  }
  return ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.symbol.file.localeCompare(b.symbol.file) ||
      a.symbol.startLine - b.symbol.startLine,
  );
}
/** Render every source line exactly once across explicit windows. Very long individual lines
 * are represented by consecutive column ranges rather than a silent prefix clip. */
export function sourceWindows(text, startLine, endLine, budget) {
  if (typeof text !== "string") return [];
  const lines = text.split("\n");
  if (startLine < 1 || endLine > lines.length || startLine > endLine) return [];
  const windows = [];
  let parts = [],
    chars = 0,
    first = startLine,
    last = startLine;
  const flush = () => {
    if (parts.length) {
      windows.push({ startLine: first, endLine: last, text: parts.join("\n") });
      parts = [];
      chars = 0;
    }
  };
  for (let n = startLine; n <= endLine; n++) {
    const line = lines[n - 1],
      body = `${n}: ${line}`;
    if (body.length > budget) {
      flush();
      const size = Math.max(1, budget - 64);
      for (let offset = 0; offset < line.length; offset += size) {
        const end = Math.min(line.length, offset + size);
        windows.push({
          startLine: n,
          endLine: n,
          startColumn: offset + 1,
          endColumn: end,
          text: `${n} [columns ${offset + 1}-${end}]: ${line.slice(offset, end)}`,
        });
      }
      continue;
    }
    if (parts.length && chars + body.length + 1 > budget) flush();
    if (!parts.length) first = n;
    last = n;
    parts.push(body);
    chars += body.length + 1;
  }
  flush();
  return windows;
}

export function coverageSummary(coverage) {
  if (!coverage) return "coverage unavailable";
  return `${coverage.parsed}/${coverage.files} candidate files parsed, ${coverage.reachable} reachable symbols, ${coverage.unsupported?.length || 0} unsupported, ${coverage.failed?.length || 0} failed, ${coverage.omitted?.length || 0} omitted, ${coverage.unrooted?.length || 0} not rooted, ${coverage.unresolved || 0} unresolved (${coverage.entryGaps?.length || 0} unresolved configured entries); ${coverage.inferredEntries || 0} source-inferred entry candidates. Static analysis does not prove dynamic runtime behavior.`;
}

export function packEvidenceBatches(blocks, budget) {
  const batches = [];
  let current = [];
  let chars = 0;
  for (const block of blocks) {
    if (current.length && chars + block.length + 2 > budget) {
      batches.push(current.join("\n\n"));
      current = [];
      chars = 0;
    }
    current.push(block);
    chars += block.length + 2;
  }
  if (current.length) batches.push(current.join("\n\n"));
  return batches;
}

/** Every returned source span is complete. Additional batches are explicit, not clipped. */
export function codeEvidence(
  root,
  {
    phrase,
    target = null,
    budget = EVIDENCE_CHARS,
    files = listFiles(root),
    semantic,
    readSource,
  } = {},
) {
  if (budget < 1024)
    throw new Error("Code evidence budget must be at least 1024 characters");
  const terms = searchTerms(phrase, target?.name),
    index = semantic || scanProject(root, { files, readSource }).semantic;
  const ranked = rankSymbols(index, terms);
  if (!ranked.length)
    return {
      text: "",
      files: [],
      spans: [],
      batches: [],
      terms,
      coverage: index.coverage,
    };
  const byId = new Map(index.symbols.map((s) => [s.id, s]));
  const chosen = new Map(
    ranked.map((r) => [
      r.symbol.id,
      { symbol: r.symbol, reason: `matches ${r.matched.join(", ")}` },
    ]),
  );
  const queryIds = new Set(chosen.keys());
  // Include exact incoming and outgoing call chains. A module node is expanded into its
  // reachable source statements rather than a whole-file dump containing dead definitions.
  const queue = [...queryIds];
  const visited = new Set();
  const relatedEdges = [];
  const adjacent = new Map();
  for (const e of index.edges)
    for (const id of [e.source, e.target]) {
      if (!adjacent.has(id)) adjacent.set(id, []);
      adjacent.get(id).push(e);
    }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (visited.has(id)) continue;
    visited.add(id);
    for (const e of adjacent.get(id) || []) {
      if (
        ![
          "call",
          "callback-or-argument",
          "import",
          "export",
          "dynamic-import",
          "decorator-registration",
        ].includes(e.kind)
      )
        continue;
      const other = byId.get(e.source === id ? e.target : e.source);
      if (!other || (!other.reachable && byId.get(id)?.reachable)) continue;
      relatedEdges.push(e);
      if (other.readable === false || other.kind === "module") continue;
      if (!chosen.has(other.id)) {
        chosen.set(other.id, {
          symbol: other,
          reason: `${e.kind} ${e.source === id ? "callee/dependency" : "caller"} of ${byId.get(id)?.name || id}`,
        });
        queue.push(other.id);
      }
    }
  }
  const header = `Source evidence. Reachable symbols are connected to a configured launch/export/registration or a source-inferred entry candidate; candidates do not establish deployment. Indexed-only symbols are declarations, not proof they execute. Comments, quoted text and statically dead branches do not support runtime claims.\nSearch identifiers: ${[...terms.primary, ...terms.named].join(", ")}\nCoverage: ${coverageSummary(index.coverage)}`;
  const spans = [],
    blocks = [header],
    included = new Set(),
    read = (file) => {
      try {
        return readSource
          ? readSource(file)
          : fs.readFileSync(path.join(root, file), "utf8");
      } catch {
        return null;
      }
    };
  for (const { symbol: s, reason } of chosen.values()) {
    const span = {
      file: s.file,
      startLine: s.startLine,
      endLine: s.endLine,
      symbol: s.id,
    };
    const windows = sourceWindows(
      read(s.file),
      s.startLine,
      s.endLine,
      Math.floor(budget * 0.62),
    );
    if (!windows.length) continue;
    // A single exact span can describe several symbols on one line; preserve its symbol IDs.
    spans.push(span);
    const key = `${s.file}:${s.startLine}:${s.endLine}`;
    if (included.has(key)) continue;
    included.add(key);
    for (let i = 0; i < windows.length; i++) {
      const window = windows[i],
        relationIds = relatedEdges
          .filter((e) => e.source === s.id || e.target === s.id)
          .map((e) => e.id);
      const evidence = index.facts
        .filter(
          (f) =>
            f.source.symbol === s.id &&
            f.source.startLine >= window.startLine &&
            f.source.startLine <= window.endLine,
        )
        .map(
          (f) =>
            `${f.kind} ${f.value} (${f.source.startLine}-${f.source.endLine})${f.inferred ? " [inferred entry]" : ""}`,
        );
      const links = relationIds.length
        ? `${relationIds.length} indexed relationships; inspect callers/relationships for symbol ID.\n`
        : "";
      const factText = evidence.join("; "),
        facts =
          factText.length <= 1000
            ? factText
            : `${evidence.length} indexed facts; inspect relationships by symbol ID.`;
      blocks.push(
        `--- ${s.file}:${window.startLine}-${window.endLine} [${s.id}; ${s.reachable ? s.reachability || "reachable" : "indexed-only"}; ${reason}${windows.length > 1 ? `; continuation ${i + 1}/${windows.length}` : ""}]\n${facts ? `Indexed facts: ${facts}\n` : ""}${links}${window.text}`,
      );
    }
  }
  const batches = packEvidenceBatches(blocks, budget - 512);
  const remainder =
    batches.length > 1
      ? `\n\n${batches.length - 1} additional source windows are available in the captured index (${spans.length} matched/related spans total). Continue using symbol(query, offset), callers(symbol), relationships, and read(file,startLine,endLine) to inspect full bodies and remaining IDs; no absence conclusion from this batch.`
      : "";
  return {
    text: batches[0] + remainder,
    files: [...new Set(spans.map((span) => span.file))],
    spans,
    batches,
    terms,
    coverage: index.coverage,
  };
}
