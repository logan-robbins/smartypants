// Labeled route corpus. The optional argument points at a baseline checkout.
// Run the same cases against both revisions and compare all three counts.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const checkout = process.argv[2] ? path.resolve(process.argv[2]) : project;
const { scanProject } = await import(pathToFileURL(path.join(checkout, "src/scan.js")).href);
const generated = {
  "package.json": JSON.stringify({ name: "dispatch", type: "module", scripts: { start: "node bootstrap.js" }, dependencies: { express: "*" } }),
  "bootstrap.js": `import express from 'express';
import { register } from './listeners.js';
const app = express();
register(app);
app.listen(3000);`,
  "listeners.js": `export function register(router) {
  router.get('/ping', (_, response) => response.end('ok'));
  // router.get('/pre-v1', oldHandler);
  const example = "router.post('/manual', sample)";
  router.post('/inbox', (_, response) => response.end('accepted'));
}
function obsolete(router) {
  router.get('/decommissioned', () => {});
}`,
  "billing.js": `import express from "express";
const router = express.Router();
router.get('/retired-invoice', () => {});`,
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-eval-"));
const scores = [];
function score(name, actual, expected) {
  const got = new Set(actual);
  const want = new Set(expected);
  scores.push({ name,
    correct: [...want].filter((route) => got.has(route)).sort(),
    falseClaims: [...got].filter((route) => !want.has(route)).sort(),
    missed: [...want].filter((route) => !got.has(route)).sort() });
}
try {
  execFileSync("git", ["init", "-q", root]);
  for (const [file, text] of Object.entries(generated)) fs.writeFileSync(path.join(root, file), text);
  execFileSync("git", ["-C", root, "add", "bootstrap.js", "package.json"]);
  score("untracked registration, comment, example string, dormant symbol and orphaned module",
    scanProject(root).units.flatMap((unit) => unit.routes), ["GET /ping", "POST /inbox"]);
  const fixtures = path.join(project, "test/fixtures/polyglot");
  const polyglot = scanProject(fixtures);
  for (const [unit, expected] of Object.entries({
    "services/cart": ["GET /cart/{id}"],
    "services/search": ["GET /search", "POST /reindex"],
    "services/admin": ["GET /health", "RESOURCES /orders"],
    "services/ledger": [],
    "services/reviews": [],
  })) {
    score(unit, polyglot.units.find((part) => part.path === unit)?.routes || [], expected);
  }
  // A router definition becomes an endpoint only when its application mounts it.
  const mounted = path.join(root, "mounted");
  fs.cpSync(path.join(fixtures, "services/ledger"), mounted, { recursive: true });
  fs.appendFileSync(path.join(mounted, "ledger/main.py"), "\napp.include_router(router)\n");
  fs.writeFileSync(path.join(mounted, "Procfile"), "web: uvicorn ledger.main:app\n");
  score("mounted FastAPI router", scanProject(mounted).units.flatMap((u) => u.routes), ["POST /entries"]);
  // Explicit application wiring for an otherwise isolated Django URL table.
  const site = path.join(root, "site");
  fs.cpSync(path.join(fixtures, "services/reviews"), site, { recursive: true });
  fs.writeFileSync(path.join(site, "reviews/settings.py"), 'ROOT_URLCONF = "reviews.urls"\n');
  fs.writeFileSync(path.join(site, "reviews/wsgi.py"), 'import os\nfrom django.core.wsgi import get_wsgi_application\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "reviews.settings")\napplication = get_wsgi_application()\n');
  fs.writeFileSync(path.join(site, "reviews/views.py"), 'from django.http import HttpResponse\ndef index(request): return HttpResponse("ok")\n');
  const urls = path.join(site, "reviews/urls.py");
  fs.writeFileSync(urls, "from . import views\n" + fs.readFileSync(urls, "utf8"));
  fs.writeFileSync(path.join(site, "Procfile"), "web: gunicorn reviews.wsgi:application\n");
  score("configured Django URL table", scanProject(site).units.flatMap((u) => u.routes), ["ANY /reviews/"]);
  // Score the known commerce decoys independently of the canvas's actual URL predicates.
  const commerce = new Set(["POST /orders", "GET /orders/:id", "GET /products"]);
  const self = scanProject(project).units.find((unit) => unit.path === ".");
  score("evaluation data in Smartypants itself", self.routes.filter((route) => commerce.has(route)), []);
  const canvas = [
    "ANY /design.json [prefix]", "ANY /design.mmd [prefix]", "ANY /intent.json [prefix]", "ANY /stats.json [prefix]",
    "POST /catchup [prefix]", "POST /deeper [prefix]", "POST /positions [prefix]",
  ];
  score("canvas HTTP dispatch", self.routes.filter((route) => canvas.includes(route)), canvas);
  const count = (field) => scores.reduce((sum, caseScore) => sum + caseScore[field].length, 0);
  const correct = count("correct");
  const falseClaims = count("falseClaims");
  const missed = count("missed");
  console.log(JSON.stringify({ scores, correct, falseClaims, missed,
    precision: correct + falseClaims ? correct / (correct + falseClaims) : null,
    recall: correct / (correct + missed) }, null, 2));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
