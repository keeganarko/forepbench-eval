import { DetailedCellError, HyperFormula, type RawCellContent } from "hyperformula";
import type {
  EvalCellResult,
  FailureCategory,
  FoRepBenchCase,
  GradeResult,
  RawCell,
} from "./types.js";

const EXCEL_ERROR_LITERALS = new Set([
  "#VALUE!",
  "#N/A",
  "#DIV/0!",
  "#NAME?",
  "#REF!",
  "#NUM!",
  "#NULL!",
  "#ERROR!",
  "#SPILL!",
  "#CALC!",
]);

const FLOAT_TOLERANCE = 1e-6;
const MAX_SAFE_ROWS = 5000;
const MAX_SAFE_COLS = 250;

export interface ParsedTargetLocation {
  sheetName: string | null;
  col: number;
  row: number;
}

export function parseA1(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m || !m[1] || !m[2]) return null;
  const letters = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  const row = Number.parseInt(m[2], 10) - 1;
  if (!Number.isFinite(row) || row < 0 || col < 1) return null;
  return { col: col - 1, row };
}

/**
 * Parse an Excel formula and optionally extract a leading target-cell assignment prefix
 * such as `'Sales Q1'!D2=SUM(A1:A3)` or `Sheet1!D2=B2*C2` or `D2=B2*C2`.
 */
