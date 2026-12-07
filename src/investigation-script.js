/** A bounded, non-Turing-complete analysis interpreter, run in a fresh process. */
const MAX_ROWS = 40;
const MAX_STEPS = 12;
const MAX_CHARS = 18000;
const array = (value) => Array.isArray(value) ? value : [];
const stringify = JSON.stringify;
const own = (row, field) => {
  if (typeof field !== "string") return null;
  let value = row;
  for (const key of field.split(".")) {
    if (value == null || typeof value !== "object" || !Object.hasOwn(value, key)) return null;
    value = value[key];
  }
  return value ?? null;
};

function bounded(rows) {
  let used = 0;
  const picked = [];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const size = stringify(row).length;
    if (used + size > MAX_CHARS) break;
    used += size;
    picked.push(row);
  }
  return { rows: picked, truncated: picked.length < rows.length };
}

function execute({ steps, queries }) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) throw new Error("invalid analysis program length");
  const results = [];
  const getRows = (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= results.length) throw new Error("script references an invalid previous step");
    if (results[index].error) throw new Error("script references a failed query");
    return array(results[index].rows);
  };
  let partial = false;
  for (const [index, step] of steps.entries()) {
    let result;
    if (step.tool) {
      if (!Object.hasOwn(queries, index)) throw new Error("unrecognized analysis query");
      result = queries[index];
    } else {
      const rows = getRows(step.from);
      if (step.op === "select") result = bounded(rows.filter((row) => own(row, step.field) === step.equals));
      else if (step.op === "project") {
        const fields = array(step.fields).filter((field) => typeof field === "string").slice(0, 8);
        result = bounded(rows.map((row) => Object.fromEntries(fields.map((field) => [field, own(row, field)]))));
      } else if (step.op === "unique") result = bounded([...new Map(rows.map((row) => [stringify(row), row])).values()]);
      else if (step.op === "count") result = { rows: [{ count: rows.length }] };
      else if (step.op === "group") {
        const groups = new Map();
        for (const row of rows) { const key = stringify(own(row, step.field)); groups.set(key, (groups.get(key) || 0) + 1); }
        result = bounded([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ value: JSON.parse(key), count })));
      } else if (step.op === "join") {
        const right = getRows(step.with);
        const joined = [];
        for (const leftRow of rows) for (const rightRow of right) {
          const lhs = own(leftRow, step.leftField);
          const rhs = own(rightRow, step.rightField);
          if (lhs !== null && lhs === rhs) joined.push({ left: leftRow, right: rightRow });
        }
        result = bounded(joined);
      } else throw new Error(`unsupported analysis operation: ${step.op}`);
    }
    partial ||= result.truncated === true || result.partial === true;
    results.push(result);
  }
  return { ...results.at(-1), partial, steps: results.map((result) => ({ rows: array(result.rows).length, truncated: Boolean(result.truncated), ...(result.error ? { error: result.error } : {}) })) };
}

let input = "";
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 512000) throw new Error("analysis program input exceeds 512 KB");
}
try {
  process.stdout.write(JSON.stringify(execute(JSON.parse(input))));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error), rows: [] }));
}
