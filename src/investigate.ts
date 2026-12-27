import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadPredictionsStrict } from "./cli.js";
import { getSplitSha256, loadSplit } from "./dataset.js";
import { evaluateFormulaOnMatrices, prepareCase, valuesMatch } from "./grader.js";
import { extractReferencedCells, gradeRepairWithPerturbations } from "./perturbation.js";
import type { FoRepBenchCase } from "./types.js";

// Stage 1 uses the existing audit for discovery. Stage 2 varies one raw input at a
// time. The held-fixed inputs distinguish a single-cell effect from a joint change.
type Input = { sheetName: string; row: number; col: number; before: number };
function address({sheetName, col, row}: Input) {
  let name = "";
  for (let c = col + 1; c > 0; c = Math.floor((c - 1) / 26)) {
    name = String.fromCharCode(65 + ((c - 1) % 26)) + name;
  }
  return sheetName + "!" + name + (row + 1);
}

export function isolate(tc: FoRepBenchCase, formula: string) {
  const {workbook: w} = prepareCase(tc);
  const {baseMatrices: original, targetSheetName: sheet, evalCoord: coord} = w;
  const refs = new Map<string, Input>();
  for (const f of [tc.correct_formula, formula]) {
    for (const cell of extractReferencedCells(f, sheet, Object.keys(original))) {
      const {sheetName, row, col} = cell;
      if (sheetName === sheet && row === coord.row && col === coord.col) continue;
      const before = original[sheetName]?.[row]?.[col];
      if (typeof before !== "number" || !Number.isFinite(before)) continue;
      const input = {...cell, before};
      refs.set(address(input), input);
    }
  }
  const inputs = [...refs.values()].sort((a,b) => Number(b.before === 0) - Number(a.before === 0));
  function probe(input?: Input, value?: number) {
    // Start from the original on every probe, including the confirmation.
    const m = {...original};
    if (input && value !== undefined) {
      const {sheetName, row, col} = input;
      const grid = m[sheetName] = original[sheetName]!.slice();
      grid[row] = grid[row]!.slice();
      grid[row]![col] = value;
    }
    const reference = evaluateFormulaOnMatrices(m, sheet, coord, tc.correct_formula);
    const candidate = evaluateFormulaOnMatrices(m, sheet, coord, formula);
    const valid = reference.syntaxValid && candidate.syntaxValid &&
      !reference.output.isError && !candidate.output.isError;
    return {
      ...(input ? {cell: address(input), before: input.before, after: value} : {}),
      reference: reference.output.display, candidate: candidate.output.display,
      outcome: !valid ? "invalid" : valuesMatch(reference.output, candidate.output) ? "match" : "different",
    };
  }
  const baseline = probe();
  if (baseline.outcome !== "match") throw new Error("Expected an original match for " + tc.id);
  const attempts: ReturnType<typeof probe>[] = [];
  // Bound wide ranges. A negative search is inconclusive, never an equivalence proof.
  for (const input of inputs.slice(0, 64)) {
    const {before} = input;
    const values = [...new Set([before + 3, before + 11, before - 1])]
      .filter(x => Number.isFinite(x) && x !== before);
    const evidence = [];
    for (const x of values) {
      const p = probe(input, x);
      attempts.push(p);
      if (p.outcome === "different") evidence.push(p);
      if (evidence.length === 2) {
        return {baseline, attempts, isolatedCell: address(input), evidence, verdict: "unresolved"};
      }
    }
  }
  return {baseline, attempts, isolatedCell: null, evidence: [], verdict: "unresolved"};
}

export function investigate(files: string[], data = "data") {
  if (!files.length) throw new Error("No prediction files supplied");
  const splits = ["seed","synthetic"] as const;
  const cases = new Map(splits.flatMap(s => loadSplit(data, s)).map(c => [c.id, c]));
  const hashes = Object.fromEntries(splits.map(s => [s,getSplitSha256(data,s)]));
  const inputs = [];
  const seen = new Set<string>();
  const findings = [];
  let originalMatches = 0, tested = 0;
  for (const file of [...files].sort()) {
    const rows = loadPredictionsStrict(file, cases);
    const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    inputs.push({file, sha256: digest, records: rows.length});
    for (const {id,model,formula,split} of rows) {
      const tc = cases.get(id)!;
      const key = JSON.stringify([id,model]);
      if (!model || tc.split !== split || seen.has(key)) throw new Error("Invalid or duplicate run " + key);
      seen.add(key);
      const grade = gradeRepairWithPerturbations(tc, formula);
      if (!grade.executionMatch || grade.status !== "scorable") continue;
      originalMatches++;
      if (grade.perturbation?.perturbationTested) tested++;
      if (!grade.perturbation?.overturnedSingleStateMatch) continue;
      findings.push({id, model, file, formula, reference: tc.correct_formula,
        discovery: grade.perturbation.samples.find(p => !p.matched),
        ...isolate(tc, formula)});
    }
  }
  return {hashes, inputs, records: seen.size, originalMatches, tested,
    disagreements: findings.length, distinctTasks: new Set(findings.map(f => f.id)).size, findings};
}

export function mainSuite() {
  return fs.readdirSync("results").filter(f => /_(seed|synthetic)\.jsonl$/.test(f))
    .map(f => "results/" + f).sort();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  const result = investigate(files.length ? files : mainSuite());
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