export function splitAssignmentPrefix(raw: string): {
  target: ParsedTargetLocation | null;
  formulaBody: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { target: null, formulaBody: "" };

  // Matches optional quoted ('Sales Q1'!) or unquoted (Sheet1!) sheet prefix + A1 cell + '='
  const m =
    /^(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?(\$?[A-Za-z]{1,3}\$?\d+)\s*=\s*(.+)$/.exec(trimmed);
  if (m && m[3] && m[4]) {
    const coord = parseA1(m[3]);
    if (coord) {
      return {
        target: {
          sheetName: m[1] ?? m[2] ?? null,
          col: coord.col,
          row: coord.row,
        },
        formulaBody: m[4].trim(),
      };
    }
  }
  return { target: null, formulaBody: trimmed };
}

/**
 * Normalize Excel formula syntax for HyperFormula:
 * 1. Strip optional target-cell assignment prefix (`'Sales Q1'!D2=`, `Sheet1!D2=`, `D2=`).
 * 2. Ensure leading `=`.
 * 3. Convert bare Excel boolean literals TRUE/FALSE outside string quotes to TRUE()/FALSE()
 *    because HyperFormula treats bare TRUE/FALSE as named expressions.
 */
export function normalizeFormula(formula: string): string {
  const { formulaBody } = splitAssignmentPrefix(formula);
  if (!formulaBody) return "";
  const withEq = formulaBody.startsWith("=") ? formulaBody : `=${formulaBody}`;

  let out = "";
  let inQuotes = false;
  let i = 0;
  while (i < withEq.length) {
    const ch = withEq[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
      i++;
      continue;
    }
    if (!inQuotes) {
      const rest = withEq.slice(i);
      const bm = /^(TRUE|FALSE)\b(?!\s*\()/i.exec(rest);
      if (bm && bm[1]) {
        const prev = i > 0 ? withEq[i - 1]! : "";
        if (!/[A-Za-z0-9_.]/.test(prev)) {
          out += `${bm[1].toUpperCase()}()`;
          i += bm[1].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function coerceCellValue(cell: RawCell): RawCellContent {
  if (cell.f && typeof cell.f === "string" && cell.f.trim().length > 0) {
    return normalizeFormula(cell.f);
  }
  const t = (cell.t ?? "").toLowerCase();
  const v = cell.v;

  if (v === null || v === undefined || t === "z" || t === "nan") {
    return null;
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (s.toLowerCase() === "nan" || s === "") return null;
    if (t === "f" || s.startsWith("=")) return normalizeFormula(s);
    if (t === "n") {
      const n = Number(s);
      return Number.isFinite(n) ? n : s;
    }
    if (t === "b") {
      if (s.toLowerCase() === "true") return true;
      if (s.toLowerCase() === "false") return false;
    }
    return v;
  }
  if (typeof v === "number") {
    return Number.isFinite(v) ? v : null;
  }
  if (typeof v === "boolean") {
    return v;
  }
  return null;
}

export interface PreparedWorkbook {
  oversized: boolean;
  oversizedReason: string | null;
  targetSheetName: string;
  evalCoord: { col: number; row: number };
  baseMatrices: Record<string, RawCellContent[][]>;
}

function resolveTargetLocation(
  testCase: FoRepBenchCase,
  formulaForFallback: string,
): { sheetName: string; explicitCoord: { col: number; row: number } | undefined } {
  const sheetsObj = testCase.data.sheets ?? {};
  const sheetNames = Object.keys(sheetsObj);
  const primarySheet = sheetNames[0] ?? "Sheet1";

  let targetSheetName = primarySheet;
  let explicitCoord: { col: number; row: number } | undefined;

  if (testCase.faulty_formula_cell_location) {
    const rawLoc = testCase.faulty_formula_cell_location.trim();
    const m = /^(?:(?:'([^']+)'|([^!]+))!)?(.+)$/.exec(rawLoc);
    if (m) {
      const sName = m[1] ?? m[2];
      if (sName && sheetsObj[sName]) targetSheetName = sName;
      if (m[3]) explicitCoord = parseA1(m[3]) ?? undefined;
    }
  } else {
    const prefix = splitAssignmentPrefix(formulaForFallback).target;
    if (prefix) {
      if (prefix.sheetName && sheetsObj[prefix.sheetName]) {
        targetSheetName = prefix.sheetName;
      }
      explicitCoord = { col: prefix.col, row: prefix.row };
    }
  }
  return { sheetName: targetSheetName, explicitCoord };
}

export function prepareWorkbook(
  testCase: FoRepBenchCase,
  formulaForFallback = "",
): PreparedWorkbook {
  const sheetsObj = testCase.data.sheets ?? {};
  const sheetNames = Object.keys(sheetsObj);
  if (sheetNames.length === 0) {
    return {
      oversized: true,
      oversizedReason: "Workbook contains no sheets",
      targetSheetName: "Sheet1",
      evalCoord: { col: 0, row: 0 },
      baseMatrices: {},
    };
  }

  const { sheetName: targetSheetName, explicitCoord } = resolveTargetLocation(
    testCase,
    formulaForFallback,
  );

  const baseMatrices: Record<string, RawCellContent[][]> = {};
  let evalCoord = { col: 0, row: 0 };

  for (const name of sheetNames) {
    const cells = sheetsObj[name]?.cells ?? {};
    let maxRow = 0;
    let maxCol = 0;
    const parsed: Array<{ col: number; row: number; value: RawCellContent }> = [];

    for (const [ref, cell] of Object.entries(cells)) {
      const pos = parseA1(ref);
      if (!pos) continue;
      if (pos.row >= MAX_SAFE_ROWS || pos.col >= MAX_SAFE_COLS) {
        return {
          oversized: true,
          oversizedReason: `Cell ${ref} exceeds safe grid bounds (${MAX_SAFE_ROWS}x${MAX_SAFE_COLS})`,
          targetSheetName,
          evalCoord: { col: 0, row: 0 },
          baseMatrices: {},
        };
      }
      maxRow = Math.max(maxRow, pos.row);
      maxCol = Math.max(maxCol, pos.col);
      parsed.push({ col: pos.col, row: pos.row, value: coerceCellValue(cell) });
    }

    let coordForSheet: { col: number; row: number } | undefined;
    if (name === targetSheetName) {
      coordForSheet = explicitCoord ?? { col: maxCol + 2, row: 0 };
      evalCoord = coordForSheet;
      maxRow = Math.max(maxRow, coordForSheet.row);
      maxCol = Math.max(maxCol, coordForSheet.col);
    }

    const grid: RawCellContent[][] = Array.from({ length: maxRow + 1 }, () =>
      Array.from({ length: maxCol + 1 }, () => null),
    );
    for (const item of parsed) {
      const rowArr = grid[item.row];
      if (rowArr) rowArr[item.col] = item.value;
    }
    baseMatrices[name] = grid;
  }

  return {
    oversized: false,
    oversizedReason: null,
    targetSheetName,
    evalCoord,
    baseMatrices,
  };
}

const MAX_CELL_DISPLAY_LEN = 512;

function inspectCellValue(raw: unknown): EvalCellResult {
  if (raw instanceof DetailedCellError) {
    return {
      raw: raw.value,
      isError: true,
      errorCode: raw.value,
      display: `${raw.value} (${raw.message})`.slice(0, MAX_CELL_DISPLAY_LEN),
    };
  }
  if (raw === null || raw === undefined) {
    return { raw: null, isError: false, errorCode: null, display: "" };
  }
  const s = String(raw);
  const capped = s.length > MAX_CELL_DISPLAY_LEN ? s.slice(0, MAX_CELL_DISPLAY_LEN) : s;
  return {
    raw: typeof raw === "string" && raw.length > MAX_CELL_DISPLAY_LEN ? capped : raw,
    isError: false,
    errorCode: null,
    display: capped,
  };
}

export function evaluateFormulaOnMatrices(
  baseMatrices: Record<string, RawCellContent[][]>,
  targetSheetName: string,
  evalCoord: { col: number; row: number },
  formula: string,
): { syntaxValid: boolean; output: EvalCellResult } {
  const normalized = normalizeFormula(formula);
  if (!normalized || normalized === "=") {
    return {
      syntaxValid: false,
      output: { raw: null, isError: true, errorCode: "#ERROR!", display: "Empty formula" },
    };
  }

  // Deep-copy only the target row to avoid mutating cached base matrices
  const matrices: Record<string, RawCellContent[][]> = {};
  for (const [sName, grid] of Object.entries(baseMatrices)) {
    if (sName === targetSheetName) {
      const cloned = grid.slice();
      const targetRow = (cloned[evalCoord.row] ?? []).slice();
      targetRow[evalCoord.col] = normalized;
      cloned[evalCoord.row] = targetRow;
      matrices[sName] = cloned;
    } else {
      matrices[sName] = grid;
    }
  }

  const hf = HyperFormula.buildFromSheets(matrices, {
    licenseKey: "gpl-v3",
    useArrayArithmetic: true,
    maxRows: MAX_SAFE_ROWS,
    maxColumns: MAX_SAFE_COLS,
  });

  try {
    const sheetId = hf.getSheetId(targetSheetName);
    if (sheetId === undefined) {
      return {
        syntaxValid: false,
        output: { raw: null, isError: true, errorCode: "#REF!", display: "Target sheet missing" },
      };
    }

    const validFormula = hf.validateFormula(normalized);
    const val = hf.getCellValue({ sheet: sheetId, col: evalCoord.col, row: evalCoord.row });
    const inspected = inspectCellValue(val);

    const isSyntaxParseError =
      !validFormula || (inspected.isError && inspected.errorCode === "#ERROR!");

    return {
      syntaxValid: !isSyntaxParseError,
      output: inspected,
    };
  } finally {
    hf.destroy();
  }
}

export function evaluateFormulaOnCase(
  testCase: FoRepBenchCase,
  formula: string,
): { syntaxValid: boolean; output: EvalCellResult; oversized?: boolean } {
  const prep = prepareWorkbook(testCase, testCase.correct_formula);
  if (prep.oversized) {
    return {
      syntaxValid: false,
      oversized: true,
      output: {
        raw: null,
        isError: true,
        errorCode: "#ERROR!",
        display: prep.oversizedReason ?? "Oversized workbook",
      },
    };
  }
  return evaluateFormulaOnMatrices(
    prep.baseMatrices,
    prep.targetSheetName,
    prep.evalCoord,
    formula,
  );
}

/**
 * Excel-faithful single-cell scalar comparison:
 * - Numeric comparison with 1e-6 relative tolerance
 * - Case-insensitive string equality (matching Excel's `=` operator semantics)
 * - Numeric-string vs number scalar equivalence
 */
export function valuesMatch(a: EvalCellResult, b: EvalCellResult): boolean {
  if (a.isError || b.isError) return false;
  return scalarsEqual(a.raw, b.raw);
}

function scalarsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "boolean" || typeof b === "boolean") {
    return a === b;
  }
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= FLOAT_TOLERANCE * Math.max(1, Math.abs(b));
  }
  if (
    (typeof a === "number" || typeof a === "string") &&
    (typeof b === "number" || typeof b === "string")
  ) {
    const sa = String(a).trim();
    const sb = String(b).trim();
    if (sa !== "" && sb !== "") {
      const na = Number(sa);
      const nb = Number(sb);
      if (Number.isFinite(na) && Number.isFinite(nb)) {
        return Math.abs(na - nb) <= FLOAT_TOLERANCE * Math.max(1, Math.abs(nb));
      }
    }
    // Excel string comparison is case-insensitive
    return sa.toLowerCase() === sb.toLowerCase();
  }
  return false;
}

export function classifyFailure(
  syntaxValid: boolean,
  canExecute: boolean,
  executionMatch: boolean,
  counterfactualMatch: boolean,
  candidateOutput: EvalCellResult,
): FailureCategory {
  if (executionMatch && counterfactualMatch) return "exact_match";
  if (executionMatch && !counterfactualMatch) return "counterfactual_divergence";
  if (!syntaxValid) return "syntax_error";
  if (!canExecute) return "runtime_error";

  // Catches the Paper Figure 8 anti-pattern: returning literal string "#VALUE!" / "#N/A"
  if (
    typeof candidateOutput.raw === "string" &&
    EXCEL_ERROR_LITERALS.has(candidateOutput.raw.trim().toUpperCase())
  ) {
    return "error_masking_literal";
  }

  return "silent_intent_mismatch";
}

export interface PreparedCase {
  testCase: FoRepBenchCase;
  workbook: PreparedWorkbook;
  refEval: { syntaxValid: boolean; output: EvalCellResult };
  scorable: boolean;
  ungradableReason: string | null;
}

const caseCache = new Map<string, PreparedCase>();

export function prepareCase(testCase: FoRepBenchCase): PreparedCase {
  const cached = caseCache.get(testCase.id);
  if (cached && cached.testCase === testCase) return cached;

  const workbook = prepareWorkbook(testCase, testCase.correct_formula);
  if (workbook.oversized) {
    const prep: PreparedCase = {
      testCase,
      workbook,
      refEval: {
        syntaxValid: false,
        output: {
          raw: null,
          isError: true,
          errorCode: "#ERROR!",
          display: workbook.oversizedReason ?? "Oversized workbook",
        },
      },
      scorable: false,
      ungradableReason: workbook.oversizedReason ?? "Oversized workbook",
    };
    caseCache.set(testCase.id, prep);
    return prep;
  }

  const refEval = evaluateFormulaOnMatrices(
    workbook.baseMatrices,
    workbook.targetSheetName,
    workbook.evalCoord,
    testCase.correct_formula,
  );

  const scorable = refEval.syntaxValid && !refEval.output.isError;
  const ungradableReason = scorable
    ? null
    : `Reference formula failed in HyperFormula: ${refEval.output.display}`;

  const prep: PreparedCase = {
    testCase,
    workbook,
    refEval,
    scorable,
    ungradableReason,
  };
  caseCache.set(testCase.id, prep);
  return prep;
}

export function gradeRepair(
  testCase: FoRepBenchCase,
  candidateFormula: string,
): GradeResult {
  const prep = prepareCase(testCase);

  if (!prep.scorable) {
    return {
      caseId: testCase.id,
      split: testCase.split,
      clusterId: testCase.clusterId,
      status: "ungradable_reference",
      ungradableReason: prep.ungradableReason,
      candidateFormula: normalizeFormula(candidateFormula),
      referenceFormula: normalizeFormula(testCase.correct_formula),
      syntaxValid: false,
      canExecute: false,
      executionMatch: false,
      counterfactualMatch: false,
      failureCategory: "ungradable_reference",
      candidateOutput: { raw: null, isError: true, errorCode: null, display: "Not graded" },
      referenceOutput: prep.refEval.output,
      expectedErrors: testCase.runtime_errors,
      perturbation: null,
    };
  }

  const candEval = evaluateFormulaOnMatrices(
    prep.workbook.baseMatrices,
    prep.workbook.targetSheetName,
    prep.workbook.evalCoord,
    candidateFormula,
  );

  const syntaxValid = candEval.syntaxValid;
  const canExecute = syntaxValid && !candEval.output.isError;
  const executionMatch = canExecute && valuesMatch(candEval.output, prep.refEval.output);

  const failureCategory = classifyFailure(
    syntaxValid,
    canExecute,
    executionMatch,
    executionMatch,
    candEval.output,
  );

  return {
    caseId: testCase.id,
    split: testCase.split,
    clusterId: testCase.clusterId,
    status: "scorable",
    ungradableReason: null,
    candidateFormula: normalizeFormula(candidateFormula),
    referenceFormula: normalizeFormula(testCase.correct_formula),
    syntaxValid,
    canExecute,
    executionMatch,
    counterfactualMatch: executionMatch,
    failureCategory,
    candidateOutput: candEval.output,
    referenceOutput: prep.refEval.output,
    expectedErrors: testCase.runtime_errors,
    perturbation: null,
  };
}
