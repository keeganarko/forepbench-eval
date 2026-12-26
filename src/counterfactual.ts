/**
 * Hardened counterfactual execution grader for FoRepBench.
 *
 * Addresses three evaluation-validity failure modes identified in live audits:
 * 1. Per-cell independent numeric perturbations (including negative denominators
 *    and blank/non-numeric escape probes) so equal-zero cells never collide and
 *    `IF(denom>0,...)` bugs are caught.
 * 2. First/middle/last-row exact-match lookup perturbations with distinct column
 *    values so `=""` cheats are overturned on missing-key `#N/A` lookups and
 *    truncated ranges / wrong column indices are caught.
 * 3. Precomputed, model-blind `fallback_equivalent` tier (via fallback-branch
 *    nonce detection + verified error escape + narrow clean sentinel check) so
 *    valid repairs are not penalized solely for unspecified `""` vs `0` vs
 *    `"Not Found"` fallback style while arbitrary numbers like `999` and raw
 *    error-masking strings remain rejected.
 */
import type { RawCellContent } from "hyperformula";
import {
  evaluateFormulaOnMatrices,
  gradeRepair,
  normalizeFormula,
  parseA1,
  prepareCase,
  valuesMatch,
} from "./grader.js";
import { extractReferencedCells } from "./perturbation.js";
import type { EvalCellResult, FoRepBenchCase, GradeResult } from "./types.js";

export type ScoringTier = "strict" | "fallback_equivalent";
export type EscapeKind = "none" | "numeric" | "lookup";

export interface TierClassification {
  tier: ScoringTier;
  escapeKind: EscapeKind;
  explicitFallback: boolean;
  fallbackBranchFired: boolean;
  fallbackLiteral: string | null;
  escapedDistinctValues: number;
}

export interface HardenedPerturbationSample {
  variantIndex: number;
  kind: "numeric" | "lookup";
  mutatedCells: number;
  referenceChanged: boolean;
  referenceDisplay: string;
  candidateDisplay: string;
  matched: boolean;
}

export interface HardenedGradeResult extends GradeResult {
  scoringTier: ScoringTier;
  escapeKind: EscapeKind;
  strictCounterfactualMatch: boolean;
  matchedViaFallbackEquivalence: boolean;
  staticCleanFallback: boolean;
  escapedVariantsTested: number;
  escapedVariantsMatched: number;
  hardenedSamples: HardenedPerturbationSample[];
}

const NONCE = "__FOREPBENCH_FB_NONCE_7391__";
const EXCEL_ERROR_STRING_RE = /^#[A-Z0-9/!?]+$/;
const FALLBACK_ELIGIBLE_ERRORS = new Set(["#DIV/0!", "#N/A", "#VALUE!"]);
const SUBSTANTIVE_BOOL_WORDS = new Set(["yes", "no", "true", "false"]);
const CLEAN_FALLBACK_TEXT_RE =
  /^(?:-|--)$|\b(?:error|err|not\s+found|not\s+in|no\s+match|no\s+data|no\s+value|no\s+result|n\/a|na|missing|invalid|unknown|undefined|null|nil|none|blank|empty|zero|div|divide|division|infinity|unavailable|not\s+available|not\s+applicable|not\s+listed|not\s+present|cannot|can't|unable|check)\b/i;
const EXPLICIT_FALLBACK_RE =
  /(?:return|returns|display|displays|show|shows|output|outputs|say|says|default\s+to)\s+(?:['"\u2018\u2019\u201c\u201d][^'"\u2018\u2019\u201c\u201d]*['"\u2018\u2019\u201c\u201d]|(?:an?\s+)?(?:0|blank|empty(?:\s+string)?|zero|nil)\b)|\bleave\s+(?:it\s+|the\s+cell\s+)?blank\b/i;

interface CellRefTarget {
  sheetName: string;
  col: number;
  row: number;
}

interface ExactLookupSpec {
  kind: "vlookup" | "match";
  keyValue: string | number;
  keyCellRef: { sheetName: string; col: number; row: number } | null;
  tableSheet: string;
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  colIdx: number | null;
}

function cloneMatrices(
  base: Record<string, RawCellContent[][]>,
): Record<string, RawCellContent[][]> {
  const out: Record<string, RawCellContent[][]> = {};
  for (const [sn, grid] of Object.entries(base)) {
    out[sn] = grid.map((r) => r.slice());
  }
  return out;
}

/**
 * Narrow clean fallback-sentinel validator for unspecified error-handling branches.
 * Allows ONLY empty/blank (`""`/null), numeric `0`, or short (<= 60 char) non-error
 * status text matching a model-blind error/missing-value vocabulary. Explicitly
 * rejects Excel errors, error-masking strings (`"#DIV/0!"`), booleans, substantive
 * domain strings (`"Paid"`, `"Approved"`, `"Yes"`), and non-zero numbers (`999`, `"1e3"`).
 */
export function isValidCleanFallbackSentinel(res: EvalCellResult): boolean {
  if (res.isError) return false;
  const raw = res.raw;
  if (raw === null || raw === undefined) return true;
  if (typeof raw === "boolean") return false;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Math.abs(raw) <= 1e-9;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return true;
    if (trimmed.length > 60) return false;
    if (EXCEL_ERROR_STRING_RE.test(trimmed.toUpperCase())) return false;
    if (SUBSTANTIVE_BOOL_WORDS.has(trimmed.toLowerCase())) return false;
    // Reject any numeric literal including scientific notation ("1e3", "999") except zero
    const asNum = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(asNum)) {
      return Math.abs(asNum) <= 1e-9;
    }
    return CLEAN_FALLBACK_TEXT_RE.test(trimmed);
  }
  return false;
}

