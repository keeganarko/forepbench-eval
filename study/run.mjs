// Run from the repository root. No workbook values or reference formulas in public outputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { evaluateFormulaOnMatrices, parseA1, valuesMatch } from "../dist/src/grader.js";
import { extractReferencedCells } from "../dist/src/perturbation.js";

const [mode, archive, expected] = process.argv.slice(2);
const sha = data => createHash("sha256").update(data).digest("hex");
const read = name => readFileSync("study/" + name, "utf8");
const sources = ["chatgpt", "original"];
const methods = ["fixed", "adaptive"];
const attempts = new Map(read("attempts.txt").trimEnd().split("\n").map(line => {
  const [, id, formula] = line.match(/^(\d+) (=.+)$/);
  return [id, formula];
}));
assert.equal(attempts.size, 89);
assert.equal(sha(read("attempts.txt")), "ccc99e929d9b1ec57ec6821addbb356db801644e405670183dde8effd396156f");
const manifest = Object.fromEntries(["study/PROTOCOL.md", "study/workbooks.py", "study/run.mjs",
  "study/attempts.txt", "src/grader.ts", "src/perturbation.ts", "package-lock.json"].map(
    path => [path, sha(readFileSync(path))]));
const volatile = /\b(?:NOW|TODAY|RAND|RANDBETWEEN|RANDARRAY|INDIRECT|OFFSET|CELL|INFO)\s*\(/i;

function workbooks(stage, ids = []) {
  const data = execFileSync(process.env.PYTHON || "python", ["study/workbooks.py", stage, archive, ...ids],
    { encoding: "utf8", maxBuffer: 256 * 1024 ** 2, stdio: ["ignore", "pipe", "inherit"] });
  return data.trim() ? data.trim().split("\n").map(s => JSON.parse(s)) : [];
}

function prepare(w) {
  if (w.issue || w.sheet !== w.answerSheet) return "missingOrChangedSheet";
  if (w.saved == null || w.saved === "" || String(w.saved).length >= 512) return "badCache";
  const c = parseA1(w.addr);
  if (!w.grid || !c || c.row >= 5000 || c.col >= 250) return "bounds";
  w.coord = c;
  const rows = w.grid[w.sheet];
  if (!Array.isArray(rows)) return "missingSheet";
  // Drop the target and trim trailing empty cells before checking for duplicate inputs.
  if (rows[c.row]?.length > c.col) {
    const r = rows[c.row];
    r[c.col] = null;
    while (r.length && r.at(-1) === null) r.pop();
    while (rows.length && rows.at(-1).length === 0) rows.pop();
  }
  for (const sheet of Object.values(w.grid)) {
    for (const row of sheet) {
      if (row.some(v => typeof v === "string" && v.startsWith("=") && volatile.test(v)))
        return "volatileWorkbook";
    }
  }
  w.digest = sha(JSON.stringify(Object.entries(w.grid).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  while (rows.length <= c.row) rows.push([]);
  return null;
}

function execute(w, formula, grid = w.grid) {
  try {
    const result = evaluateFormulaOnMatrices(grid, w.sheet, w.coord, formula);
    const { output: x } = result;
    if (!result.syntaxValid || x.isError || String(x.raw).length >= 512 ||
        (typeof x.raw === "number" && !Number.isFinite(x.raw))) return null;
    return x;
  } catch { return null; }
}

function numericTargets(w, candidate) {
  const refs = new Map();
  for (const f of [w.reference, candidate]) {
    for (const cell of extractReferencedCells(f, w.sheet, Object.keys(w.grid))) {
      const { sheetName, row, col } = cell;
      const value = w.grid[sheetName]?.[row]?.[col];
      if (!Number.isFinite(value)) continue;
      const key = JSON.stringify(cell);
      if (refs.has(key)) refs.get(key).shared = true;
      else refs.set(key, { ...cell, value, shared: false });
    }
  }
  return [...refs.values()].sort((a, b) => Number(a.shared) - Number(b.shared)
    || Number(b.value === 0) - Number(a.value === 0));
}

// Each action depends only on the prior trace and the sorted numeric inputs.
function action(method, history) {
  if (method === "fixed") return "all";
  const last = history.at(-1);
  if (!last) return "priority";
  if (last.result === "split") return "confirm";
  if (last.result === "still") return "combine";
  if (last.result === "together") return "independent";
  return "alternate";
}

function probe(w, candidate, cells, method) {
  const history = [];
  for (const [i, [scale, shift]] of [[1.7, 3], [0.6, 11], [2.3, 5]].entries()) {
    const plan = action(method, history);
    const pattern = plan === "confirm" ? history.at(-1).pattern : plan;
    const grid = structuredClone(w.grid);
    let changed = 0;
    const index = plan === "confirm" ? history.at(-1).index :
      pattern === "alternate" ? i % cells.length : 0;
    cells.forEach(({ sheetName, row, col, value }, j) => {
      if (["priority", "alternate"].includes(pattern) && j !== index) return;
      const sign = pattern === "independent" && j % 2 ? -1 : 1;
      const v = Math.round((value * scale + sign * shift) * 1e4) / 1e4;
      if (v !== value && Number.isFinite(v)) {
        grid[sheetName][row][col] = v;
        changed++;
      }
    });
    const a = changed && execute(w, candidate, grid);
    const b = changed && execute(w, w.reference, grid);
    const result = !a || !b ? "invalid" : !valuesMatch(a, b) ? "split" :
      valuesMatch(a, { raw: w.saved }) && valuesMatch(b, { raw: w.saved }) ? "still" : "together";
    history.push({ plan, pattern, index, changed, result });
  }
  const first = history.findIndex(p => p.result === "split");
  return { alert: history.every(p => p.result === "invalid") ? null : first !== -1,
    firstAlert: first < 0 ? null : first + 1, history };
}

function predict(w, f, issue) {
  if (issue) return { issue };
  if (!w.reference) return { issue: "noReferenceFormula" };
  if (volatile.test(w.reference) || volatile.test(f)) return { issue: "volatileFormula" };
  const ref = execute(w, w.reference);
  const saved = { raw: w.saved };
  if (!ref) return { issue: "referenceExecution" };
  if (!valuesMatch(ref, saved)) return { issue: "referenceCacheMismatch" };
  const candidate = execute(w, f);
  if (!candidate) return { issue: "candidateExecution" };
  if (!valuesMatch(candidate, saved) || !valuesMatch(candidate, ref))
    return { issue: "initialMismatch" };
  const inputs = numericTargets(w, f);
  if (!inputs.length) return { issue: "noDirectNumericInputs" };
  return { inputs: inputs.length, ...Object.fromEntries(methods.map(
    m => [m, probe(w, f, inputs, m)])) };
}

function freeze() {
  const first = workbooks("first");
  assert.deepEqual(first.map(w => w.id), [...attempts.keys()]);
  const rows = [];
  const privateData = new Map();
  for (const w of first) {
    const issue = prepare(w);
    const formula = attempts.get(w.id).replace("{name_from_instruction}", () => {
      assert(w.term);
      return w.term.replaceAll('"', '""');
    });
    for (const source of sources) {
      const f = source === "original" ? w.original : formula;
      if (!f) continue;
      const pred = predict(w, f, issue);
      rows.push({ id: w.id, source, ...pred });
      if (!pred.issue) privateData.set(source + w.id, { f, first: w.digest, sheet: w.sheet });
    }
  }
  assert.equal(rows.length, 89 + 34);
  const data = JSON.stringify({ manifest, rows });
  return { body: data + "\n", privateData };
}

function outcome(wbs, info) {
  assert.deepEqual(wbs.map(w => w.pair), [2, 3]);
  const seen = new Set([info.first]);
  const pairs = wbs.map(w => {
    if (w.problem) return w.problem;
    if (info.sheet !== w.sheet) return "changedSheet";
    if (seen.has(w.digest)) return "duplicateInput";
    seen.add(w.digest);
    const answer = execute(w, info.f);
    if (!answer) return "candidateExecution";
    return valuesMatch(answer, { raw: w.saved }) ? "match" : "mismatch";
  });
  const ready = pairs.every(p => p === "match" || p === "mismatch");
  return { pairs, failed: ready ? pairs.includes("mismatch") : null };
}

// Exact two-sided paired test. Work with integer weights proportional to the
// balanced-accuracy difference to avoid rounding errors in tail comparisons.
function compare(rows) {
  const paired = rows.filter(r => r.failed != null && methods.every(m => r[m].alert != null));
  const fails = paired.filter(r => r.failed).length;
  const passes = paired.length - fails;
  const metrics = {};
  for (const m of methods) {
    const alerts = paired.filter(r => r[m].alert);
    const tp = alerts.filter(r => r.failed).length, fp = alerts.length - tp;
    metrics[m] = { predictions: rows.filter(r => r[m]?.alert != null).length,
      detected: tp, falseAlarms: fp, misses: fails - tp, correctNonAlerts: passes - fp,
      firstAlertByTrial: [1, 2, 3].map(t => alerts.filter(r => r[m].firstAlert === t).length),
      balancedAccuracy: fails && passes ? (tp / fails + 1 - fp / passes) / 2 : null };
  }
  const diff = paired.filter(r => r.fixed.alert !== r.adaptive.alert);
  const wins = diff.filter(r => r.adaptive.alert === r.failed).length;
  let p = null;
  if (fails && passes) {
    let observed = 0, dist = new Map([[0, 1]]);
    for (const row of diff) {
      const w = row.failed ? passes : fails;
      observed += row.adaptive.alert === row.failed ? w : -w;
      const next = new Map();
      for (const [sum, prob] of dist) for (const v of [sum + w, sum - w])
        next.set(v, (next.get(v) ?? 0) + prob / 2);
      dist = next;
    }
    p = [...dist].reduce((v, [sum, prob]) => v + (Math.abs(sum) >= Math.abs(observed) ? prob : 0), 0);
  }
  const decisive = rows[0].source === "chatgpt" && fails >= 10 && passes >= 10 && p < 0.05;
  return { total: rows.length, excluded: Object.fromEntries(
    Object.entries(Object.groupBy(rows.filter(r => r.issue), r => r.issue)).map(([k,v]) => [k,v.length])),
    outcomes: rows.filter(r => r.failed != null).length, paired: paired.length, fails, passes,
    ...metrics, adaptiveWins: wins, fixedWins: diff.length - wins, ties: paired.length - diff.length, p,
    conclusion: decisive ? (metrics.fixed.balancedAccuracy > metrics.adaptive.balancedAccuracy ?
      "fixed" : "adaptive") : "inconclusive" };
}

if (!["predict", "score"].includes(mode) || !archive)
  throw Error("node study/run.mjs predict|score ARCHIVE [predictions-sha256]");
if (mode === "predict") {
  process.stdout.write(freeze().body);
} else {
  const locked = read("predictions.json");
  assert.equal(sha(locked), expected, "Supply the recorded prediction SHA-256");
  const { body, privateData } = freeze();
  assert(locked === body, "Replayed predictions differ from lock. Holdout remains closed.");
  const { rows } = JSON.parse(locked);
  const ids = [...new Set(rows.filter(r => !r.issue).map(r => r.id))];
  const hidden = workbooks("holdout", ids);
  for (const w of hidden) w.problem = prepare(w);
  const results = [];
  for (const row of rows.filter(r => !r.issue)) {
    const o = outcome(hidden.filter(w => w.id === row.id), privateData.get(row.source + row.id));
    Object.assign(row, o);
    results.push({ id: row.id, source: row.source, ...o });
  }
  const summary = Object.fromEntries(sources.map(s => [s, compare(rows.filter(r => r.source === s))]));
  console.log(JSON.stringify({ predictions: expected, summary, results }, null, 2));
}
