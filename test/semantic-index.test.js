import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanProject, listFiles } from "../src/scan.js";
import { codeEvidence } from "../src/evidence.js";
import { unitFileBatches } from "../src/catchup.js";

function project(t, files, tracked = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sp-semantic-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, contents] of Object.entries(files)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  execFileSync("git", ["init", "-q", root]);
  if (tracked.length) execFileSync("git", ["-C", root, "add", ...tracked]);
  return root;
}

test("configured launch follows actual imported registration and scoped helpers, not an abandoned complete server", (t) => {
  const root = project(
    t,
    {
      "package.json": JSON.stringify({
        name: "dispatch",
        scripts: { start: "node bootstrap.js" },
        dependencies: { express: "*" },
      }),
      "bootstrap.js": `import express from 'express';
import { wire } from './routes.js';
const app = express();
wire(app);
app.listen(3000);`,
      "routes.js": `export function wire(router) {
  function attach() { router.get('/health', () => {}); }
  const staleClosure = () => router.get('/dormant-closure', () => {});
  attach();
  if (false) router.get('/false-branch', () => {});
  // router.post('/comment', () => {});
  const documentation = "router.post('/quoted', example)";
  router.post('/accepted', () => {});
  return;
  router.get('/after-return', () => {});
}
function old(router) { router.get('/dormant', () => {}); }
`,
      "archived.js": `import express from 'express';
const app = express();
app.get('/obsolete', () => {});
app.listen(5000);`,
      "bad.php": "<?php // not a supported grammar\n",
    },
    ["package.json", "bootstrap.js"],
  );
  const scan = scanProject(root);
  assert.deepEqual(scan.units[0].routes.sort(), [
    "GET /health",
    "POST /accepted",
  ]);
  assert.equal(scan.units[0].reachableFiles.includes("archived.js"), false);
  assert.ok(
    scan.semantic.symbols.some((s) => s.name === "attach" && s.reachable),
  );
  assert.ok(
    scan.semantic.symbols.some(
      (s) => s.name === "staleClosure" && !s.reachable,
    ),
  );
  assert.ok(scan.semantic.coverage.unsupported.includes("bad.php"));
  assert.ok(scan.semantic.coverage.unrooted.includes("archived.js"));
  const health = scan.semantic.facts.find((f) => f.value === "GET /health");
  assert.ok(
    health.source.file === "routes.js" && health.source.startLine === 2,
  );
  const ev = codeEvidence(root, {
    phrase: "attach health",
    semantic: scan.semantic,
  });
  assert.ok(
    ev.spans.some((span) => span.file === "routes.js" && span.startLine === 2),
  );
  assert.ok(
    ev.spans.some((span) => span.file === "bootstrap.js"),
    "caller chain includes registration in bootstrap",
  );
  assert.doesNotMatch(ev.text, /obsolete/);
});

test("typed network and messaging flows derive from executable SDK calls, not literals or unused declarations", (t) => {
  const root = project(t, {
    "package.json": JSON.stringify({
      name: "exchange",
      scripts: { start: "node dispatch.js" },
      dependencies: { kafkajs: "*", bullmq: "*" },
    }),
    "dispatch.js": `import { Kafka } from 'kafkajs';
import { Worker } from 'bullmq';
const producer = new Kafka({ brokers: [] }).producer();
await producer.send({ topic: 'accepted.order', messages: [] });
new Worker('packing', async (job) => fetch('https://fulfillment.acme.net/orders'));
const fake = 'https://unrelated.acme.net/manual';
function old() { producer.send({topic: 'retired.order', messages: []}); }
const dynamicModule = process.env.PLUGIN;
await import(dynamicModule);`,
  });
  const scan = scanProject(root);
  const fact = (kind, value) =>
    scan.semantic.facts.find((f) => f.kind === kind && f.value === value);
  assert.ok(fact("publishes", "accepted.order"));
  assert.ok(fact("consumes", "packing"));
  assert.ok(fact("calls", "fulfillment.acme.net"));
  assert.equal(fact("calls", "unrelated.acme.net"), undefined);
  assert.equal(fact("publishes", "retired.order"), undefined);
  assert.ok(
    scan.semantic.unresolved.some(
      (u) => u.kind === "dynamic-import" && u.source.file === "dispatch.js",
    ),
  );
});