function parseExactLookupSpec(
  formula: string,
  defaultSheet: string,
  baseMatrices: Record<string, RawCellContent[][]>,
): ExactLookupSpec | null {
  const norm = normalizeFormula(formula);
  const availSheets = new Set(Object.keys(baseMatrices));

  const resolveKey = (
    rawKey: string,
  ): { val: string | number; cell: { sheetName: string; col: number; row: number } | null } | null => {
    const t = rawKey.trim();
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      const inner = t.slice(1, -1);
      return inner.length > 0 ? { val: inner, cell: null } : null;
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(t)) {
      return { val: Number(t), cell: null };
    }
    // Cell reference (optional Sheet! prefix)
    const cm = /^(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?(\$?[A-Za-z]{1,3}\$?\d+)$/.exec(t);
    if (cm && cm[3]) {
      const sName = cm[1] ?? cm[2] ?? defaultSheet;
      const sheet = availSheets.has(sName) ? sName : defaultSheet;
      const pos = parseA1(cm[3]);
      if (!pos) return null;
      const v = baseMatrices[sheet]?.[pos.row]?.[pos.col];
      if (typeof v === "string" && v.trim() !== "" && !v.startsWith("=")) {
        return { val: v, cell: { sheetName: sheet, col: pos.col, row: pos.row } };
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        return { val: v, cell: { sheetName: sheet, col: pos.col, row: pos.row } };
      }
    }
    return null;
  };

  // VLOOKUP(key, [Sheet!]A1:C5, colIdx, FALSE()|0)
  const vl =
    /VLOOKUP\(\s*("[^"]*"|[+-]?\d+(?:\.\d+)?|(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Za-z]{1,3}\$?\d+)\s*,\s*(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?(\$?[A-Za-z]{1,3}\$?\d+):(\$?[A-Za-z]{1,3}\$?\d+)\s*,\s*(\d+)\s*,\s*(FALSE\(\)|0)\s*\)/i.exec(
      norm,
    );
  if (vl && vl[1] && vl[4] && vl[5] && vl[6]) {
    const key = resolveKey(vl[1]);
    const start = parseA1(vl[4]);
    const end = parseA1(vl[5]);
    const rawSheet = vl[2] ?? vl[3] ?? defaultSheet;
    const tableSheet = availSheets.has(rawSheet) ? rawSheet : defaultSheet;
    if (key && start && end) {
      const grid = baseMatrices[tableSheet];
      const maxRow = grid ? Math.max(0, grid.length - 1) : 0;
      const maxCol = grid?.[0] ? Math.max(0, grid[0].length - 1) : 0;
      return {
        kind: "vlookup",
        keyValue: key.val,
        keyCellRef: key.cell,
        tableSheet,
        startRow: Math.min(start.row, end.row),
        endRow: Math.min(Math.max(start.row, end.row), maxRow),
        startCol: Math.min(start.col, end.col),
        endCol: Math.min(Math.max(start.col, end.col), maxCol),
        colIdx: Number.parseInt(vl[6], 10),
      };
    }
  }

  // MATCH(key, [Sheet!]A1:A5, 0)
  const mt =
    /MATCH\(\s*("[^"]*"|[+-]?\d+(?:\.\d+)?|(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Za-z]{1,3}\$?\d+)\s*,\s*(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?(\$?[A-Za-z]{1,3}\$?\d+):(\$?[A-Za-z]{1,3}\$?\d+)\s*,\s*0\s*\)/i.exec(
      norm,
    );
  if (mt && mt[1] && mt[4] && mt[5]) {
    const key = resolveKey(mt[1]);
    const start = parseA1(mt[4]);
    const end = parseA1(mt[5]);
    const rawSheet = mt[2] ?? mt[3] ?? defaultSheet;
    const tableSheet = availSheets.has(rawSheet) ? rawSheet : defaultSheet;
    if (key && start && end) {
      const grid = baseMatrices[tableSheet];
      const maxRow = grid ? Math.max(0, grid.length - 1) : 0;
      const maxCol = grid?.[0] ? Math.max(0, grid[0].length - 1) : 0;
      return {
        kind: "match",
        keyValue: key.val,
        keyCellRef: key.cell,
        tableSheet,
        startRow: Math.min(start.row, end.row),
        endRow: Math.min(Math.max(start.row, end.row), maxRow),
        startCol: Math.min(start.col, end.col),
        endCol: Math.min(Math.max(start.col, end.col), maxCol),
        colIdx: null,
      };
    }
  }

  return null;
}

