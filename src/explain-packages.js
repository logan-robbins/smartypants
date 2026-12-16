/**
 * The package map: the first-level packages and modules of the configured source,
 * from the semantic index alone. Names, sizes and edges; never code text.
 *
 *   source files ─> roots (include, descending through single-child directories)
 *                ─> first-level children: a directory is a package "name/", a file is a module "name.py"
 *   index edges  ─> symbol ─> file ─> package, aggregated across packages by kind
 *
 * The top level reads it so the packages that carry the logic can be drawn as
 * components; opening a component that links a package's file reads the rest of
 * that package first (packageFiles).
 */
import path from "node:path";

/** Edge kinds counted between packages, and the word each is shown as. */
const EDGE_KINDS = { import: "import", call: "call", "callback-or-argument": "call", reference: "reference" };
const PUBLIC_NAMES = 12;

const isDefinition = (s) => (s.kind === "function" || s.kind === "class") && !s.name.startsWith("<");
const isPackageInit = (file) => /(^|\/)__init__\.py$/.test(file);

function under(file, dir) {
  return dir === "" || file.startsWith(`${dir}/`);
}

function relative(file, dir) {
  return dir === "" ? file : file.slice(dir.length + 1);
}

/** A root holding no code of its own and one directory is that directory's wrapper: src/ around src/shop/. */
function descend(root, files) {
  let dir = root;
  for (;;) {
    const inside = files.filter((f) => under(f, dir)).map((f) => relative(f, dir));
    const direct = inside.filter((rel) => !rel.includes("/") && !isPackageInit(rel));
    const children = new Set(inside.filter((rel) => rel.includes("/")).map((rel) => rel.split("/")[0]));
    if (direct.length || children.size !== 1) return dir;
    dir = path.posix.join(dir, [...children][0]);
  }
}

/** The source roots packages are read under: each include path, or the project, past wrapper directories. */
export function packageRoots(scope) {
  const files = scope.source;
  const roots = scope.include?.length ? scope.include : [""];
  return roots.map((root) => descend(root.replace(/\/+$/, ""), files));
}

/**
 * The first-level packages and modules of the source.
 * -> [{name, root, files, definitions, entries, public: [names], uses: [{name, kinds}], usedBy: [{name, kinds}]}]
 *    kinds is {import?, call?, reference?} edge counts; uses/usedBy are ordered by count.
 */
export function packageMap(snapshot, semantic, scope, entries = []) {
  const roots = packageRoots(scope);
  const files = scope.source.filter((f) => snapshot.files.has(f));
  const packageOf = new Map();
  const packages = new Map();
  for (const file of files) {
    const root = roots.find((r) => under(file, r));
    if (root == null) continue;
    const rel = relative(file, root);
    if (!rel.includes("/") && isPackageInit(rel)) continue;
    const first = rel.includes("/") ? `${rel.split("/")[0]}/` : rel;
    const name = roots.length > 1 ? path.posix.join(root, first) + (first.endsWith("/") ? "/" : "") : first;
    if (!packages.has(name)) packages.set(name, { name, root, files: [], definitions: 0, entries: [], public: [], uses: new Map(), usedBy: new Map() });
    packages.get(name).files.push(file);
    packageOf.set(file, name);
  }
  const symbols = new Map((semantic?.symbols || []).map((s) => [s.id, s]));
  const incoming = new Map();
  for (const edge of semantic?.edges || []) {
    const word = EDGE_KINDS[edge.kind];
    if (!word) continue;
    const source = symbols.get(edge.source);
    const target = symbols.get(edge.target);
    const from = source && packageOf.get(source.file);
    const to = target && packageOf.get(target.file);
    if (!from || !to || from === to) continue;
    for (const [side, other, map] of [[from, to, "uses"], [to, from, "usedBy"]]) {
      const counts = packages.get(side)[map];
      const kinds = counts.get(other) || {};
      kinds[word] = (kinds[word] || 0) + 1;
      counts.set(other, kinds);
    }
    incoming.set(target.id, (incoming.get(target.id) || 0) + 1);
  }
  for (const s of semantic?.symbols || []) {
    const name = packageOf.get(s.file);
    if (!name || !isDefinition(s)) continue;
    const pkg = packages.get(name);
    pkg.definitions += 1;
    const topLevel = symbols.get(s.parent)?.kind === "module";
    const privateFile = path.posix.basename(s.file).startsWith("_") && !isPackageInit(s.file);
    if (topLevel && !s.name.startsWith("_") && !privateFile) pkg.public.push(s);
  }
  const entrySet = new Set(entries);
  const total = (kinds) => Object.values(kinds).reduce((a, b) => a + b, 0);
  const ordered = (map) => [...map].map(([name, kinds]) => ({ name, kinds })).sort((a, b) => total(b.kinds) - total(a.kinds) || a.name.localeCompare(b.name));
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name)).map((pkg) => ({
    ...pkg,
    files: pkg.files.sort(),
    entries: pkg.files.filter((f) => entrySet.has(f)).sort(),
    public: [...new Set(pkg.public.sort((a, b) => (incoming.get(b.id) || 0) - (incoming.get(a.id) || 0) || a.name.localeCompare(b.name)).map((s) => s.name))].slice(0, PUBLIC_NAMES),
    uses: ordered(pkg.uses),
    usedBy: ordered(pkg.usedBy),
  }));
}