test("a complete later symbol body is retrieved in batches rather than lost on a per-file prefix cap", (t) => {
  const lines = Array.from(
    { length: 900 },
    (_, i) => `const data${i} = ${i};`,
  ).join("\n");
  const hugeBody = Array.from(
    { length: 700 },
    (_, i) => `  const work${i} = "${"x".repeat(48)}";`,
  ).join("\n");
  const root = project(t, {
    "package.json": JSON.stringify({ scripts: { start: "node main.js" } }),
    "main.js": `import { reconcile } from './engine.js';\nreconcile();`,
    "engine.js": `${lines}\nexport function reconcile() {\n${hugeBody}\n  const result = 'exact-last-body-line';\n  return result;\n}\n`,
  });
  const files = listFiles(root),
    scan = scanProject(root),
    unit = scan.units[0];
  const batches = unitFileBatches(root, unit, files, scan.units, scan.semantic);
  assert.ok(batches.length > 1);
  assert.ok(batches.every((b) => b.length <= 14000));
  assert.ok(
    batches.some(
      (b) => b.includes("exact-last-body-line") && b.includes("1604: }"),
    ),
  );
  assert.ok(batches.some((b) => b.includes("continuation 2/")));
  const evidence = codeEvidence(root, {
    phrase: "reconcile",
    semantic: scan.semantic,
  });
  assert.ok(
    evidence.batches.some((batch) => batch.includes("exact-last-body-line")),
  );
  assert.ok(evidence.text.length <= 24000);
  assert.match(evidence.text, /additional source windows/);
  assert.ok(
    evidence.spans.some((s) => s.file === "main.js" && s.startLine === 2),
  );
  assert.ok(
    evidence.spans.some(
      (s) =>
        s.file === "engine.js" && s.startLine === 901 && s.endLine === 1604,
    ),
  );
});

test("manifest-declared workspaces and dev/type-only imports do not create live links; actual re-exported function does", (t) => {
  const root = project(t, {
    "package.json": JSON.stringify({
      private: true,
      workspaces: ["apps/*", "packages/*"],
    }),
    "apps/web/package.json": JSON.stringify({
      scripts: { start: "tsx main.ts" },
      dependencies: { "@x/lib": "workspace:*" },
      devDependencies: { "@x/types": "workspace:*" },
    }),
    "apps/web/main.ts":
      "import { run } from '@x/lib'; import type { Shared } from '@x/types'; run();\n",
    "packages/lib/package.json": JSON.stringify({
      name: "@x/lib",
      exports: "./index.ts",
    }),
    "packages/lib/index.ts": "export * from './worker.js';\n",
    "packages/lib/worker.ts": "export function run() { return 42; }\n",
    "packages/types/package.json": JSON.stringify({
      name: "@x/types",
      exports: "./index.ts",
    }),
    "packages/types/index.ts": "export type Shared = string;\n",
  });
  const scan = scanProject(root);
  const web = scan.units.find((u) => u.path === "apps/web");
  assert.deepEqual(web.declaredLinks.sort(), [
    "packages/lib",
    "packages/types",
  ]);
  assert.deepEqual(web.links, ["packages/lib"]);
  assert.ok(
    scan.semantic.edges.some(
      (e) =>
        e.kind === "call" &&
        e.target.includes("packages/lib/worker.ts") &&
        e.target.endsWith(":run"),
    ),
  );
});

test("mounted router path is composed with a real registration span; quoted SQL cannot create fake tables", (t) => {
  const root = project(t, {
    "package.json": JSON.stringify({
      scripts: { start: "node main.js" },
      dependencies: { express: "*", pg: "*" },
    }),
    "main.js": `import express from 'express';
import router from './router.js';
const app = express();
app.use('/v2', router);
app.listen(3000);`,
    "router.js": `import express from 'express';
import pg from 'pg';
const db = new pg.Pool();
const router = express.Router();
router.get('/records', () => db.query("SELECT 'FROM nonexistent' FROM records /* JOIN fake */"));
export default router;`,
  });
  const scan = scanProject(root);
  assert.deepEqual(scan.units[0].routes, ["GET /v2/records"]);
  assert.deepEqual(scan.units[0].tables, ["records"]);
  const route = scan.semantic.facts.find((f) => f.kind === "route");
  assert.deepEqual(
    route.evidence.map((span) => [span.file, span.startLine]),
    [
      ["router.js", 5],
      ["main.js", 4],
    ],
  );
});