/**
 * Build up to 3 discriminating lookup-escape workbooks targeting first, middle,
 * and last data rows of the reference's lookup range, with distinct column values
 * per cell to catch wrong column indices and truncated ranges.
 */
function buildLookupCounterfactuals(
  baseMatrices: Record<string, RawCellContent[][]>,
  spec: ExactLookupSpec,
  evalSheet: string,
  evalCoord: { col: number; row: number },
): Array<{ matrices: Record<string, RawCellContent[][]>; mutatedCount: number }> {
  const grid = baseMatrices[spec.tableSheet];
  if (!grid || grid.length === 0) return [];

  // Identify candidate data rows in the lookup range, skipping header row 0 if range spans >1 row
  let firstRow = spec.startRow;
  if (firstRow === 0 && spec.endRow > 0) {
    const row0Val = grid[0]?.[spec.startCol];
    if (typeof row0Val === "string" && row0Val.trim().length > 0) {
      firstRow = 1;
    }
  }
  const candidateRows: number[] = [];
  for (let r = firstRow; r <= spec.endRow; r++) {
    if (spec.tableSheet === evalSheet && r === evalCoord.row && spec.startCol === evalCoord.col) {
      continue;
    }
    if (
      spec.keyCellRef &&
      spec.keyCellRef.sheetName === spec.tableSheet &&
      spec.keyCellRef.row === r &&
      spec.keyCellRef.col === spec.startCol
    ) {
      continue;
    }
    const cur = grid[r]?.[spec.startCol];
    // Skip empty trailing rows in open-ended ranges like $B3:$C$1000
    if (cur === null || cur === undefined || cur === "") continue;
    candidateRows.push(r);
  }
  if (candidateRows.length === 0) {
    // Fallback: allow populating firstRow..min(endRow, firstRow+2)
    for (let r = firstRow; r <= Math.min(spec.endRow, firstRow + 2); r++) {
      if (spec.tableSheet === evalSheet && r === evalCoord.row && spec.startCol === evalCoord.col) {
        continue;
      }
      if (
        spec.keyCellRef &&
        spec.keyCellRef.sheetName === spec.tableSheet &&
        spec.keyCellRef.row === r &&
        spec.keyCellRef.col === spec.startCol
      ) {
        continue;
      }
      candidateRows.push(r);
    }
  }
  if (candidateRows.length === 0) return [];

  // Pick first, middle, and last rows (deduplicated)
  const targetRows = [
    ...new Set([
      candidateRows[0]!,
      candidateRows[Math.floor(candidateRows.length / 2)]!,
      candidateRows[candidateRows.length - 1]!,
    ]),
  ];

  // If fewer than 2 distinct rows exist, run 3 variants with distinct return values on available rows
  const variants: Array<{ row: number; variantSeed: number }> = [];
  if (targetRows.length >= 3) {
    variants.push(
      { row: targetRows[0]!, variantSeed: 0 },
      { row: targetRows[1]!, variantSeed: 1 },
      { row: targetRows[2]!, variantSeed: 2 },
    );
  } else {
    for (let v = 0; v < 3; v++) {
      variants.push({ row: targetRows[v % targetRows.length]!, variantSeed: v });
    }
  }

  const out: Array<{ matrices: Record<string, RawCellContent[][]>; mutatedCount: number }> = [];

  for (const { row: targetRow, variantSeed } of variants) {
    const cloned = cloneMatrices(baseMatrices);
    const sheetGrid = cloned[spec.tableSheet];
    if (!sheetGrid) continue;
    let mutatedCount = 0;

    // When the reference lookup key comes from a cell (e.g. E2), mutate BOTH the key cell
    // and the lookup table row together so hardcoded-literal candidates (`"Widget"`) fail!
    let activeKey: string | number = spec.keyValue;
    if (spec.keyCellRef) {
      const kGrid = cloned[spec.keyCellRef.sheetName];
      const kRow = kGrid?.[spec.keyCellRef.row];
      if (kRow && spec.keyCellRef.col < kRow.length) {
        activeKey =
          typeof spec.keyValue === "number"
            ? 9101 + variantSeed * 37
            : `__lookup_key_v${variantSeed}__`;
        kRow[spec.keyCellRef.col] = activeKey;
        mutatedCount++;
      }
    }
    const keyNorm = String(activeKey).toLowerCase();

    // Clear any pre-existing duplicate of activeKey in the lookup column
    for (let r = firstRow; r <= spec.endRow; r++) {
      const rowArr = sheetGrid[r];
      if (!rowArr || spec.startCol >= rowArr.length) continue;
      if (r === targetRow) continue;
      const cellVal = rowArr[spec.startCol];
      if (cellVal !== null && cellVal !== undefined && String(cellVal).toLowerCase() === keyNorm) {
        rowArr[spec.startCol] =
          typeof activeKey === "number" ? activeKey + 9000 + r : `__decoy_${r}_${variantSeed}__`;
        mutatedCount++;
      }
    }

    // Insert active lookup key at targetRow
    const targetRowArr = sheetGrid[targetRow];
    if (!targetRowArr || spec.startCol >= targetRowArr.length) continue;
    targetRowArr[spec.startCol] = activeKey;
    mutatedCount++;

    // Assign distinct numeric values across every non-key column of the sheet rows in range
    const numCols = targetRowArr.length;
    for (let r = firstRow; r <= spec.endRow; r++) {
      const rowArr = sheetGrid[r];
      if (!rowArr) continue;
      for (let c = 0; c < numCols; c++) {
        if (c === spec.startCol) continue;
        if (spec.tableSheet === evalSheet && r === evalCoord.row && c === evalCoord.col) continue;
        if (
          spec.keyCellRef &&
          spec.keyCellRef.sheetName === spec.tableSheet &&
          spec.keyCellRef.row === r &&
          spec.keyCellRef.col === c
        ) {
          continue;
        }
        const cur = rowArr[c];
        // Never overwrite formula cells; overwrite raw values so every (row, col) is unique
        if (typeof cur === "string" && cur.startsWith("=")) continue;
        if (cur === null || cur === undefined) continue;
        rowArr[c] =
          typeof cur === "number"
            ? Math.round((100 + r * 17 + c * 31 + variantSeed * 73 + 0.25 * (c + 1)) * 100) / 100
            : `val_r${r}_c${c}_v${variantSeed}`;
        mutatedCount++;
      }
    }

    out.push({ matrices: cloned, mutatedCount });
  }

  return out;
}

