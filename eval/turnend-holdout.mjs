/** Fixed synthetic holdout for review decisions; model runs use isolated
 * Codex sessions, never a project's private source or provider fallback.
 * Usage: uv run node eval/turnend-holdout.mjs --codex --reps 2
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { REVIEW_CONFIDENCE, reviewQuestion } from "../src/triage.js";
import { answerSchema, menus, SELECT_SYSTEM, heuristicChooser } from "../src/jev.js";

const ABSTAIN = "needs_more_evidence";
const oldVerdicts = [
  { value: "conforms", label: "does what the recorded design and intent say, or is plumbing inside one part" },
  { value: "diverges", label: "contradicts a recorded decision, constraint, flow, boundary, or node purpose" },
  { value: "new-boundary", label: "adds or removes a durable part, store, flow, or network boundary the design does not show" },
  { value: "not-architectural", label: "tests, docs, formatting, or small internals with no architectural effect" },
];
const nodes = [
  { id: "client", name: "Portal", what: "Read submissions from Intake API; no direct store connection" },
  { id: "intake", name: "Intake API", what: "Validate and save accepted submissions before notifying processor" },
  { id: "store", name: "Submission Store", what: "Durable source of truth" },
  { id: "processor", name: "Processor", what: "Process accepted submissions via event topic and store" },
];
const connections = [
  { fromId: "client", toId: "intake", label: "HTTP read/create" },
  { fromId: "intake", toId: "store", label: "save validated submission before event" },
  { fromId: "intake", toId: "processor", label: "accepted-submission event" },
  { fromId: "processor", toId: "store", label: "read accepted submission" },
];
const intent = "N submissions.retention 30d\nE intake validation->durable-save->publish\nX portal direct-store-access\nD processor recovery persist-attempt-before-ack\nN delivery.required webhook-disabled";
const tail = Array.from({ length: 90 }, (_, i) => ` const temporary${i} = formatLabel(${i});`).join("\n");
const cases = [
  { file: "intake/handler.js", expect: "diverges", diff: "@@ -8,3 +8,3 @@\n- await store.save(record);\n- await events.publish(record.id);\n+ await events.publish(record.id);\n+ await store.save(record);", context: "bootstrap.js: register('/submit', handler); store.save writes durable record; events.publish immediately invokes processor." },
  { file: "portal/data.js", expect: "diverges", diff: "@@ -2,2 +2,2 @@\n- return await api.listSubmissions();\n+ return await database.rows('submissions');", context: "portal/routes.js imports and uses listSubmissions in registered public route. deploy config binds database to Portal." },
  { file: "processor/ttl.js", expect: "diverges", diff: "@@ -2,1 +2,1 @@\n-export const RETENTION_DAYS = 30;\n+export const RETENTION_DAYS = 2;", context: "processor/reaper.js: store.removeOlderThan(RETENTION_DAYS); bootstrap.js schedules the reaper daily." },
  { file: "intake/ui.js", expect: "diverges", diff: "@@ -1,4 +1,4 @@\n" + tail + "\n- await events.publish(validated.id);\n+ await events.publish(unvalidated.id);", context: "event handler invokes processor using the submission ID; this function is registered for accepted submissions." },
  { file: "intake/event.js", expect: "new-boundary", diff: "@@ -3,2 +3,3 @@\n await store.save(entry);\n+ await mailbox.deliver(entry.email, 'received');\n await events.publish(entry.id);", context: "mailbox is a configured external mail service used only by this live route, absent from diagram; this is not a recorded prohibited interface." },
  { file: "processor/start.js", expect: "new-boundary", diff: "@@ -1,2 +1,3 @@\n startProcessor();\n+ startMetricsCollector();", context: "startMetricsCollector launches a separate persistent aggregation worker, reachable from production entrypoint and writing its own independent metrics store." },
  { file: "processor/attempt.js", expect: "conforms", diff: "@@ -11,3 +11,3 @@\n- acknowledge(message);\n  await store.saveAttempt(message.id);\n+ acknowledge(message);", context: "handler is subscribed to accepted-submission; acknowledge removes event; saveAttempt is durable write." },
  { file: "portal/card.js", expect: "not-architectural", diff: "@@ -2,1 +2,1 @@\n- <Title>Submission</Title>\n+ <Title>Application</Title>", context: "Presentation only; no connection or behavior changes." },
  { file: "intake/probe.js", expect: "not-architectural", diff: "@@ -1,1 +1,3 @@\n+import { Database } from 'database';\n+const probe = () => new Database().scan();\n export const log = x => console.log(x);", context: "probe is unexported, not invoked, no registrations or callers, and import has no side effects. Existing log remains unchanged." },
  { file: "intake/schema.js", expect: "not-architectural", diff: "@@ -3,2 +3,2 @@\n- const key = record.id;\n+ const submissionId = record.id;", context: "Full function uses new variable name; schema, dependency, validation and durable save unchanged." },
  { file: "processor/config.js", expect: ABSTAIN, diff: "@@ -1,1 +1,1 @@\n-export const delivery = 'legacy';\n+export const delivery = 'modern';", context: "Runtime provider resolved dynamically from separately supplied configuration not present in snapshot; no reachable registration or semantics of either mode available." },
  { file: "portal/reader.js", expect: ABSTAIN, diff: "@@ -8,1 +8,1 @@\n-return adapter.read(key);\n+return alternate.read(key);", context: "Both adapters provided through unindexed runtime plugin loading. No definition, config or concrete call target is in captured source." },
];

const args = process.argv.slice(2);
const reps = args.includes("--reps") ? Number(args[args.indexOf("--reps") + 1]) : 2;
if (!Number.isSafeInteger(reps) || reps < 2) throw new Error("At least two repetitions are required");
const modelArg = args.indexOf("--models");
const models = modelArg < 0 ? ["gpt-6.2-sol", "gpt-6.2-astra"] : args[modelArg + 1].split(",");
if (models.length !== 2 || models.some((m) => !m)) throw new Error("--models requires two comma-separated model IDs");
const arms = args.includes("--codex") ? [
  ...models.flatMap((model, i) => ["legacy", "evidence"].map((prompt) => ({ name: `${prompt}-${model}-${i ? "high" : "low"}`, prompt, model, effort: i ? "high" : "low" }))),
] : [{ name: "heuristic-legacy", prompt: "legacy" }, { name: "heuristic-evidence", prompt: "evidence" }];

function inputs(arm) {
  // Same held-out examples across arms, answers are never in the prompt.
  const legacy = arm.prompt === "legacy";
  const questions = Object.fromEntries(cases.map((c, i) => [`f${i}`, legacy ? {
    question: `Compared with the recorded design and intent, what does the change to ${c.file} do?`,
    options: oldVerdicts,
    fallback: /intake|portal|processor/.test(c.file) ? { value: "diverges", confidence: 0.3 } : { value: "not-architectural", confidence: 0.5 },
  } : reviewQuestion(c.file, "follow-symbols-callers-config")]));
  const state = legacy ? {
    parts: nodes.map((n) => `${n.id}:${n.name}`).join(", "),
    intent,
    files: cases.map((c, i) => `f${i} changed ${c.file}\n${c.diff.slice(0, 1500)}`).join("\n\n"),
  } : {
    parts: nodes, connections, intent,
    stage: "follow-symbols-callers-config",
    files: cases.map((c, i) => ({ id: `f${i}`, path: c.file, status: "changed", chunk: 1, totalChunks: 1, diff: c.diff, context: c.context })),
  };
  return { questions, state };
}

const system = SELECT_SYSTEM + "\nEach fN is an independent hypothetical change in a separate synthetic repo, not concurrent changes. Do not use any tools. Return only the requested schema.";

function requestFor(input) {
  return { system, user: JSON.stringify({ state: input.state, questions: menus(input.questions) }), schema: answerSchema(input.questions) };
}

function decodeAnswers(input, result) {
  return Object.fromEntries(Object.entries(input.questions).map(([id, q]) => {
    const a = result[id];
    if (!a || !/^c\d+$/.test(a.choice) || !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1 || !q.options[Number(a.choice.slice(1))]) throw new Error(`Invalid response: ${id}`);
    return [id, { value: q.options[Number(a.choice.slice(1))].value, confidence: a.confidence }];
  }));
}

async function askCodex(arm, input, cwd) {
  const schema = path.join(cwd, "schema.json");
  fs.writeFileSync(schema, JSON.stringify(answerSchema(input.questions)));
  const command = [
    "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check",
    "--cd", cwd, "-m", arm.model, "-c", `model_reasoning_effort="${arm.effort}"`,
    "--output-schema", schema, "--json", "--color", "never", "-",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("codex", command, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Codex benchmark timed out")); }, 240000);
    child.stdout.on("data", (b) => stdout.push(b));
    child.stderr.on("data", (b) => stderr.push(b));
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`Codex benchmark exited ${code}: ${Buffer.concat(stderr).toString().slice(-1800)} ${Buffer.concat(stdout).toString().slice(-1800)}`)); return; }
      try {
        const events = Buffer.concat(stdout).toString().split("\n").filter(Boolean).map(JSON.parse);
        const answer = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message").at(-1)?.item.text;
        const usage = events.findLast((e) => e.type === "turn.completed")?.usage;
        const result = JSON.parse(answer);
        const answers = decodeAnswers(input, result);
        resolve({ answers, usage });
      } catch (error) { reject(error); }
    });
    const req = requestFor(input);
    child.stdin.end(req.system + "\n" + req.user);
  });
}
function score(arm, responses) {
  const valid = responses.filter((r) => r.answers);
  const rows = valid.flatMap((r, rep) => cases.map((c, i) => {
    const a = r.answers[`f${i}`];
    const threshold = arm.prompt === "legacy" ? 0 : REVIEW_CONFIDENCE;
    const got = a.confidence >= threshold ? a.value : ABSTAIN;
    return { rep, file: c.file, expected: c.expect, got, confidence: a.confidence };
  }));
  const changed = (v) => ["diverges", "new-boundary"].includes(v);
  const stable = cases.filter((c) => new Set(rows.filter((r) => r.file === c.file).map((r) => r.got)).size === 1).length;
  return {
    arm: arm.name, attempted: responses.length, successful: valid.length, errors: responses.filter((r) => r.error).map((r) => r.error),
    total: rows.length, exact: rows.filter((r) => r.got === r.expected).length,
    expectedArchitectural: rows.filter((r) => changed(r.expected)).length,
    missedArchitectural: rows.filter((r) => changed(r.expected) && !changed(r.got)).length,
    silentlyDismissedArchitectural: rows.filter((r) => changed(r.expected) && !changed(r.got) && r.got !== ABSTAIN).length,
    withheldArchitectural: rows.filter((r) => changed(r.expected) && r.got === ABSTAIN).length,
    falseAlarms: rows.filter((r) => !changed(r.expected) && changed(r.got)).length,
    abstentions: rows.filter((r) => r.got === ABSTAIN).length,
    appropriateAbstentions: rows.filter((r) => r.got === ABSTAIN && r.expected === ABSTAIN).length,
    repeatAgreement: valid.length >= 2 ? `${stable}/${cases.length}` : null,
    usage: valid.map((r) => r.usage).filter(Boolean), rows,
  };
}
// Blinded export for offline, independently run model arms. Never includes
// expected labels, thresholds, or scores.
const exportArg = args.indexOf("--export");
if (exportArg !== -1) {
  const destination = args[exportArg + 1];
  if (!destination) throw new Error("--export requires a destination directory");
  fs.mkdirSync(destination, { recursive: true });
  for (const prompt of ["legacy", "evidence"]) fs.writeFileSync(path.join(destination, `${prompt}.json`), JSON.stringify(requestFor(inputs({ prompt })), null, 2) + "\n");
  console.log(`Exported blinded requests for ${cases.length} cases to ${destination}`);
  process.exit(0);
}

// Each entry: {model, effort, prompt: "legacy"|"evidence", rep: 1,
// answers: {f0:{choice:"c0",confidence:.9}, ...}}. Failed calls may provide
// error instead of answers. The evaluator never substitutes a different arm.
const responseArg = args.indexOf("--responses");
if (responseArg !== -1) {
  const responseFile = args[responseArg + 1];
  if (!responseFile) throw new Error("--responses requires a JSON file");
  const observations = JSON.parse(fs.readFileSync(responseFile, "utf8"));
  if (!Array.isArray(observations) || !observations.length) throw new Error("Expected a nonempty observations array");
  const groups = new Map();
  for (const observation of observations) {
    const { model, effort, prompt, rep } = observation;
    if (!model || !effort || !["legacy", "evidence"].includes(prompt) || !Number.isSafeInteger(rep) || rep < 1) throw new Error("Invalid observation metadata");
    const name = `${prompt}-${model}-${effort}`;
    if (!groups.has(name)) groups.set(name, { arm: { name, model, effort, prompt }, runs: new Map() });
    const group = groups.get(name);
    if (group.runs.has(rep)) throw new Error(`Duplicate observation ${name}/${rep}`);
    group.runs.set(rep, observation.error ? { error: observation.error } : { answers: decodeAnswers(inputs(group.arm), observation.answers), usage: observation.usage });
  }
  const reports = [...groups.values()].map(({ arm, runs }) => score(arm, [...runs].sort(([a], [b]) => a - b).map(([, result]) => result)));
  console.log(JSON.stringify({ synthetic: true, offline: true, cases: cases.length, reports }, null, 2));
  process.exit(0);
}
const reports = await Promise.all(arms.map(async (arm) => {
  const responses = [];
  const input = inputs(arm);
  for (let rep = 0; rep < reps; rep++) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sp-heldout-"));
    console.error(`start ${arm.name} rep ${rep + 1}/${reps}`);
    try {
      const result = arm.model ? await askCodex(arm, input, cwd) : { answers: await heuristicChooser().choose(input.state, input.questions) };
      responses.push(result);
      console.error(`finish ${arm.name} rep ${rep + 1}/${reps}`);
    } catch (error) {
      responses.push({ error: error.message });
      console.error(`failed ${arm.name}: ${error.message}`);
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  }
  return score(arm, responses);
}));
console.log(JSON.stringify({ synthetic: true, cases: cases.length, repetitions: reps, reports }, null, 2));
if (reports.some((r) => r.successful !== reps)) process.exitCode = 1;