test("active core HTTP server records exact/prefix request predicates and admits mixed dispatch gaps", (t) => {
  const root = project(t, {
    "package.json": JSON.stringify({ name: "local-tool", bin: "./cli.js" }),
    "cli.js": `import http from 'node:http';
const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (req.method === 'POST' && url.startsWith('/submit')) return;
  if (url === '/health') return;
  if (url === process.env.DYNAMIC_ROUTE || url.startsWith('/other')) return;
  const fake = "if (req.url === '/fake')";
});
server.listen(3000);`,
  });
  const scan = scanProject(root);
  assert.equal(scan.units[0].role, "cli");
  assert.deepEqual(scan.units[0].routes, [
    "POST /submit [prefix]",
    "ANY /health",
  ]);
  assert.ok(
    scan.semantic.facts.some(
      (f) =>
        f.kind === "route" && f.match === "exact" && f.evidence.length === 3,
    ),
  );
  assert.ok(
    scan.semantic.unresolved.some(
      (gap) =>
        gap.kind === "unresolved-http-dispatch" && gap.source.startLine === 6,
    ),
  );
  const self = scanProject(new URL("../", import.meta.url).pathname).units.find(
    (u) => u.path === ".",
  );
  assert.equal(self.role, "cli");
  assert.ok(self.routes.includes("POST /deeper [prefix]"));
  assert.ok(self.routes.includes("ANY /intent.json [prefix]"));
  assert.equal(
    self.routes.some((r) => r.includes("/orders") || r.includes("/products")),
    false,
  );
});

test("unresolved configured launch does not promote an unrelated runnable candidate", (t) => {
  const root = project(t, {
    "package.json": JSON.stringify({
      scripts: { start: "node missing.js" },
      dependencies: { express: "*" },
    }),
    "archive.js": `import express from 'express'; const app=express(); app.get('/archived',()=>{}); app.listen(8080);`,
  });
  const scan = scanProject(root);
  assert.deepEqual(scan.units[0].routes, []);
  assert.equal(scan.semantic.coverage.entryGaps[0].declared, "missing.js");
  assert.equal(scan.semantic.unresolved[0].kind, "unresolved-entry");
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ dependencies: { express: "*" } }),
  );
  const candidate = scanProject(root);
  assert.equal(candidate.semantic.entries[0].inferred, true);
  assert.equal(
    candidate.semantic.facts.find((f) => f.kind === "route").inferred,
    true,
  );
});

test("Python import does not execute another module's guarded CLI body", (t) => {
  const root = project(t, {
    "pyproject.toml": `[project]\nname = "demo"\ndependencies = []\n`,
    Procfile: "web: python main.py\n",
    "main.py":
      "from helper import use\nif __name__ == '__main__':\n    use()\n",
    "helper.py":
      "import os\ndef use():\n    return os.environ['LIVE_VALUE']\nif __name__ == '__main__':\n    os.environ['ARCHIVED_VALUE']\n",
  });
  const scan = scanProject(root);
  assert.deepEqual(scan.units[0].env, ["LIVE_VALUE"]);
  assert.ok(
    scan.semantic.symbols.some(
      (s) => s.file === "helper.py" && s.mainGuard && !s.reachable,
    ),
  );
});

test("a decorated Python method is indexed under its class, with its calls", (t) => {
  const root = project(t, {
    "pyproject.toml": `[project]\nname = "demo"\ndependencies = []\n`,
    "app.py":
      "def metered(f):\n    return f\n\ndef extract(text):\n    return text.split()\n\nclass Memory:\n    def plain(self):\n        return 1\n\n    @metered\n    async def ingest(self, text):\n        return extract(text)\n\n    @staticmethod\n    def helper():\n        return 2\n",
  });
  const { symbols, edges } = scanProject(root).semantic;
  const memory = symbols.find((s) => s.name === "Memory");
  const ingest = symbols.find((s) => s.name === "ingest");
  assert.ok(ingest, "the decorated async method is a symbol");
  assert.equal(ingest.parent, memory.id);
  assert.deepEqual([ingest.startLine, ingest.endLine], [11, 13], "its span starts at the decorator");
  assert.ok(symbols.some((s) => s.name === "helper" && s.parent === memory.id));
  const extract = symbols.find((s) => s.name === "extract");
  assert.ok(edges.some((e) => e.kind === "call" && e.source === ingest.id && e.target === extract.id), "its body's calls are edges");
});
