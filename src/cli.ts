#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getSplitSha256,
  isVerifiedPair,
  loadSplit,
  selectStratifiedSubset,
  validateSplit,
} from "./dataset.js";
import { gradeRepair, prepareCase } from "./grader.js";
import { gradeRepairWithPerturbations } from "./perturbation.js";
import { judgePredictions, runModelOnCases, type ProviderName } from "./runner.js";
import {
  clusterBootstrapCI,
  cohensKappa,
  kappaBootstrapCI,
  mcnemarExactPValue,
  wilsonCI,
} from "./stats.js";
import type { FailureCategory, FoRepBenchCase, GradeResult, PredictionRecord } from "./types.js";

function pct(n: number, d: number): string {
  return d === 0 ? "0.0%" : `${((100 * n) / d).toFixed(1)}%`;
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function loadCaseMap(dataDir: string): Map<string, FoRepBenchCase> {
  const all = [...loadSplit(dataDir, "seed"), ...loadSplit(dataDir, "synthetic")];
  const map = new Map<string, FoRepBenchCase>();
  for (const c of all) {
    if (map.has(c.id)) throw new Error(`Duplicate canonical case ID detected: ${c.id}`);
    map.set(c.id, c);
  }
  return map;
}

export function loadPredictionsStrict(
  predFile: string,
  caseMap: ReadonlyMap<string, FoRepBenchCase>,
): PredictionRecord[] {
  const lines = fs
    .readFileSync(predFile, "utf-8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error(`Prediction file is empty: ${predFile}`);
  }
  const seen = new Set<string>();
  const out: PredictionRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const rec = JSON.parse(lines[i]!) as PredictionRecord;
    if (!rec.id || typeof rec.id !== "string") {
      throw new Error(`Line ${i + 1} in ${predFile} is missing string "id".`);
    }
    if (!caseMap.has(rec.id)) {
      throw new Error(`Unknown case ID "${rec.id}" at line ${i + 1} in ${predFile}.`);
    }
    if (seen.has(rec.id)) {
      throw new Error(`Duplicate prediction for case ID "${rec.id}" at line ${i + 1} in ${predFile}.`);
    }
    if (typeof rec.formula !== "string") {
      throw new Error(`Line ${i + 1} (${rec.id}) is missing string "formula".`);
    }
    seen.add(rec.id);
    out.push(rec);
  }
  return out;
}

