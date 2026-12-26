/**
 * Isolated one-shot JSON stdin -> stdout HyperFormula counterfactual grader worker.
 *
 * Security model:
 * - Parses Excel formula strings strictly as data via HyperFormula's Chevrotain
 *   spreadsheet parser (zero JS eval/Function, zero shell/child_process, zero fs/net).
 * - Invoked by Python with fixed argv, shell=False, minimal environment (no API keys),
 *   --max-old-space-size=512, and Node --permission read-only access narrowed strictly
 *   to forepbench_eval/_grader and node_modules.
 */
import {
  gradeRepairHardened,
  type EscapeKind,
  type ScoringTier,
} from "./counterfactual.js";
import type { FoRepBenchCase } from "./types.js";

const MAX_STDIN_BYTES = 512 * 1024;
const MAX_FORMULA_LENGTH = 4096;

interface WorkerRequest {
  testCase?: FoRepBenchCase;
  candidateFormula?: unknown;
  scoringTier?: ScoringTier;
  escapeKind?: EscapeKind;
}

async function readStdinBounded(limitBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limitBytes) {
      throw new Error(`Worker stdin exceeded ${limitBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function main(): Promise<void> {
  const raw = await readStdinBounded(MAX_STDIN_BYTES);
  const req = JSON.parse(raw) as WorkerRequest;
  if (!req.testCase || typeof req.testCase !== "object") {
    throw new Error('Worker request missing "testCase" object.');
  }
  if (typeof req.candidateFormula !== "string") {
    throw new Error('Worker request missing string "candidateFormula".');
  }
  if (req.candidateFormula.length > MAX_FORMULA_LENGTH) {
    throw new Error(`Candidate formula exceeds ${MAX_FORMULA_LENGTH} characters.`);
  }
  const tierOverride =
    req.scoringTier && req.escapeKind
      ? { tier: req.scoringTier, escapeKind: req.escapeKind }
      : undefined;
  const result = gradeRepairHardened(req.testCase, req.candidateFormula, tierOverride);
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
  process.exitCode = 1;
});
