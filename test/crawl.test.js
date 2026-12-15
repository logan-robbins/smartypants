/**
 * The existing-project crawler: scanner edge cases found by crawling real
 * repositories (monorepos, polyglot services, Helm, kustomize, C projects),
 * and catch-up failure, progress, and re-run behaviour. No network.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadIntent, rememberAtoms, saveIntent } from "../src/intent.js";
import { loadCatchup, pickUnits, unitFiles } from "../src/catchup.js";
import { installProject, isExistingProject } from "../src/install.js";
import { applyDesign, emptyDesign, loadDesign, saveDesign } from "../src/model.js";
import { handleHook } from "../src/pipeline.js";
import { loadStats } from "../src/stats.js";
import { captureSnapshot, loadTrace } from "../src/replay.js";
import { investigationRelationships, verifyInvestigationClaims } from "../src/investigation.js";
import { replayInvestigation } from "../src/replay-command.js";
import { boundaries, listFiles, renderScan, scanProject } from "../src/scan.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

/**
 * A private copy of a fixture, optionally as a git work tree. JS and TS
 * sources are stored as `<file>.src` so `node --test` does not run them.
 */
function copy(name, { git = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sp-crawl-${name}-`));
  fs.cpSync(path.join(fixtures, name), root, { recursive: true });
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (String(file).endsWith(".src")) fs.renameSync(path.join(root, file), path.join(root, String(file).slice(0, -4)));
  }
  if (git) {
    const run = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    run("init", "-q");
    run("add", "-A");
    run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  }
  return root;
}

const byPath = (scan, p) => scan.units.find((unit) => unit.path === p);

function quiet(fn) {
  const original = console.error;
  console.error = () => {};
  return Promise.resolve().then(fn).finally(() => { console.error = original; });
}

test("monorepo workspaces: apps run, packages are libraries, tooling, docs, and tests are not parts", () => {
  const scan = scanProject(copy("turbo-monorepo", { git: true }));
  assert.deepEqual(scan.monorepo, ["turborepo"]);
  const roles = Object.fromEntries(scan.units.map((unit) => [unit.path, unit.role]));
  assert.deepEqual(roles, {
    ".": "workspace",
    "apps/api": "service",
    "apps/web": "frontend",
    "apps/worker": "worker",
    "packages/db": "library",
    "packages/ui": "library",
    "tooling/eslint-config": "tooling",
    docs: "docs",
    e2e: "test",
  });
  assert.deepEqual(byPath(scan, "apps/web").declaredLinks.sort(), ["packages/db", "packages/ui", "tooling/eslint-config"]);
  assert.deepEqual(byPath(scan, "apps/web").links, [], "manifest declarations alone do not prove imports");
  assert.deepEqual(byPath(scan, "packages/db").usedBy, []);
  assert.deepEqual(byPath(scan, "packages/db").tables, ["Order", "Customer"]);
  assert.deepEqual(byPath(scan, "apps/worker").topics, ["emails"]);
  // The picked units are the running parts first, then libraries; never tooling, docs, or tests.
  assert.deepEqual(pickUnits(scan).map((unit) => unit.path), ["apps/api", "apps/web", "apps/worker", "packages/db", "packages/ui"]);
  const text = renderScan(scan);
  assert.match(text, /not runtime parts: .*tooling\/eslint-config \[tooling\]/);
  assert.doesNotMatch(text, /imports units[^\n]*tooling/);
  assert.match(text, /unit packages\/db \(@acme\/db\) \[library\]/);
  assert.doesNotMatch(text, /imported by apps\/api, apps\/web, apps\/worker/);
});

test("code facts ignore license and doc links, and model-free table rules stay in their languages", () => {
  const scan = scanProject(copy("turbo-monorepo"));
  const api = byPath(scan, "apps/api");
  assert.deepEqual(api.hosts, ["api.stripe.com"], "apache.org and stackoverflow.com in comments are not calls");
  assert.deepEqual(api.tables, [], "'model from {' in a JS comment is not a Prisma model");
  assert.deepEqual(api.routes, ["GET /health", "POST /orders"]);
  assert.deepEqual(api.env, ["DATABASE_URL", "REDIS_URL"]);
});

test("compose: the override merges into its base, variants stay apart, and credentials never reach the map", () => {
  const scan = scanProject(copy("turbo-monorepo"));
  const [main, variant] = scan.infra.compose;
  assert.deepEqual(main.files, ["docker-compose.yml", "docker-compose.override.yml"]);
  assert.deepEqual(main.services.find((svc) => svc.name === "api").ports, ["8080:8080", "9229:9229"]);
  assert.equal(main.services.some((svc) => svc.name === "mailhog"), true);
  assert.equal(variant.variant, "test");
  assert.equal(scan.infra.compose.some((project) => project.file.startsWith("examples/")), false, "example infra is not this system");
  const text = renderScan(scan);
  assert.match(text, /DATABASE_URL=postgres:\/\/db:5432\/shop/);
  assert.doesNotMatch(text, /hunter2/);
  const lines = boundaries(scan);
  assert.ok(lines.includes("public entry: compose web via traefik Host(shop.example.com)"));
  assert.ok(lines.includes("compose networks (docker-compose.yml): public, data(internal)"));
  // Compose services and k8s workloads land on the unit they run, including one that shares its image.
  assert.deepEqual(byPath(scan, "apps/api").deployedAs, ["compose api", "k8s Deployment api-server", "k8s Deployment order-jobs"]);
  assert.deepEqual(byPath(scan, "apps/web").deployedAs, ["compose web"]);
});

test("polyglot services: csproj, Dockerfile-only, Go modules, pyproject extras, Rails, Django, Flutter, Cargo", () => {
  const scan = scanProject(copy("polyglot"));
  assert.deepEqual(scan.units.map((unit) => unit.path).sort(), ["cli/shopctl", "mobile", "services/admin", "services/cart", "services/ledger", "services/pricing", "services/reviews", "services/search"]);
  const cart = byPath(scan, "services/cart");
  assert.equal(cart.manifest, "Cart.csproj");
  assert.deepEqual(cart.tags.sort(), ["grpc", "http api", "redis"]);
  assert.deepEqual(cart.routes, ["GET /cart/{id}"]);
  const pricing = byPath(scan, "services/pricing");
  assert.equal(pricing.manifest, "Dockerfile", "a service directory with only a Dockerfile and code is a unit");
  assert.equal(pricing.role, "service");
  const search = byPath(scan, "services/search");
  assert.equal(search.name, "search", "the /v2 suffix is not the module name");
  assert.deepEqual(search.tags, ["http api"], "indirect requirements are not the module's dependencies");
  assert.deepEqual(search.routes, ["GET /search", "POST /reindex"]);
  assert.deepEqual(search.entries, ["cmd/search/main.go"]);
  const ledger = byPath(scan, "services/ledger");
  assert.deepEqual(ledger.deps, ["fastapi", "uvicorn", "sqlalchemy", "requests"], "uvicorn[standard] does not end the list");
  assert.equal(ledger.tags.includes("job queue"), false, "requests is not rq");
  assert.deepEqual(ledger.tables, [], "orphaned model is not a running table");
  assert.deepEqual(ledger.routes, [], "unmounted APIRouter is not exposed");
  assert.ok(scan.semantic.unresolved.some((gap) => gap.kind === "unmounted-router"));
  const admin = byPath(scan, "services/admin");
  assert.deepEqual(admin.routes.sort(), ["GET /health", "RESOURCES /orders"]);
  assert.deepEqual(admin.tables, ["orders"]);
  assert.equal(admin.role, "service");
  const reviews = byPath(scan, "services/reviews");
  assert.deepEqual(reviews.routes, [], "no configured ROOT_URLCONF");
  assert.deepEqual(reviews.tables, [], "no installed-app registration");
  const mobile = byPath(scan, "mobile");
  assert.equal(mobile.role, "mobile");
  assert.deepEqual(mobile.manifests.sort(), ["Gemfile", "build.gradle", "pubspec.yaml"], "the android shell folds into the Flutter app");
  const cli = byPath(scan, "cli/shopctl");
  assert.equal(cli.role, "cli");
  assert.deepEqual(cli.deps, ["clap", "reqwest"], "[package] keys are not dependencies");
  assert.deepEqual(scan.infra.procfiles[0].processes.map((p) => p.name), ["web", "worker"]);
});

test("Helm templates, kustomize, broken multi-document YAML, and duplicate manifests", () => {
  const scan = scanProject(copy("k8s-helm"));
  const [chart] = scan.infra.helm;
  assert.equal(chart.name, "shop");
  assert.deepEqual(chart.kinds, ["Deployment", "Ingress"], "Go templates are read by line, not parsed");
  assert.deepEqual(chart.subcharts, ["postgresql"]);
  assert.deepEqual(chart.components, ["checkout(checkout)"]);
  assert.deepEqual(scan.infra.kustomize.map((k) => [k.dir, k.namespace]), [["k8s/base", "shop"], ["k8s/overlays/prod", "shop-prod"]]);
  const kinds = scan.infra.k8s.map((o) => `${o.kind}/${o.name}`).sort();
  assert.deepEqual(kinds, ["ConfigMap/orders-config", "Deployment/orders", "Ingress/public", "NetworkPolicy/orders-from-gateway", "Service/orders"], "the broken document is skipped; the rest of its file still counts");
  const orders = scan.infra.k8s.find((o) => o.kind === "Deployment");
  assert.equal(orders.copies, 2, "base/ and release/ copies are one object");
  assert.deepEqual(orders.env, ["PAYMENTS_URL=http://payments:9000", "DATABASE_URL=postgres://orders-db:5432/orders"]);
  const lines = boundaries(scan);
  for (const expected of [
    "k8s namespaces: shop, shop-prod",
    "exposed: Service orders type LoadBalancer ports 80",
    "network policy orders-from-gateway: app=orders <- app=gateway",
    "public entry: Ingress public (ns shop) hosts api.example.com routes /orders->orders",
    "public entry: helm shop ingress shop.example.com",
    "terraform network (infra/main.tf): aws_vpc.main aws_subnet.private",
  ]) assert.ok(lines.includes(expected), expected);
  assert.equal(scan.infra.terraform[0].modules[0].name, "eks");
  // An infrastructure-only repository is still an existing project.
  assert.equal(isExistingProject(copy("k8s-helm")), true);
});

test("a C project without a package manifest is the root unit, and its docs are not", () => {
  const scan = scanProject(copy("c-project", { git: true }));
  const root = byPath(scan, ".");
  assert.equal(root.manifest, "Makefile");
  assert.equal(root.role, "cli");
  assert.equal(root.files, 11);
  assert.equal(byPath(scan, "docs").role, "docs");
  assert.deepEqual(pickUnits(scan).map((unit) => unit.path), ["."]);
});

test("file listing: dependency and generated dirs, binaries, symlink loops, caps, submodules, non-git trees", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sp-crawl-big-"));
  const write = (file, text = "x") => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write("package.json", JSON.stringify({ name: "big", scripts: { start: "node a.js" }, dependencies: { express: "4" } }));
  for (let i = 0; i < 400; i += 1) write(`src/mod${String(i).padStart(3, "0")}/file.js`, `export const n = ${i};\n`);
  write("zzz/service/package.json", JSON.stringify({ name: "late-service", dependencies: { fastify: "4" } }));
  write("zzz/service/server.js", "app.get('/late', h);\n");
  write("node_modules/dep/index.js");
  write("vendor/lib/x.go");
  write("assets/logo.png");
  write("public/app.min.js");
  write("api/demo.pb.go");
  fs.mkdirSync(path.join(root, "loop"));
  fs.symlinkSync(root, path.join(root, "loop", "back"));
  // Not a git tree: a bounded, symlink-safe walk.
  const started = Date.now();
  const walked = listFiles(root);
  assert.ok(Date.now() - started < 5000);
  assert.equal(walked.some((file) => /node_modules|vendor|\.png$|\.min\.js$|\.pb\.go$|loop\//.test(file)), false);
  // A cap keeps manifests first, so late directories still become units.
  const capped = listFiles(root, 50);
  assert.equal(capped.length, 50);
  assert.ok(capped.includes("zzz/service/package.json"));
  const scan = scanProject(root, { maxFiles: 50 });
  assert.ok(scan.units.some((unit) => unit.path === "zzz/service"));

  // Submodule files are listed with the superproject's.
  const sub = copy("c-project", { git: true });
  const main = copy("turbo-monorepo", { git: true });
  execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendored-tool"], { cwd: main, stdio: "ignore" });
  fs.writeFileSync(path.join(main, "vendored-tool/src/new.c"), "int new_function(void) { return 1; }");
  fs.unlinkSync(path.join(main, "vendored-tool/src/lexer.c"));
  const files = listFiles(main);
  assert.ok(files.includes("vendored-tool/src/main.c"));
  assert.ok(files.includes("vendored-tool/src/new.c"));
  assert.equal(files.includes("vendored-tool/src/lexer.c"), false);
  assert.equal(files.includes("vendored-tool"), false);
});

test("the rendered map keeps boundaries when there are many units, and stays under budget", () => {
  const scan = scanProject(copy("turbo-monorepo"));
  for (let i = 0; i < 80; i += 1) {
    scan.units.push({ ...scan.units.find((unit) => unit.path === "apps/api"), path: `services/svc${i}`, name: `svc-${i}`, routes: Array.from({ length: 30 }, (_, r) => `GET /route/${r}`), deployedAs: [] });
  }
  const text = renderScan(scan, 6000);
  assert.ok(text.length <= 6000);
  assert.match(text, /boundaries:\n {2}k8s namespaces: shop/);
  assert.match(text, /public entry: compose web via traefik/);
  assert.match(text, /\(\+\d+ more/);
});

test("the unit reader gets entry points, routers, and schema first, and not the files of nested units", () => {
  const root = copy("turbo-monorepo");
  const scan = scanProject(root);
  const files = listFiles(root);
  const workspace = { ...byPath(scan, "."), entries: [] };
  const text = unitFiles(root, workspace, files, scan.units);
  assert.doesNotMatch(text, /apps\/api\/src\/server\.js/, "the workspace root does not read its packages' code");
  const api = unitFiles(root, byPath(scan, "apps/api"), files, scan.units, scan.semantic);
  const order = [...api.matchAll(/^--- (\S+)/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(order)].slice(0, 4), ["layout:", "apps/api/package.json", "apps/api/src/server.js", "apps/api/Dockerfile"]);
  assert.match(api, /Indexed facts:[^\n]*route: POST \/orders/);
});

function mockMeta(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const answer = respond(parsed, requests.length);
      if (answer?.status) {
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: answer.error || "boom" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: parsed.model, choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 400, completion_tokens: 80 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

const schemaName = (body) => body.response_format.json_schema.name;
const isSynthesis = (body) => schemaName(body) === "smartypants_design";
const isUnit = (body) => schemaName(body) === "smartypants_catchup_unit";
const isVerifier = (body) => schemaName(body) === "smartypants_evidence_verifier";
const unitNote = (name) => ({ name, blurb: "Runs registered entry points", what: "Provides the indexed unit's entry points", why: "Keeps its own runtime entry point separate", runs: "own process", tier: "api", zone: "", exposes: [], calls: [], intent: [] });
const node = (id, name, extra = {}) => ({ id, name, blurb: name, tier: "service", zone: "", kind: "component", grain: "component", parentId: "shop", shape: "service", what: `${name} handles its registered entry points`, why: `Separates ${name} from the other runtimes`, notes: [], ...extra });
const system = { id: "shop", name: "Shop", blurb: "Store", tier: "service", zone: "", kind: "system", grain: "system", parentId: "", shape: "service", what: "Contains the shop application parts", why: "One boundary for the declared runtime units", notes: [] };
const answer = (nodes, connections = []) => ({ isDesign: true, nodes, connections, removeNodeIds: [], removeConnectionIds: [], intent: [], toolCalls: [], claims: [] });
function cite(id, record) {
  assert.ok(record, `missing fixture evidence for ${id}`);
  return { id, status: "supported", subject: record.subject, relation: record.kind, object: record.object, evidenceIds: [record.id], explanation: "Fixture's actual indexed relationship" };
}
function fixtureRelations(root) {
  const snapshot = captureSnapshot(root);
  const semantic = scanProject(root, { files: [...snapshot.files.keys()] }).semantic;
  const files = new Map(semantic.symbols.map((symbol) => [symbol.id, symbol.file]));
  return investigationRelationships(snapshot, semantic).filter((r) => r.reachable || r.configured)
    .map((r) => ({ ...r, files: [...r.evidence.map((span) => span.file), ...[r.subject, r.object].filter((key) => files.has(key)).map((key) => files.get(key))] }));
}
function responder(root, drawing, { failUnit = null, reject = () => false, failSynthesis = false } = {}) {
  const records = fixtureRelations(root);
  const anchor = (id) => id === "cache" ? records.find((r) => r.kind === "configures-image" && r.object === "redis:7") : id === "web" ? records.find((r) => r.kind === "route" && r.unit === "apps/web") : records.find((r) => r.kind === "route" && r.unit === "apps/api");
  return (body) => {
    if (isVerifier(body)) return { verdicts: JSON.parse(body.messages[1].content).map((proof) => ({ id: proof.id, status: reject(proof) ? "unresolved" : proof.negative ? "contradicted" : "supported", reason: "Fixture verifier examines the provided source relationship" })) };
    if (isSynthesis(body)) {
      if (failSynthesis) return { status: 503, error: "overloaded" };
      const proposal = structuredClone(drawing);
      if (proposal.claims.length) return proposal;
      for (const item of proposal.nodes) if (anchor(item.id)) proposal.claims.push(cite(`node:${item.id}`, anchor(item.id)));
      proposal.intent.forEach((atom, i) => { if (atom.includes("cache.") && anchor("cache")) proposal.claims.push(cite(`intent:${i}`, anchor("cache"))); });
      return proposal;
    }
    const unit = body.messages[1].content.match(/<unit path="([^"]+)"/)?.[1];
    if (unit === failUnit) return { status: 500, error: "worker read failed" };
    // A sectioned unit is read one section at a time: cite only that section's own evidence.
    const section = body.messages[1].content.match(/<section path="([^"]+)" kind="([^"]+)"/);
    const shown = [...body.messages[1].content.matchAll(/^--- (.+?) \[\d+-\d+[;\]]/gm)].map((m) => m[1]);
    const inSection = (r) => !section || r.files.some((file) => shown.includes(file));
    const mine = records.filter((r) => r.unit === unit && inSection(r));
    const record = mine.find((r) => r.category === "entry" || r.category === "fact") || mine[0];
    return { ...unitNote(unit), toolCalls: [], claims: record ? [cite("unit", record)] : [] };
  };
}

async function withMeta(respond, fn) {
  const meta = await mockMeta(respond);
  const previous = process.env.META_BASE_URL;
  process.env.META_BASE_URL = meta.url;
  process.env.META_API_KEY ||= "test";
  try {
    return await fn(meta);
  } finally {
    meta.server.close();
    if (previous === undefined) delete process.env.META_BASE_URL;
    else process.env.META_BASE_URL = previous;
  }
}

function project() {
  const root = copy("turbo-monorepo", { git: true });
  fs.writeFileSync(path.join(root, "smartypants.config.json"), JSON.stringify({ flavor: "meta", depth: "auto", seed: true }));
  return root;
}
const catchup = (root) => quiet(() => handleHook({ cwd: root, event: { type: "catchup" }, timeoutMs: 20000 }));

test("catch-up: a failed unit does not stop the run, and progress names each unit's outcome", async () => {
  const root = project();
  const drawing = answer([system, node("api", "Orders API"), node("web", "Shop Web", { tier: "frontend" })]);
  await withMeta(responder(root, drawing, { failUnit: "apps/worker" }), async (meta) => {
    const result = await catchup(root);
    assert.equal(result.error, null);
    assert.equal(result.designChanged, true);
    const units = meta.requests.filter(isUnit);
    assert.deepEqual([...new Set(units.map((body) => body.messages[1].content.match(/<unit path="([^"]+)"/)[1]))].sort(), ["apps/api", "apps/web", "apps/worker", "packages/db", "packages/ui"]);
    const synth = meta.requests.find(isSynthesis);
    assert.match(synth.messages[1].content, /unit apps\/worker \[worker\]: \(not read: Meta API 500/);
    const state = loadCatchup(root);
    assert.equal(state.state, "done");
    assert.equal(state.complete, false);
    assert.equal(state.unread, 1);
    assert.equal(state.units.find((unit) => unit.path === "apps/worker").status, "failed");
    assert.equal(state.units.filter((unit) => unit.status === "read").length, 4);
    assert.match(state.message, /from 4 of 5 code units/);
    assert.deepEqual(state.nodeIds.sort(), ["api", "shop", "web"]);
    assert.equal(process.env.SMARTYPANTS_BUILDING, undefined);
    assert.equal((await replayInvestigation(root, state.investigation)).verified, true);
  });
});

test("catch-up: a failed drawing leaves a clear failed state and the old diagram", async () => {
  const root = project();
  const before = applyDesign(emptyDesign(), answer([system, node("api", "Orders API")]), "component").design;
  saveDesign(root, before);
  await withMeta(responder(root, answer([]), { failSynthesis: true }), async () => {
    const result = await catchup(root);
    assert.match(result.error, /drawing failed after reading 5 of 5 units: Meta API 503/);
    const state = loadCatchup(root);
    assert.equal(state.state, "failed");
    assert.ok(state.calls >= 5);
    assert.ok(state.investigation);
    assert.deepEqual(loadDesign(root).nodes.map((n) => n.id).sort(), ["api", "shop"]);
  });
  await withMeta(responder(root, answer([])), async () => {
    const result = await catchup(root);
    assert.equal(result.error, null);
    assert.equal(loadCatchup(root).complete, false, "no grounded drawing cannot be declared complete");
    assert.deepEqual(loadDesign(root).nodes.map((n) => n.id).sort(), ["api", "shop"]);
  });
});

test("catch-up: missing evidence retires generated parts only after complete successful coverage", async () => {
  const root = project();
  const first = answer([system, node("api", "Orders API"), node("cache", "Cart Cache (Redis)", { tier: "cache", shape: "cache", what: "Declares Redis 7 as a service", why: "Runs Redis separately from the API" })]);
  first.intent = ["D cache.backend redis", "D cache.policy redis"];
  saveIntent(root, rememberAtoms(loadIntent(root), ["D cache.policy user-selected"], { source: "user" }).intent);
  await withMeta(responder(root, first), () => catchup(root));
  assert.equal(loadIntent(root).atoms.find((a) => a.s === "cache.backend").src, "code");
  assert.equal(loadIntent(root).atoms.find((a) => a.s === "cache.policy").v, "user-selected");
  assert.equal(loadCatchup(root).complete, true);
  const design = loadDesign(root);
  design.nodes.find((n) => n.id === "api").x = 420;
  design.nodes.find((n) => n.id === "api").y = 99;
  saveDesign(root, applyDesign(design, answer([node("billing", "Billing Service")]), "component").design);
  const file = path.join(root, "docker-compose.yml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("depends_on: [db, redis]", "depends_on: [db]").replace("  redis:\n    image: redis:7\n    networks: [data]\n", ""));
  const second = answer([system, node("api", "Orders API", { blurb: "Serves orders" })]);
  await withMeta(responder(root, second, { failUnit: "apps/worker" }), async () => {
    await catchup(root);
    assert.equal(loadCatchup(root).complete, false);
    assert.ok(loadDesign(root).nodes.some((n) => n.id === "cache"), "unread unit prevents stale deletion");
    assert.ok(loadIntent(root).atoms.some((a) => a.s === "cache.backend"), "partial scan preserves prior code intent");
  });
  await withMeta(responder(root, second), async (meta) => {
    const result = await catchup(root);
    assert.equal(result.error, null);
    assert.match(meta.requests.find(isSynthesis).messages[1].content, /api\|component\|shop\|/);
    assert.equal(loadCatchup(root).complete, true);
  });
  const after = loadDesign(root);
  assert.deepEqual(after.nodes.map((n) => n.id).sort(), ["api", "billing", "shop"]);
  assert.equal(after.nodes.find((n) => n.id === "api").x, 420);
  const state = loadCatchup(root);
  assert.equal(state.runs, 3);
  assert.deepEqual(state.retired.nodes, ["cache"]);
  assert.deepEqual(state.retired.intent, ["D cache.backend"]);
  assert.equal(loadIntent(root).atoms.some((a) => a.s === "cache.backend"), false);
  assert.equal(loadIntent(root).atoms.find((a) => a.s === "cache.policy").v, "user-selected");
  assert.deepEqual(state.nodeIds.sort(), ["api", "shop"]);
  assert.equal((await replayInvestigation(root, state.investigation)).verified, true);
});

test("init treats an infrastructure-only repository as existing, and a near-empty one as new", () => {
  const infra = copy("k8s-helm", { git: true });
  assert.equal(installProject(infra, { flavor: "meta" }).existing, true);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "sp-crawl-empty-"));
  fs.writeFileSync(path.join(empty, "index.js"), "console.log(1);\n");
  assert.equal(installProject(empty, { flavor: "meta" }).existing, false);
});

test("catch-up rejects unsupported assertions, even with a valid source span", async () => {
  const root = project();
  const drawing = answer([system, node("api", "Orders API"), node("cache", "Cart Cache (Redis)")], [{ id: "fabricated", fromId: "api", toId: "cache", kind: "data", label: "writes encrypted carts" }]);
  const records = fixtureRelations(root);
  drawing.claims = [cite("node:shop", records.find((r) => r.kind === "route")), cite("node:api", records.find((r) => r.kind === "route" && r.unit === "apps/api")), cite("node:cache", records.find((r) => r.kind === "configures-image" && r.object === "redis:7")), cite("flow:fabricated", records.find((r) => r.kind === "configures-image" && r.object === "redis:7"))];
  await withMeta(responder(root, drawing), async () => {
    const result = await catchup(root);
    assert.equal(result.error, null);
    assert.deepEqual(loadDesign(root).connections, []);
    const state = loadCatchup(root);
    assert.equal(state.complete, false);
    const trace = loadTrace(root, state.investigation);
    assert.equal(trace.claims.find((claim) => claim.id === "flow:fabricated").status, "unresolved");
  });
});

test("catch-up with no relationship-supported baseline fails before seeding", async () => {
  const root = project();
  await withMeta(responder(root, answer([system]), { reject: () => true }), async () => {
    const result = await catchup(root);
    assert.match(result.error, /no relationship-supported architecture/);
    assert.equal(loadDesign(root).nodes.length, 0);
    assert.equal(loadCatchup(root).state, "failed");
    assert.ok(loadCatchup(root).cost > 0);
    assert.ok(loadStats(root).calls.builder > 0);
  });
});

test("all runtime units are picked, not only the first ten", () => {
  const units = Array.from({ length: 14 }, (_, i) => ({ path: `apps/runtime-${i}`, name: `runtime-${i}`, role: "worker", files: 1, tags: [], tables: [], routes: [], topics: [], deps: [], deployedAs: [], links: [], usedBy: [] }));
  assert.equal(pickUnits({ units }).length, 14);
});

test("catch-up keeps design intact when the worktree changes during synthesis", async () => {
  const root = project();
  const drawing = answer([system, node("api", "Orders API")]);
  const respond = responder(root, drawing);
  let changed = false;
  await withMeta((body) => {
    const value = respond(body);
    if (isSynthesis(body) && !changed) {
      changed = true;
      fs.appendFileSync(path.join(root, "apps/api/src/server.js"), "\n// changed while model investigated\n");
    }
    return value;
  }, async () => {
    const result = await catchup(root);
    assert.match(result.error, /source changed during catch-up/);
    assert.equal(result.designChanged, false);
    assert.equal(loadDesign(root).nodes.length, 0);
    const state = loadCatchup(root);
    assert.equal(state.state, "failed");
    assert.ok(state.investigation);
    assert.equal((await replayInvestigation(root, state.investigation)).reason, "snapshot-changed");
  });
});

test("catch-up reads a unit's evidence batches in parallel, bounded by concurrency", async () => {
  const root = copy("turbo-monorepo", { git: true });
  const server = path.join(root, "apps/api/src/server.js");
  const padding = Array.from({ length: 900 }, (_, i) => `  const step${i} = await Promise.resolve(${i}); // order line ${i} keeps the handler long`).join("\n");
  fs.writeFileSync(server, fs.readFileSync(server, "utf8").replace('app.post("/orders", async (req, res) => {\n', `app.post("/orders", async (req, res) => {\n${padding}\n`));
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "long handler"], { cwd: root, stdio: "ignore" });
  fs.writeFileSync(path.join(root, "smartypants.config.json"), JSON.stringify({ flavor: "meta", depth: "auto", seed: true, include: ["apps/api"], concurrency: 3 }));
  const respond = responder(root, answer([system, node("api", "Orders API")]));
  let inFlight = 0;
  let peak = 0;
  const requests = [];
  const http_ = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const unitCall = isUnit(parsed);
      if (unitCall) peak = Math.max(peak, ++inFlight);
      setTimeout(() => {
        if (unitCall) inFlight -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: parsed.model, choices: [{ finish_reason: "stop", message: { content: JSON.stringify(respond(parsed)) } }], usage: { prompt_tokens: 400, completion_tokens: 80 } }));
      }, 60);
    });
  });
  await new Promise((resolve) => http_.listen(0, "127.0.0.1", resolve));
  const previous = process.env.META_BASE_URL;
  process.env.META_BASE_URL = `http://127.0.0.1:${http_.address().port}/v1`;
  process.env.META_API_KEY ||= "test";
  try {
    const result = await catchup(root);
    assert.equal(result.error, null);
    const batches = new Set(requests.filter(isUnit).filter((b) => b.messages[1].content.includes('<unit path="apps/api"')).map((b) => b.messages[1].content.match(/Evidence batch (\d+)\/(\d+)/).slice(1).join("/")));
    assert.ok(batches.size >= 4, `expected several apps/api batches, got ${[...batches]}`);
    assert.equal(peak, 3);
    const state = loadCatchup(root);
    assert.equal(state.state, "done");
    assert.equal(state.units.find((unit) => unit.path === "apps/api").batches, batches.size);
  } finally {
    http_.close();
    if (previous === undefined) delete process.env.META_BASE_URL;
    else process.env.META_BASE_URL = previous;
  }
});