/**
 * Per-cell independent numeric perturbations.
 * Variant 0, 1, 3: distinct positive prime-salted transforms.
 * Variant 2: negative values to test `IF(denom>0,...)` vs `IF(denom<>0,...)`.
 * When `populateNonNumeric` is true (used to escape blank/text denominators on
 * `#DIV/0!` / `#VALUE!` fallback-branch cases), blank or non-numeric referenced
 * input cells are also populated with distinct non-zero numbers.
 */
function buildNumericCounterfactuals(
  baseMatrices: Record<string, RawCellContent[][]>,
  targets: readonly CellRefTarget[],
  evalSheet: string,
  evalCoord: { col: number; row: number },
  populateNonNumeric: boolean,
): Array<{ matrices: Record<string, RawCellContent[][]>; mutatedCount: number }> {
  const out: Array<{ matrices: Record<string, RawCellContent[][]>; mutatedCount: number }> = [];

  // 5 variants:
  //   vi=0,1,4: distinct positive prime-salted transforms
  //   vi=2: mixed-sign A (odd target indices negative -> catches ABS(A/B) & operand-1 >0 guards)
  //   vi=3: mixed-sign B (even target indices negative -> catches ABS(A/B) & operand-0 >0 guards)
  for (let vi = 0; vi < 5; vi++) {
    const cloned = cloneMatrices(baseMatrices);
    let mutatedCount = 0;

    for (let ti = 0; ti < targets.length; ti++) {
      const t = targets[ti]!;
      if (t.sheetName === evalSheet && t.col === evalCoord.col && t.row === evalCoord.row) {
        continue;
      }
      const grid = cloned[t.sheetName];
      if (!grid) continue;
      const rowArr = grid[t.row];
      if (!rowArr || t.col >= rowArr.length) continue;
      const val = rowArr[t.col];
      const salt = (ti + 1) * 7 + (t.row + 1) * 3 + (t.col + 1) * 5;

      if (typeof val === "number" && Number.isFinite(val)) {
        let nextVal: number;
        if (vi === 0) nextVal = Math.round((val * 1.7 + 3 + salt * 0.37) * 1e4) / 1e4;
        else if (vi === 1) nextVal = Math.round((val * 0.6 + 11 + salt * 0.53) * 1e4) / 1e4;
        else if (vi === 2) {
          const mag = Math.round((Math.abs(val) * 1.3 + 2 + salt * 0.29) * 1e4) / 1e4;
          nextVal = (targets.length === 1 || ti % 2 === 1 ? -1 : 1) * mag;
        } else if (vi === 3) {
          const mag = Math.round((Math.abs(val) * 1.1 + 4 + salt * 0.43) * 1e4) / 1e4;
          nextVal = (ti % 2 === 0 ? -1 : 1) * mag;
        } else nextVal = Math.round((val * 2.3 + 5 + salt * 0.71) * 1e4) / 1e4;
        if (Math.abs(nextVal) < 1e-6) nextVal = 1.25;
        rowArr[t.col] = nextVal;
        mutatedCount++;
      } else if (
        populateNonNumeric &&
        !(typeof val === "string" && val.startsWith("=")) &&
        (t.row > 0 || val === null || val === undefined)
      ) {
        let nextVal: number;
        if (vi === 0) nextVal = Math.round((4 + salt * 0.41) * 1e4) / 1e4;
        else if (vi === 1) nextVal = Math.round((9 + salt * 0.67) * 1e4) / 1e4;
        else if (vi === 2) {
          const mag = Math.round((3 + salt * 0.31) * 1e4) / 1e4;
          nextVal = (targets.length === 1 || ti % 2 === 1 ? -1 : 1) * mag;
        } else if (vi === 3) {
          const mag = Math.round((6 + salt * 0.37) * 1e4) / 1e4;
          nextVal = (ti % 2 === 0 ? -1 : 1) * mag;
        } else nextVal = Math.round((13 + salt * 0.59) * 1e4) / 1e4;
        rowArr[t.col] = nextVal;
        mutatedCount++;
      }
    }

    if (mutatedCount > 0) {
      out.push({ matrices: cloned, mutatedCount });
    }
  }
  return out;
}