function cmdValidate(dataDir: string): void {
  const reports = (["seed", "synthetic"] as const).map((split) =>
    validateSplit(dataDir, loadSplit(dataDir, split)),
  );
  console.log(
    "| Split | SHA-256 (12) | Total | Faulty Expected Err | Scorable Refs | Ungradable Refs | Full Verified Pairs | Perturb-Sensitive Pairs |",
  );
  console.log("|---|---|---:|---:|---:|---:|---:|---:|");
  for (const r of reports) {
    console.log(
      `| ${r.split} | \`${r.datasetSha256.slice(0, 12)}\` | ${r.totalCases} | ` +
        `${r.faultyMatchesExpectedError} (${pct(r.faultyMatchesExpectedError, r.totalCases)}) | ` +
        `${r.scorableReferences} (${pct(r.scorableReferences, r.totalCases)}) | ` +
        `${r.ungradableReferences} | ` +
        `${r.fullyVerifiedPairs} (${pct(r.fullyVerifiedPairs, r.totalCases)}) | ` +
        `${r.perturbationEligiblePairs} |`,
    );
  }
  const topUnsupported = Object.entries(reports[0]?.unsupportedFunctions ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  if (topUnsupported.length > 0) {
    console.log(
      "\nFunctions inside #NAME? ungradable seed references (HyperFormula vs Excel Calc.ts):",
      topUnsupported.map(([k, v]) => `${k} (${v})`).join(", "),
    );
  }
}

function cmdAudit(dataDir: string, predFile: string, usePerturb: boolean): void {
  const caseMap = loadCaseMap(dataDir);
  const preds = loadPredictionsStrict(predFile, caseMap);

  const graded: GradeResult[] = [];
  const judgeLabels: boolean[] = [];
  const execLabels: boolean[] = [];
  const cfLabels: boolean[] = [];

  for (const rec of preds) {
    const tc = caseMap.get(rec.id)!;
    const g = usePerturb
      ? gradeRepairWithPerturbations(tc, rec.formula)
      : gradeRepair(tc, rec.formula);
    graded.push(g);
    if (g.status === "scorable" && typeof rec.llmJudgePass === "boolean") {
      judgeLabels.push(rec.llmJudgePass);
      execLabels.push(g.executionMatch);
      cfLabels.push(g.counterfactualMatch);
    }
  }

  const scorable = graded.filter((g) => g.status === "scorable");
  const ungradable = graded.length - scorable.length;
  const syntax = scorable.filter((g) => g.syntaxValid).length;
  const exec = scorable.filter((g) => g.canExecute).length;
  const match = scorable.filter((g) => g.executionMatch).length;
  const cfMatch = scorable.filter((g) => g.counterfactualMatch).length;
  const overturned = scorable.filter((g) => g.perturbation?.overturnedSingleStateMatch).length;
  const perturbTestedMatches = scorable.filter(
    (g) => g.executionMatch && g.perturbation?.perturbationTested,
  ).length;
  const perturbValidatedMatches = scorable.filter(
    (g) => g.executionMatch && g.perturbation?.perturbationTested && g.counterfactualMatch,
  ).length;

  const cats: Record<FailureCategory, number> = {
    exact_match: 0,
    counterfactual_divergence: 0,
    syntax_error: 0,
    runtime_error: 0,
    error_masking_literal: 0,
    silent_intent_mismatch: 0,
    ungradable_reference: 0,
  };
  for (const g of graded) cats[g.failureCategory]++;

  const wilson = wilsonCI(cfMatch, scorable.length);
  const clusterCI = clusterBootstrapCI(
    scorable.map((g) => ({ clusterId: g.clusterId, pass: g.counterfactualMatch })),
  );

  const modelName = preds[0]?.model ?? path.basename(predFile);
  console.log(`=== Audit Report: ${modelName} (${predFile}) ===`);
  console.log(`  Predictions: ${graded.length} | Scorable: ${scorable.length} | Ungradable Reference: ${ungradable}`);
  console.log(`  Syntax Validity:       ${pct(syntax, scorable.length)} (${syntax}/${scorable.length})`);
  console.log(`  Can Execute:           ${pct(exec, scorable.length)} (${exec}/${scorable.length})`);
  console.log(`  Single-State Match:    ${pct(match, scorable.length)} (${match}/${scorable.length})`);
  if (usePerturb) {
    console.log(
      `  Counterfactual Match:  ${pct(cfMatch, scorable.length)} (${cfMatch}/${scorable.length}) | ` +
        `Perturbation-Tested Matches: ${perturbValidatedMatches}/${perturbTestedMatches} (${match - perturbTestedMatches} untested) | ` +
        `Overturned Matches: ${overturned}`,
    );
  }
  console.log(
    `  95% Wilson CI:         ${(wilson.low * 100).toFixed(1)}%–${(wilson.high * 100).toFixed(1)}% | Cluster Bootstrap CI (${clusterCI.clusters} clusters): ${(clusterCI.low * 100).toFixed(1)}%–${(clusterCI.high * 100).toFixed(1)}%`,
  );
  console.log("  Failure Taxonomy:", cats);

  if (judgeLabels.length > 0) {
    const kExec = kappaBootstrapCI(judgeLabels, execLabels);
    const kCf = kappaBootstrapCI(judgeLabels, cfLabels);
    const rawK = cohensKappa(judgeLabels, cfLabels);
    const fp = rawK.matrix.aTrueBFalse;
    const fn = rawK.matrix.aFalseBTrue;
    console.log(
      `  LLM-Judge vs Single-State κ:     ${kExec.estimate === null ? "undefined" : kExec.estimate.toFixed(3)} ` +
        `[95% CI: ${kExec.low === null ? "n/a" : kExec.low.toFixed(3)}..${kExec.high === null ? "n/a" : kExec.high.toFixed(3)}]`,
    );
    if (usePerturb) {
      console.log(
        `  LLM-Judge vs Counterfactual κ:   ${kCf.estimate === null ? "undefined" : kCf.estimate.toFixed(3)} ` +
          `[95% CI: ${kCf.low === null ? "n/a" : kCf.low.toFixed(3)}..${kCf.high === null ? "n/a" : kCf.high.toFixed(3)}] ` +
          `(judge false-positives=${fp}, false-negatives=${fn}, n=${rawK.n})`,
      );
    }
  }
}

function cmdCompare(
  dataDir: string,
  fileA: string,
  fileB: string,
  usePerturb: boolean,
  allowPartial: boolean,
): void {
  const caseMap = loadCaseMap(dataDir);
  const predsA = loadPredictionsStrict(fileA, caseMap);
  const predsB = loadPredictionsStrict(fileB, caseMap);
  const mapA = new Map(predsA.map((p) => [p.id, p]));
  const mapB = new Map(predsB.map((p) => [p.id, p]));

  const onlyA = [...mapA.keys()].filter((id) => !mapB.has(id));
  const onlyB = [...mapB.keys()].filter((id) => !mapA.has(id));
  if (!allowPartial && (onlyA.length > 0 || onlyB.length > 0)) {
    throw new Error(
      `Prediction files have mismatched case IDs (only in A: ${onlyA.length}, only in B: ${onlyB.length}). Pass --allow-partial to intersect.`,
    );
  }
  const sharedIds = [...mapA.keys()].filter((id) => mapB.has(id)).sort();
  if (sharedIds.length === 0) {
    throw new Error("No overlapping case IDs between --a and --b prediction files.");
  }

  let bothPass = 0;
  let aOnly = 0;
  let bOnly = 0;
  let bothFail = 0;
  let scorableCount = 0;

  for (const id of sharedIds) {
    const tc = caseMap.get(id)!;
    const gA = usePerturb
      ? gradeRepairWithPerturbations(tc, mapA.get(id)!.formula)
      : gradeRepair(tc, mapA.get(id)!.formula);
    if (gA.status !== "scorable") continue;
    const gB = usePerturb
      ? gradeRepairWithPerturbations(tc, mapB.get(id)!.formula)
      : gradeRepair(tc, mapB.get(id)!.formula);
    scorableCount++;
    const pA = usePerturb ? gA.counterfactualMatch : gA.executionMatch;
    const pB = usePerturb ? gB.counterfactualMatch : gB.executionMatch;
    if (pA && pB) bothPass++;
    else if (pA && !pB) aOnly++;
    else if (!pA && pB) bOnly++;
    else bothFail++;
  }

  const pVal = mcnemarExactPValue(aOnly, bOnly);
  const nameA = predsA[0]?.model ?? path.basename(fileA);
  const nameB = predsB[0]?.model ?? path.basename(fileB);
  const rateA = (bothPass + aOnly) / Math.max(1, scorableCount);
  const rateB = (bothPass + bOnly) / Math.max(1, scorableCount);

  console.log(`=== Paired McNemar Comparison (${usePerturb ? "Counterfactual Match" : "Single-State Match"}) ===`);
  console.log(`  Model A (${nameA}): ${(rateA * 100).toFixed(1)}% (${bothPass + aOnly}/${scorableCount})`);
  console.log(`  Model B (${nameB}): ${(rateB * 100).toFixed(1)}% (${bothPass + bOnly}/${scorableCount})`);
  console.log(`  Delta (A - B): ${((rateA - rateB) * 100).toFixed(1)} pp | Discordant: A-only=${aOnly}, B-only=${bOnly} | Exact McNemar p=${pVal.toFixed(4)}`);
}

async function cmdRun(dataDir: string, args: string[]): Promise<void> {
  const provider = (getFlag(args, "--provider") ?? "openai") as ProviderName;
  const model = getFlag(args, "--model");
  const split = (getFlag(args, "--split") ?? "seed") as "seed" | "synthetic";
  const outPath = getFlag(args, "--out");
  const limitRaw = getFlag(args, "--limit");
  const verifiedOnly = args.includes("--verified-only");
  const concurrency = Number.parseInt(getFlag(args, "--concurrency") ?? "8", 10);

  if (!model || !outPath) {
    throw new Error("Usage: forepbench-eval run --provider openai|anthropic|gemini --model <id> --split seed|synthetic [--verified-only] [--limit N] --out <file.jsonl>");
  }

  let cases = loadSplit(dataDir, split);
  if (verifiedOnly) {
    cases = cases.filter((c) => isVerifiedPair(c));
  } else {
    cases = cases.filter((c) => prepareCase(c).scorable);
  }
  if (limitRaw) {
    cases = selectStratifiedSubset(cases, Number.parseInt(limitRaw, 10));
  }

  console.log(
    `Running ${provider}/${model} on ${cases.length} ${verifiedOnly ? "verified" : "scorable"} ${split} cases (sha256=${getSplitSha256(dataDir, split).slice(0, 12)})...`,
  );
  const preds = await runModelOnCases(provider, model, cases, concurrency);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, preds.map((p) => JSON.stringify(p)).join("\n") + "\n", "utf-8");
  console.log(`Wrote ${preds.length} predictions to ${outPath}`);
}

