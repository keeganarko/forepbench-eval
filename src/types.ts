export interface RawCell {
  t?: string | null;
  v?: string | number | boolean | null;
  f?: string | null;
}

export interface RawSheet {
  cells?: Record<string, RawCell> | null;
}

export interface WorkbookData {
  sheetNames?: string[] | null;
  sheets?: Record<string, RawSheet> | null;
}

export interface FoRepBenchCase {
  /** Guaranteed unique canonical ID: e.g. "seed-000" .. "seed-058", "synthetic-000" .. "synthetic-617". */
  id: string;
  split: "seed" | "synthetic";
  /** Cluster ID used for cluster-level bootstrap confidence intervals. */
  clusterId: string;
  /** Original non-unique id_in_seed_data_file metadata if present. */
  sourceSeedId: string | null;
  data: WorkbookData;
  faulty_formula: string;
  correct_formula: string;
  runtime_errors: string[];
  faulty_formula_cell_location?: string | null;
  utterance?: string | null;
  explanation?: string | null;
}

export type GradeStatus = "scorable" | "ungradable_reference";

export type FailureCategory =
  | "exact_match"
  | "counterfactual_divergence"
  | "syntax_error"
  | "runtime_error"
  | "error_masking_literal"
  | "silent_intent_mismatch"
  | "ungradable_reference";

export interface EvalCellResult {
  raw: unknown;
  isError: boolean;
  errorCode: string | null;
  display: string;
}

export interface PerturbationSample {
  variantIndex: number;
  mutatedCells: number;
  referenceChanged: boolean;
  referenceDisplay: string;
  candidateDisplay: string;
  matched: boolean;
}

export interface PerturbationReport {
  perturbationsAttempted: number;
  perturbationsValidOnRef: number;
  perturbationsMatched: number;
  referenceSensitiveVariants: number;
  /** True only when at least one valid counterfactual workbook was executed. */
  perturbationTested: boolean;
  counterfactualPass: boolean;
  overturnedSingleStateMatch: boolean;
  samples: PerturbationSample[];
}

export interface GradeResult {
  caseId: string;
  split: "seed" | "synthetic";
  clusterId: string;
  status: GradeStatus;
  ungradableReason?: string | null;
  candidateFormula: string;
  referenceFormula: string;
  syntaxValid: boolean;
  canExecute: boolean;
  executionMatch: boolean;
  counterfactualMatch: boolean;
  failureCategory: FailureCategory;
  candidateOutput: EvalCellResult;
  referenceOutput: EvalCellResult;
  expectedErrors: string[];
  perturbation?: PerturbationReport | null;
}

export interface PredictionRecord {
  id: string;
  split: "seed" | "synthetic";
  model: string;
  formula: string;
  rawResponse?: string;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  llmJudgePass?: boolean;
  llmJudgeReason?: string;
  judgeModel?: string;
}

export interface WilsonCI {
  rate: number;
  low: number;
  high: number;
  successes: number;
  total: number;
}

export interface BootstrapCI {
  estimate: number;
  low: number;
  high: number;
  clusters: number;
  resamples: number;
}

export interface KappaResult {
  /** Null when expected chance agreement pe == 1 (kappa undefined). */
  kappa: number | null;
  observedAgreement: number;
  expectedAgreement: number;
  n: number;
  matrix: {
    bothTrue: number;
    aTrueBFalse: number;
    aFalseBTrue: number;
    bothFalse: number;
  };
}

export interface DatasetValidationReport {
  split: "seed" | "synthetic";
  datasetSha256: string;
  totalCases: number;
  oversizedCases: number;
  faultyRaisesAnyError: number;
  faultyMatchesExpectedError: number;
  scorableReferences: number;
  ungradableReferences: number;
  fullyVerifiedPairs: number;
  perturbationEligiblePairs: number;
  unsupportedFunctions: Record<string, number>;
}