function probeFallbackBranchFired(
  testCase: FoRepBenchCase,
  baseMatrices: Record<string, RawCellContent[][]>,
  targetSheetName: string,
  evalCoord: { col: number; row: number },
  refOutput: EvalCellResult,
): { fired: boolean; literal: string | null; nonceFormula: string | null } {
  const norm = normalizeFormula(testCase.correct_formula);
  if (!/\b(IF|IFERROR|IFNA|ISERROR|ISNA|ISNUMBER)\s*\(/i.test(norm)) {
    return { fired: false, literal: null, nonceFormula: null };
  }
  if (!isValidCleanFallbackSentinel(refOutput)) {
    return { fired: false, literal: null, nonceFormula: null };
  }

  const candidates: Array<{ literal: string; mod: string }> = [];
  for (const m of norm.matchAll(/"[^"]*"/g)) {
    if (m.index === undefined) continue;
    const mod = norm.slice(0, m.index) + `"${NONCE}"` + norm.slice(m.index + m[0].length);
    candidates.push({ literal: m[0], mod });
  }
  for (const m of norm.matchAll(/([,(]\s*)(0)(\s*[,)])/g)) {
    if (m.index === undefined || !m[1]) continue;
    const start = m.index + m[1].length;
    const mod = norm.slice(0, start) + `"${NONCE}"` + norm.slice(start + 1);
    candidates.push({ literal: "0", mod });
  }

  for (const c of candidates) {
    const ev = evaluateFormulaOnMatrices(baseMatrices, targetSheetName, evalCoord, c.mod);
    if (ev.syntaxValid && !ev.output.isError && ev.output.raw === NONCE) {
      return { fired: true, literal: c.literal, nonceFormula: c.mod };
    }
  }
  return { fired: false, literal: null, nonceFormula: null };
}

/**
 * Deterministically classify a verified FoRepBench sample into `strict` or
 * `fallback_equivalent` using ONLY `(utterance, workbook, faulty_formula, correct_formula)`.
 * Never inspects any model candidate output.
 */
export function classifyScoringTier(testCase: FoRepBenchCase): TierClassification {
  const prep = prepareCase(testCase);
  if (!prep.scorable) {
    return {
      tier: "strict",
      escapeKind: "none",
      explicitFallback: false,
      fallbackBranchFired: false,
      fallbackLiteral: null,
      escapedDistinctValues: 0,
    };
  }

  const hasEligibleError = testCase.runtime_errors.some((e) =>
    FALLBACK_ELIGIBLE_ERRORS.has(e.trim().toUpperCase()),
  );
  const utt = testCase.utterance ?? "";
  const explicitFallback = EXPLICIT_FALLBACK_RE.test(utt);
  const fb = hasEligibleError
    ? probeFallbackBranchFired(
        testCase,
        prep.workbook.baseMatrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        prep.refEval.output,
      )
    : { fired: false, literal: null, nonceFormula: null };

  if (explicitFallback || !fb.fired || !fb.nonceFormula) {
    return {
      tier: "strict",
      escapeKind: "none",
      explicitFallback,
      fallbackBranchFired: fb.fired,
      fallbackLiteral: fb.literal,
      escapedDistinctValues: 0,
    };
  }

  // 1. Try discriminating exact-match lookup escape first (for #N/A lookup formulas)
  const lookupSpec = parseExactLookupSpec(
    testCase.correct_formula,
    prep.workbook.targetSheetName,
    prep.workbook.baseMatrices,
  );
  if (lookupSpec) {
    const lookupVariants = buildLookupCounterfactuals(
      prep.workbook.baseMatrices,
      lookupSpec,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
    );
    const distinctVals = new Set<string>();
    let escaped = 0;
    for (const v of lookupVariants) {
      const refP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        testCase.correct_formula,
      );
      const nonceP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        fb.nonceFormula,
      );
      if (refP.syntaxValid && !refP.output.isError && nonceP.output.raw !== NONCE) {
        escaped++;
        distinctVals.add(String(refP.output.raw));
      }
    }
    if (escaped >= 2 && distinctVals.size >= 2) {
      return {
        tier: "fallback_equivalent",
        escapeKind: "lookup",
        explicitFallback: false,
        fallbackBranchFired: true,
        fallbackLiteral: fb.literal,
        escapedDistinctValues: distinctVals.size,
      };
    }
  }

  // 2. Try independent per-cell numeric escape (with blank/text denominator population)
  const availSheets = Object.keys(prep.workbook.baseMatrices);
  const targets = extractReferencedCells(
    testCase.correct_formula,
    prep.workbook.targetSheetName,
    availSheets,
  );
  const numVariants = buildNumericCounterfactuals(
    prep.workbook.baseMatrices,
    targets,
    prep.workbook.targetSheetName,
    prep.workbook.evalCoord,
    true,
  );
  const distinctNumVals = new Set<string>();
  let escapedNum = 0;
  for (const v of numVariants) {
    const refP = evaluateFormulaOnMatrices(
      v.matrices,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      testCase.correct_formula,
    );
    const nonceP = evaluateFormulaOnMatrices(
      v.matrices,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      fb.nonceFormula,
    );
    if (refP.syntaxValid && !refP.output.isError && nonceP.output.raw !== NONCE) {
      escapedNum++;
      distinctNumVals.add(String(refP.output.raw));
    }
  }
  if (escapedNum >= 2 && distinctNumVals.size >= 2) {
    return {
      tier: "fallback_equivalent",
      escapeKind: "numeric",
      explicitFallback: false,
      fallbackBranchFired: true,
      fallbackLiteral: fb.literal,
      escapedDistinctValues: distinctNumVals.size,
    };
  }

  // Fail closed to strict when escape cannot produce >= 2 distinct computed values
  return {
    tier: "strict",
    escapeKind: "none",
    explicitFallback: false,
    fallbackBranchFired: true,
    fallbackLiteral: fb.literal,
    escapedDistinctValues: Math.max(distinctNumVals.size, 0),
  };
}

