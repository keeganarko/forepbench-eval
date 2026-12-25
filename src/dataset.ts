import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { evaluateFormulaOnMatrices, prepareCase } from "./grader.js";
import { gradeRepairWithPerturbations } from "./perturbation.js";
import type { DatasetValidationReport, FoRepBenchCase } from "./types.js";

const FUNCTION_NAME_RE = /\b([A-Z][A-Z0-9_.]+)\s*\(/g;

function extractFunctionNames(formula: string): string[] {
  const out = new Set<string>();
  for (const m of formula.toUpperCase().matchAll(FUNCTION_NAME_RE)) {
    if (m[1]) out.add(m[1]);
  }
  return [...out];
}

function deriveClusterId(
  split: "seed" | "synthetic",
  row: Record<string, unknown>,
  idx: number,
): string {
  if (split === "seed") {
    return `seed-${String(idx).padStart(3, "0")}`;
  }
  // Group synthetic cases by their primary error class + normalized column header signature
  // so cluster-level bootstrap accounts for template reuse across generated items.
  const errs = Array.isArray(row.runtime_errors)
    ? row.runtime_errors.map(String).sort().join("+")
    : "unknown";
  const sheets = ((row.data as Record<string, unknown>)?.sheets ?? {}) as Record<
    string,
    { cells?: Record<string, { v?: unknown }> }
  >;
  const firstSheet = Object.values(sheets)[0]?.cells ?? {};
  const headers = Object.entries(firstSheet)
    .filter(([ref]) => /^[A-Z]+1$/i.test(ref))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, c]) => String(c?.v ?? "").toLowerCase().trim())
    .join("|");
  const digest = crypto.createHash("sha256").update(`${errs}::${headers}`).digest("hex").slice(0, 8);
  return `syn-cluster-${digest}`;
}

export function getSplitFilePath(dataDir: string, split: "seed" | "synthetic"): string {
  const filename = split === "seed" ? "seed_data.json" : "FoRepBenchmarks.json";
  return path.join(dataDir, filename);
}

export function getSplitSha256(dataDir: string, split: "seed" | "synthetic"): string {
  const buf = fs.readFileSync(getSplitFilePath(dataDir, split));
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function loadSplit(dataDir: string, split: "seed" | "synthetic"): FoRepBenchCase[] {
  const filePath = getSplitFilePath(dataDir, split);
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Dataset file not found at ${filePath}. Run "npm run fetch-data" to download Microsoft's public FoRepBench JSONs.`,
    );
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Array<Record<string, unknown>>;
  return raw.map((row, idx) => ({
    // Always use positional canonical ID so duplicates in id_in_seed_data_file never collide.
    id: `${split}-${String(idx).padStart(3, "0")}`,
    split,
    clusterId: deriveClusterId(split, row, idx),
    sourceSeedId:
      row.id_in_seed_data_file !== undefined && row.id_in_seed_data_file !== null
        ? String(row.id_in_seed_data_file)
        : null,
    data: (row.data as FoRepBenchCase["data"]) ?? {},
    faulty_formula: String(row.faulty_formula ?? ""),
    correct_formula: String(row.correct_formula ?? ""),
    runtime_errors: Array.isArray(row.runtime_errors)
      ? row.runtime_errors.map((e) => String(e))
      : [],
    faulty_formula_cell_location:
      typeof row.faulty_formula_cell_location === "string"
        ? row.faulty_formula_cell_location
        : null,
    utterance: typeof row.utterance === "string" ? row.utterance : null,
    explanation: typeof row.explanation === "string" ? row.explanation : null,
  }));
}

export function isVerifiedPair(tc: FoRepBenchCase): boolean {
  const prep = prepareCase(tc);
  if (!prep.scorable) return false;
  const faultyEval = evaluateFormulaOnMatrices(
    prep.workbook.baseMatrices,
    prep.workbook.targetSheetName,
    prep.workbook.evalCoord,
    tc.faulty_formula,
  );
  const expectedSet = new Set(tc.runtime_errors.map((e) => e.trim().toUpperCase()));
  return (
    faultyEval.output.isError &&
    faultyEval.output.errorCode !== null &&
    expectedSet.has(faultyEval.output.errorCode.toUpperCase())
  );
}

/**
 * Deterministically select a stratified subset balanced across runtime error classes.
 */
export function selectStratifiedSubset(
  cases: readonly FoRepBenchCase[],
  limit: number,
): FoRepBenchCase[] {
  if (limit >= cases.length) return [...cases];
  const byErr = new Map<string, FoRepBenchCase[]>();
  for (const c of cases) {
    const key = (c.runtime_errors[0] ?? "OTHER").toUpperCase();
    const list = byErr.get(key) ?? [];
    list.push(c);
    byErr.set(key, list);
  }
  const buckets = [...byErr.entries()].sort(([a], [b]) => a.localeCompare(b));
  const selected: FoRepBenchCase[] = [];
  let round = 0;
  while (selected.length < limit) {
    let added = false;
    for (const [, list] of buckets) {
      if (selected.length >= limit) break;
      const item = list[round];
      if (item) {
        selected.push(item);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return selected;
}

export function validateSplit(
  dataDir: string,
  cases: readonly FoRepBenchCase[],
): DatasetValidationReport {
  const split = cases[0]?.split ?? "seed";
  const datasetSha256 = getSplitSha256(dataDir, split);

  let oversizedCases = 0;
  let faultyRaisesAnyError = 0;
  let faultyMatchesExpectedError = 0;
  let scorableReferences = 0;
  let ungradableReferences = 0;
  let fullyVerifiedPairs = 0;
  let perturbationEligiblePairs = 0;
  const unsupportedFunctions: Record<string, number> = {};

  for (const tc of cases) {
    const prep = prepareCase(tc);
    if (prep.workbook.oversized) {
      oversizedCases++;
      ungradableReferences++;
      continue;
    }

    const faultyEval = evaluateFormulaOnMatrices(
      prep.workbook.baseMatrices,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      tc.faulty_formula,
    );
    const expectedSet = new Set(tc.runtime_errors.map((e) => e.trim().toUpperCase()));
    const matchesExpected =
      faultyEval.output.isError &&
      faultyEval.output.errorCode !== null &&
      expectedSet.has(faultyEval.output.errorCode.toUpperCase());

    if (faultyEval.output.isError) faultyRaisesAnyError++;
    if (matchesExpected) faultyMatchesExpectedError++;

    if (prep.scorable) {
      scorableReferences++;
      if (matchesExpected) {
        fullyVerifiedPairs++;
        const selfP = gradeRepairWithPerturbations(tc, tc.correct_formula);
        if ((selfP.perturbation?.referenceSensitiveVariants ?? 0) > 0) {
          perturbationEligiblePairs++;
        }
      }
    } else {
      ungradableReferences++;
      if (prep.refEval.output.errorCode === "#NAME?") {
        for (const fn of extractFunctionNames(tc.correct_formula)) {
          unsupportedFunctions[fn] = (unsupportedFunctions[fn] ?? 0) + 1;
        }
      }
    }
  }

  return {
    split,
    datasetSha256,
    totalCases: cases.length,
    oversizedCases,
    faultyRaisesAnyError,
    faultyMatchesExpectedError,
    scorableReferences,
    ungradableReferences,
    fullyVerifiedPairs,
    perturbationEligiblePairs,
    unsupportedFunctions,
  };
}