async function cmdJudge(dataDir: string, args: string[]): Promise<void> {
  const provider = (getFlag(args, "--provider") ?? "anthropic") as ProviderName;
  const model = getFlag(args, "--model");
  const inPath = getFlag(args, "--in");
  const outPath = getFlag(args, "--out") ?? inPath;
  const concurrency = Number.parseInt(getFlag(args, "--concurrency") ?? "8", 10);

  if (!model || !inPath || !outPath) {
    throw new Error("Usage: forepbench-eval judge --provider openai|anthropic|gemini --model <id> --in <preds.jsonl> [--out <judged.jsonl>]");
  }
  const caseMap = loadCaseMap(dataDir);
  const preds = loadPredictionsStrict(inPath, caseMap);
  console.log(`Judging ${preds.length} predictions with blind LLM-as-a-Judge ${provider}/${model}...`);
  const judged = await judgePredictions(provider, model, caseMap, preds, concurrency);
  fs.writeFileSync(outPath, judged.map((p) => JSON.stringify(p)).join("\n") + "\n", "utf-8");
  console.log(`Wrote ${judged.length} judged predictions to ${outPath}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "validate";
  const dataDir = path.resolve(process.cwd(), "data");
  const usePerturb = !args.includes("--no-perturb");

  if (cmd === "validate") {
    cmdValidate(dataDir);
  } else if (cmd === "run") {
    await cmdRun(dataDir, args.slice(1));
  } else if (cmd === "judge") {
    await cmdJudge(dataDir, args.slice(1));
  } else if (cmd === "audit") {
    const file = getFlag(args, "--file");
    if (!file) throw new Error("Usage: forepbench-eval audit --file <predictions.jsonl> [--no-perturb]");
    cmdAudit(dataDir, file, usePerturb);
  } else if (cmd === "compare") {
    const a = getFlag(args, "--a");
    const b = getFlag(args, "--b");
    if (!a || !b) throw new Error("Usage: forepbench-eval compare --a <runA.jsonl> --b <runB.jsonl> [--no-perturb] [--allow-partial]");
    cmdCompare(dataDir, a, b, usePerturb, args.includes("--allow-partial"));
  } else {
    console.log("Usage: forepbench-eval <validate | run | judge | audit | compare>");
    process.exit(2);
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]!) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(String(err));
    process.exit(1);
  });
}