/** The other files of the directory package a file belongs to; [] for a first-level module or a file outside the map. */
export function packageFiles(packages, file) {
  const pkg = packages.find((p) => p.name.endsWith("/") && p.files.includes(file));
  return pkg ? pkg.files.filter((f) => f !== file) : [];
}

/** Which file of a package uses which, from the index: [{from, to, kinds}] ordered by count. */
export function fileEdges(semantic, files) {
  const inside = new Set(files);
  const symbols = new Map((semantic?.symbols || []).map((s) => [s.id, s]));
  const rows = new Map();
  for (const edge of semantic?.edges || []) {
    const word = EDGE_KINDS[edge.kind];
    const from = symbols.get(edge.source)?.file;
    const to = symbols.get(edge.target)?.file;
    if (!word || !inside.has(from) || !inside.has(to) || from === to) continue;
    const key = `${from}\n${to}`;
    const row = rows.get(key) || { from, to, kinds: {} };
    row.kinds[word] = (row.kinds[word] || 0) + 1;
    rows.set(key, row);
  }
  const total = (kinds) => Object.values(kinds).reduce((a, b) => a + b, 0);
  return [...rows.values()].sort((a, b) => total(b.kinds) - total(a.kinds) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

const MAX_FILE_EDGES = 80;

/** A package's inner edges as prompt text: the most-used first, at most MAX_FILE_EDGES. */
export function renderFileEdges(pkg, rows) {
  const name = (file) => file.slice(pkg.root ? pkg.root.length + 1 : 0);
  const shown = rows.slice(0, MAX_FILE_EDGES);
  return [
    `Inside package ${pkg.name} (${pkg.files.length} files): which file uses which, from the code index${rows.length > shown.length ? `, the ${shown.length} most-used of ${rows.length}` : ""}.`,
    ...shown.map((r) => `- ${name(r.from)} uses ${name(r.to)} (${Object.entries(r.kinds).sort().map(([k, n]) => `${k} ${n}`).join(", ")})`),
  ].join("\n");
}

function edgeText(rows) {
  return rows.map(({ name, kinds }) => `${name} (${Object.entries(kinds).sort().map(([k, n]) => `${k} ${n}`).join(", ")})`).join("; ");
}

/** The map as prompt text. refOf(file) -> the evidence ref citing that whole file, or null. */
export function renderPackageMap(packages, refOf = () => null) {
  const roots = [...new Set(packages.map((p) => p.root))];
  const lines = [`Packages and modules under ${roots.map((r) => r || "the project root").join(", ")}: names, sizes and edges from the code index. Their code is not shown here; a part is read when it is opened. A file's ref may be cited as a whole block.`];
  for (const pkg of packages) {
    const kind = pkg.name.endsWith("/") ? "package" : "module";
    lines.push(`- ${kind} ${pkg.name}: ${pkg.files.length} file${pkg.files.length === 1 ? "" : "s"}, ${pkg.definitions} functions and classes${pkg.entries.length ? `; entry point ${pkg.entries.join(", ")}` : ""}`);
    if (pkg.public.length) lines.push(`  names: ${pkg.public.join(", ")}`);
    if (pkg.uses.length) lines.push(`  uses: ${edgeText(pkg.uses)}`);
    if (pkg.usedBy.length) lines.push(`  used by: ${edgeText(pkg.usedBy)}`);
    lines.push(`  files: ${pkg.files.map((f) => `${refOf(f) ? `[${refOf(f)}] ` : ""}${f}`).join(", ")}`);
  }
  return lines.join("\n");
}