// A package of many modules is read one module at a time, never its tests,
// benchmarks, or UI; synthesis draws only from the verified section notes.
function sectionResponder(root) {
  const records = fixtureRelations(root);
  return (body) => {
    if (isVerifier(body)) return { verdicts: JSON.parse(body.messages[1].content).map((proof) => ({ id: proof.id, status: proof.negative ? "contradicted" : "supported", reason: "Fixture verifier examines the provided source" })) };
    const prompt = body.messages[1].content;
    if (isSynthesis(body)) {
      const notes = new Map([...prompt.matchAll(/evidence (section:\S+) \(subject "([^"]+)", relation "describes", object "([^"]+)"\)/g)].map((m) => [m[2], { id: m[1], subject: m[2], object: m[3] }]));
      const cite = (claim, note) => ({ id: claim, status: "supported", subject: note.subject, relation: "describes", object: note.object, evidenceIds: [note.id], explanation: "Verified section note" });
      const tool = { ...system, id: "tool", name: "Tool", what: "Runs the pipeline steps from the command line", why: "One console script owns the run" };
      const store = node("store", "Result Store", { parentId: "tool", what: "Writes results to a local file", why: "Keeps persistence apart from the steps" });
      const proposal = answer([tool, store]);
      proposal.claims.push(cite("node:tool", notes.get(".#configuration")), cite("node:store", notes.get("src/tool/store")));
      return proposal;
    }
    const section = prompt.match(/<section path="([^"]+)" kind="([^"]+)">/)[1];
    const shown = [...prompt.matchAll(/^--- (.+?) \[\d+-\d+[;\]]/gm)].map((m) => m[1]);
    const record = records.find((r) => r.files.some((file) => shown.includes(file)));
    const claim = { id: "unit", status: "supported", subject: record.subject, relation: record.kind, object: record.object, evidenceIds: [record.id], explanation: "Section's own relationship" };
    return { ...unitNote(section), toolCalls: [], claims: [claim] };
  };
}