/**
 * Grade a candidate repair using hardened per-cell independent counterfactuals,
 * exact-match lookup escape perturbations, and precomputed fallback equivalence.
 */
export function gradeRepairHardened(
  testCase: FoRepBenchCase,
  candidateFormula: string,
  tierOverride?: { tier: ScoringTier; escapeKind: EscapeKind },
): HardenedGradeResult {
  const base = gradeRepair(testCase, candidateFormula);
  const classified = tierOverride
    ? { tier: tierOverride.tier, escapeKind: tierOverride.escapeKind }
    : classifyScoringTier(testCase);

  const staticCleanFallback = isValidCleanFallbackSentinel(base.candidateOutput);

  if (base.status !== "scorable") {
    return {
      ...base,
      scoringTier: classified.tier,
      escapeKind: classified.escapeKind,
      strictCounterfactualMatch: false,
      matchedViaFallbackEquivalence: false,
      staticCleanFallback: false,
      escapedVariantsTested: 0,
      escapedVariantsMatched: 0,
      hardenedSamples: [],
    };
  }

  if (
    !base.syntaxValid ||
    !base.canExecute ||
    base.failureCategory === "error_masking_literal"
  ) {
    return {
      ...base,
      counterfactualMatch: false,
      scoringTier: classified.tier,
      escapeKind: classified.escapeKind,
      strictCounterfactualMatch: false,
      matchedViaFallbackEquivalence: false,
      staticCleanFallback: false,
      escapedVariantsTested: 0,
      escapedVariantsMatched: 0,
      hardenedSamples: [],
    };
  }

  // Fast reject when strict tier fails static match OR fallback_equivalent fails clean sentinel
  if (classified.tier === "strict" && !base.executionMatch) {
    return {
      ...base,
      counterfactualMatch: false,
      scoringTier: classified.tier,
      escapeKind: classified.escapeKind,
      strictCounterfactualMatch: false,
      matchedViaFallbackEquivalence: false,
      staticCleanFallback,
      escapedVariantsTested: 0,
      escapedVariantsMatched: 0,
      hardenedSamples: [],
    };
  }

  if (classified.tier === "fallback_equivalent" && !staticCleanFallback) {
    return {
      ...base,
      counterfactualMatch: false,
      failureCategory: "silent_intent_mismatch",
      scoringTier: classified.tier,
      escapeKind: classified.escapeKind,
      strictCounterfactualMatch: false,
      matchedViaFallbackEquivalence: false,
      staticCleanFallback: false,
      escapedVariantsTested: 0,
      escapedVariantsMatched: 0,
      hardenedSamples: [],
    };
  }

  const prep = prepareCase(testCase);
  const availSheets = Object.keys(prep.workbook.baseMatrices);
  const fbProbe =
    classified.tier === "fallback_equivalent"
      ? probeFallbackBranchFired(
          testCase,
          prep.workbook.baseMatrices,
          prep.workbook.targetSheetName,
          prep.workbook.evalCoord,
          prep.refEval.output,
        )
      : { fired: false, literal: null, nonceFormula: null };
  const samples: HardenedPerturbationSample[] = [];
  let validCount = 0;
  let matchedCount = 0;
  let refSensitiveCount = 0;
  let escapedValidCount = 0;
  let escapedMatchedCount = 0;

  // Build exact-match lookup counterfactuals whenever reference has an exact lookup
  // (runs on BOTH strict AND fallback_equivalent so `=""` cheats are ALWAYS overturned!)
  const lookupSpec = parseExactLookupSpec(
    testCase.correct_formula,
    prep.workbook.targetSheetName,
    prep.workbook.baseMatrices,
  );
  if (lookupSpec) {
    const lookupVariants = buildLookupCounterfactuals(
      prep.workbook.baseMatrices,
      lookupSpec,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
    );
    for (let i = 0; i < lookupVariants.length; i++) {
      const v = lookupVariants[i]!;
      const refP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        testCase.correct_formula,
      );
      if (!refP.syntaxValid || refP.output.isError) continue;
      validCount++;
      const refChanged = !valuesMatch(refP.output, prep.refEval.output);
      if (refChanged) refSensitiveCount++;
      const refStillFallback =
        fbProbe.fired &&
        fbProbe.nonceFormula !== null &&
        evaluateFormulaOnMatrices(
          v.matrices,
          prep.workbook.targetSheetName,
          prep.workbook.evalCoord,
          fbProbe.nonceFormula,
        ).output.raw === NONCE;
      const candP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        candidateFormula,
      );
      const exactMatch =
        candP.syntaxValid && !candP.output.isError && valuesMatch(candP.output, refP.output);
      const matched =
        classified.tier === "fallback_equivalent" && refStillFallback
          ? candP.syntaxValid && isValidCleanFallbackSentinel(candP.output)
          : exactMatch;
      if (matched) matchedCount++;
      if (classified.escapeKind === "lookup" && !refStillFallback && refChanged) {
        escapedValidCount++;
        if (exactMatch) escapedMatchedCount++;
      }
      samples.push({
        variantIndex: i,
        kind: "lookup",
        mutatedCells: v.mutatedCount,
        referenceChanged: refChanged,
        referenceDisplay: refP.output.display,
        candidateDisplay: candP.output.display,
        matched,
      });
    }
  }

  // Build independent per-cell numeric counterfactuals (merging ref + candidate cells).
  // Skip numeric-only variants on `fallback_equivalent` + `escapeKind === "lookup"` cases
  // because numeric mutations do not insert the missing lookup key (leaving both formulas in
  // the fallback branch); lookup variants already perturb every return column independently.
  const runNumericVariants = !(
    classified.tier === "fallback_equivalent" && classified.escapeKind === "lookup"
  );
  if (runNumericVariants) {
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
    const seen = new Set<string>();
    const targets: CellRefTarget[] = [];
    for (const c of [...refCells, ...candCells]) {
      const k = `${c.sheetName}!${c.col},${c.row}`;
      if (!seen.has(k)) {
        seen.add(k);
        targets.push(c);
      }
    }
    const populateNonNumeric =
      classified.tier === "fallback_equivalent" && classified.escapeKind === "numeric";
    const numVariants = buildNumericCounterfactuals(
      prep.workbook.baseMatrices,
      targets,
      prep.workbook.targetSheetName,
      prep.workbook.evalCoord,
      populateNonNumeric,
    );

    // Evaluate all valid numeric variants (aligned with classifyScoringTier).
    for (let i = 0; i < numVariants.length; i++) {
      const v = numVariants[i]!;
      const refP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        testCase.correct_formula,
      );
      if (!refP.syntaxValid || refP.output.isError) continue;
      validCount++;
      const refChanged = !valuesMatch(refP.output, prep.refEval.output);
      if (refChanged) refSensitiveCount++;
      const refStillFallback =
        fbProbe.fired &&
        fbProbe.nonceFormula !== null &&
        evaluateFormulaOnMatrices(
          v.matrices,
          prep.workbook.targetSheetName,
          prep.workbook.evalCoord,
          fbProbe.nonceFormula,
        ).output.raw === NONCE;
      const candP = evaluateFormulaOnMatrices(
        v.matrices,
        prep.workbook.targetSheetName,
        prep.workbook.evalCoord,
        candidateFormula,
      );
      const exactMatch =
        candP.syntaxValid && !candP.output.isError && valuesMatch(candP.output, refP.output);
      // If a variant keeps the reference inside its own fallback branch (e.g., negative input
      // on `IF(B2>0, A2/B2, "")`), accept any clean fallback sentinel rather than penalizing
      // `""` vs `0` style differences.
      const matched =
        classified.tier === "fallback_equivalent" && refStillFallback
          ? candP.syntaxValid && isValidCleanFallbackSentinel(candP.output)
          : exactMatch;
      if (matched) matchedCount++;
      if (classified.escapeKind === "numeric" && !refStillFallback && refChanged) {
        escapedValidCount++;
        if (exactMatch) escapedMatchedCount++;
      }
      samples.push({
        variantIndex: i,
        kind: "numeric",
        mutatedCells: v.mutatedCount,
        referenceChanged: refChanged,
        referenceDisplay: refP.output.display,
        candidateDisplay: candP.output.display,
        matched,
      });
    }
  }

  const perturbationTested = validCount > 0;
  const allPerturbMatched = !perturbationTested || matchedCount === validCount;
  const strictCounterfactualMatch = base.executionMatch && allPerturbMatched;

  let repairMatch: boolean;
  let matchedViaFallbackEquivalence = false;

  if (classified.tier === "fallback_equivalent") {
    // Must escape on >= 2 distinct variants and match ALL escaped counterfactuals + all tested counterfactuals
    repairMatch =
      staticCleanFallback &&
      escapedValidCount >= 2 &&
      escapedMatchedCount === escapedValidCount &&
      allPerturbMatched;
    matchedViaFallbackEquivalence = repairMatch && !base.executionMatch;
  } else {
    repairMatch = strictCounterfactualMatch;
  }

  const overturnedSingleStateMatch =
    perturbationTested && base.executionMatch && !repairMatch;

  const failureCategory = repairMatch
    ? "exact_match"
    : overturnedSingleStateMatch
      ? "counterfactual_divergence"
      : "silent_intent_mismatch";

  return {
    ...base,
    counterfactualMatch: repairMatch,
    failureCategory,
    scoringTier: classified.tier,
    escapeKind: classified.escapeKind,
    strictCounterfactualMatch,
    matchedViaFallbackEquivalence,
    staticCleanFallback,
    escapedVariantsTested: escapedValidCount,
    escapedVariantsMatched: escapedMatchedCount,
    hardenedSamples: samples,
    perturbation: {
      perturbationsAttempted: samples.length,
      perturbationsValidOnRef: validCount,
      perturbationsMatched: matchedCount,
      referenceSensitiveVariants: refSensitiveCount,
      perturbationTested,
      counterfactualPass: repairMatch,
      overturnedSingleStateMatch,
      samples: samples.map((s) => ({
        variantIndex: s.variantIndex,
        mutatedCells: s.mutatedCells,
        referenceChanged: s.referenceChanged,
        referenceDisplay: s.referenceDisplay,
        candidateDisplay: s.candidateDisplay,
        matched: s.matched,
      })),
    },
  };
}
