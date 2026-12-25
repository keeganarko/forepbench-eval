import type { RawCellContent } from "hyperformula";
import {
  classifyFailure,
  evaluateFormulaOnMatrices,
  gradeRepair,
  parseA1,
  prepareCase,
  valuesMatch,
} from "./grader.js";
import type {
  FoRepBenchCase,
  GradeResult,
  PerturbationReport,
  PerturbationSample,
} from "./types.js";

/**
 * Deterministic affine numeric perturbation transforms applied to cells referenced
 * by the ground-truth formula to expose constant-return cheats (`=0`, `=12`) and
 * input-overfit formula repairs.
 */
const TRANSFORMS: ReadonlyArray<(x: number) => number> = [
  (x) => Math.round((x * 1.7 + 3) * 1e4) / 1e4,
  (x) => Math.round((x * 0.6 + 11) * 1e4) / 1e4,
  (x) => Math.round((x * 2.3 + 5) * 1e4) / 1e4,
];

interface CellRefTarget {
  sheetName: string;
  col: number;
  row: number;
}

/**
 * Extract concrete cell and rectangular range references from an Excel formula.
 */
export function extractReferencedCells(
  formula: string,
  defaultSheet: string,
  availableSheets: readonly string[],
): CellRefTarget[] {
  const sheetSet = new Set(availableSheets);
  // Strip quoted string literals so text like "A1" is not treated as a cell ref
  const stripped = formula.replace(/"[^"]*"/g, '""');
  const seen = new Set<string>();
  const refs: CellRefTarget[] = [];

  const pushCoord = (sName: string, col: number, row: number) => {
    const key = `${sName}!${col},${row}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ sheetName: sName, col, row });
    }
  };

  // Guard against function names like ATAN2( or LOG10( (incl. backtracking on digits) being misparsed as cell refs.
  const rangeRe =
    /(?<![A-Za-z0-9_])(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?(?![A-Za-z0-9_(])/g;

  for (const m of stripped.matchAll(rangeRe)) {
    const rawSheet = m[1] ?? m[2] ?? defaultSheet;
    const sName = sheetSet.has(rawSheet) ? rawSheet : defaultSheet;
    const start = m[3] ? parseA1(m[3]) : null;
    if (!start) continue;
    if (m[4]) {
      const end = parseA1(m[4]);
      if (!end) continue;
      const r0 = Math.min(start.row, end.row);
      const r1 = Math.min(Math.max(start.row, end.row), r0 + 200);
      const c0 = Math.min(start.col, end.col);
      const c1 = Math.min(Math.max(start.col, end.col), c0 + 40);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          pushCoord(sName, c, r);
        }
      }
    } else {
      pushCoord(sName, start.col, start.row);
    }
  }
  return refs;
}

function mutateMatrices(
  baseMatrices: Record<string, RawCellContent[][]>,
  targets: readonly CellRefTarget[],
  evalSheet: string,
  evalCoord: { col: number; row: number },
  transform: (x: number) => number,
): { matrices: Record<string, RawCellContent[][]>; mutatedCount: number } {
  const cloned: Record<string, RawCellContent[][]> = {};
  for (const [sName, grid] of Object.entries(baseMatrices)) {
    cloned[sName] = grid.map((row) => row.slice());
  }

  let mutatedCount = 0;
  for (const t of targets) {
    if (t.sheetName === evalSheet && t.col === evalCoord.col && t.row === evalCoord.row) {
      continue;
    }
    const grid = cloned[t.sheetName];
    if (!grid) continue;
    const rowArr = grid[t.row];
    if (!rowArr || t.col >= rowArr.length) continue;
    const val = rowArr[t.col];
    // Mutate only raw numeric input cells (preserve formulas, strings, and empty cells)
    if (typeof val === "number" && Number.isFinite(val)) {
      rowArr[t.col] = transform(val);
      mutatedCount++;
    }
  }
  return { matrices: cloned, mutatedCount };
}

/**
 * Grade a candidate repair on both the original sheet AND up to K=3 deterministic
 * counterfactual perturbed workbooks. Exposes constant-return cheats (`=0`, `=12`)
 * and overfit repairs that pass single-state execution match by coincidence.
 */
export function gradeRepairWithPerturbations(
  testCase: FoRepBenchCase,
  candidateFormula: string,
): GradeResult {
  const base = gradeRepair(testCase, candidateFormula);
  if (base.status !== "scorable" || !base.executionMatch) {
    return base;
  }

  const prep = prepareCase(testCase);
  const availSheets = Object.keys(prep.workbook.baseMatrices);
  const refCells = extractReferencedCells(
    testCase.correct_formula,
    prep.workbook.targetSheetName,
    availSheets,
  );
  const candCells = extractReferencedCells(
    candidateFormula,
    prep.workbook.targetSheetName,
    availSheets,
  );

  // Merge referenced cells from BOTH reference and candidate formulas (deduplicated)
  // so candidates pointing at different input cells are also perturbed.
  const seenTargets = new Set<string>();
  let targets: CellRefTarget[] = [];
  for (const c of [...refCells, ...candCells]) {
    const k = `${c.sheetName}!${c.col},${c.row}`;
    if (!seenTargets.has(k)) {
      seenTargets.add(k);
      targets.push(c);
    }
  }
  if (targets.length === 0) {
    const grid = prep.workbook.baseMatrices[prep.workbook.targetSheetName] ?? [];
    const fallback: CellRefTarget[] = [];
    for (let r = 0; r < grid.length; r++) {
      const rowArr = grid[r]!;
      for (let c = 0; c < rowArr.length; c++) {
        if (typeof rowArr[c] === "number") {
          fallback.push({ sheetName: prep.workbook.targetSheetName, col: c, row: r });
        }
      }
    }
    targets = fallback;
  }

  const samples: PerturbationSample[] = [];
  let perturbationsValidOnRef = 0;
  let perturbationsMatched = 0;
  let referenceSensitiveVariants = 0;

  for (let i = 0; i < TRANSFORMS.length; i++) {
    const { matrices, mutatedCount } = mutateMatrices(
      prep.workbook.baseMatrices,
      targets,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      TRANSFORMS[i]!,
    );
    if (mutatedCount === 0) continue;

    const refP = evaluateFormulaOnMatrices(
      matrices,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      testCase.correct_formula,
    );
    if (!refP.syntaxValid || refP.output.isError) continue;

    perturbationsValidOnRef++;
    const refChanged = !valuesMatch(refP.output, prep.refEval.output);
    if (refChanged) referenceSensitiveVariants++;

    const candP = evaluateFormulaOnMatrices(
      matrices,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      candidateFormula,
    );
    const matched = candP.syntaxValid && !candP.output.isError && valuesMatch(candP.output, refP.output);
    if (matched) perturbationsMatched++;

    samples.push({
      variantIndex: i,
      mutatedCells: mutatedCount,
      referenceChanged: refChanged,
      referenceDisplay: refP.output.display,
      candidateDisplay: candP.output.display,
      matched,
    });
  }

  const perturbationTested = perturbationsValidOnRef > 0;
  const counterfactualPass =
    !perturbationTested || perturbationsMatched === perturbationsValidOnRef;
  const overturnedSingleStateMatch = perturbationTested && base.executionMatch && !counterfactualPass;

  const perturbation: PerturbationReport = {
    perturbationsAttempted: TRANSFORMS.length,
    perturbationsValidOnRef,
    perturbationsMatched,
    referenceSensitiveVariants,
    perturbationTested,
    counterfactualPass,
    overturnedSingleStateMatch,
    samples,
  };

  const failureCategory = classifyFailure(
    base.syntaxValid,
    base.canExecute,
    base.executionMatch,
    counterfactualPass,
    base.candidateOutput,
  );

  return {
    ...base,
    counterfactualMatch: counterfactualPass,
    failureCategory,
    perturbation,
  };
}