test("catch-up reads a package one module at a time, only the included source", async () => {
  const root = copy("python-package", { git: true });
  await withMeta(sectionResponder(root), async (meta) => {
    const result = await catchup(root);
    assert.equal(result.error, null);
    const readers = meta.requests.filter(isUnit).map((body) => body.messages[1].content);
    const modules = ["src/tool/cli.py", ...Array.from({ length: 13 }, (_, i) => `src/tool/m${String(i + 1).padStart(2, "0")}.py`), "src/tool/store"];
    const sections = readers.map((prompt) => {
      assert.equal(prompt.match(/<section /g).length, 1, "each reader sees exactly one section");
      return prompt.match(/<section path="([^"]+)"/)[1];
    });
    assert.deepEqual([...new Set(sections)].sort(), [".#configuration", ...modules].sort());
    for (const prompt of readers) {
      const section = prompt.match(/<section path="([^"]+)"/)[1];
      const shown = [...prompt.matchAll(/^--- (.+?) \[\d+-\d+[;\]]/gm)].map((m) => m[1]);
      assert.ok(shown.length, `${section} shows source`);
      for (const file of shown) assert.ok(section === ".#configuration" ? file === "pyproject.toml" : file === section || file.startsWith(`${section}/`), `${section} reader was shown ${file}`);
    }
    for (const body of meta.requests) {
      const text = JSON.stringify(body.messages);
      for (const outside of ["tests/test_cli.py", "benchmarks/bench.py", "ui/src/App.tsx", "ui/package.json"]) assert.equal(text.includes(outside), false, `${outside} reached a model`);
    }
    const state = loadCatchup(root);
    assert.equal(state.state, "done");
    assert.deepEqual(state.units[0].sections.map((s) => [s.path, s.status]).sort(), [".#configuration", ...modules].sort().map((p) => [p, "read"]));
    assert.deepEqual(loadDesign(root).nodes.map((n) => n.name).sort(), ["Result Store", "Tool"]);
    assert.equal((await replayInvestigation(root, state.investigation)).verified, true);
    // A cited note must be exactly a claim the run verified.
    const trace = loadTrace(root, state.investigation);
    const snapshot = captureSnapshot(root);
    const context = { semantic: scanProject(root, { files: [...snapshot.files.keys()] }).semantic };
    assert.equal(verifyInvestigationClaims(snapshot, trace, context), true);
    const step = trace.steps.find((s) => s.tool === "validate" && s.input.notes);
    step.input.notes[0].claimId = "calls:0"; // same proof text; no verified claim behind it
    assert.equal(verifyInvestigationClaims(snapshot, trace, context), false);
  });
});
