#!/usr/bin/env node
/**
 * Deterministically generates forepbench_eval/verified_manifest.json from the
 * authoritative TypeScript dataset verifier and HyperFormula grader.
 *
 * Pass --check in CI to assert zero drift.
 */
import fs from "node:fs";
import path from "node:path";
import { getSplitSha256, isVerifiedPair, loadSplit } from "../dist/src/dataset.js";
import { gradeRepairWithPerturbations } from "../dist/src/perturbation.js";

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const OUT_PATH = path.join(ROOT, "forepbench_eval", "verified_manifest.json");
const CHECK_MODE = process.argv.includes("--check");

const UPSTREAM_REPO = "microsoft/prose-benchmarks";
const UPSTREAM_COMMIT = "48b16515821e8b9d9964f1264678e998592161ef";
const PKG_LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf-8"));
const HF_VERSION = PKG_LOCK.packages?.["node_modules/hyperformula"]?.version ?? "unknown";

function buildSplitEntry(split, filename) {
  const cases = loadSplit(DATA_DIR, split);
  const sha256 = getSplitSha256(DATA_DIR, split);
  const verifiedIds = [];
  let perturbSensitiveCount = 0;

  for (const tc of cases) {
    if (isVerifiedPair(tc)) {
      verifiedIds.push(tc.id);
      const selfGrade = gradeRepairWithPerturbations(tc, tc.correct_formula);
      if ((selfGrade.perturbation?.referenceSensitiveVariants ?? 0) > 0) {
        perturbSensitiveCount++;
      }
    }
  }

  return {
    filename,
    sha256,
    total_raw: cases.length,
    verified_count: verifiedIds.length,
    excluded_ungradable_count: cases.length - verifiedIds.length,
    perturb_sensitive_count: perturbSensitiveCount,
    verified_ids: verifiedIds,
  };
}

const manifest = {
  schema_version: 1,
  upstream_repo: UPSTREAM_REPO,
  upstream_commit: UPSTREAM_COMMIT,
  upstream_base_url: `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${UPSTREAM_COMMIT}/FoRepBench/dataset`,
  hyperformula_version: HF_VERSION,
  splits: {
    seed: buildSplitEntry("seed", "seed_data.json"),
    synthetic: buildSplitEntry("synthetic", "FoRepBenchmarks.json"),
  },
};

const rendered = JSON.stringify(manifest, null, 2) + "\n";

if (CHECK_MODE) {
  if (!fs.existsSync(OUT_PATH)) {
    throw new Error(`Missing manifest: ${OUT_PATH}. Run "npm run generate-manifest".`);
  }
  const actual = fs.readFileSync(OUT_PATH, "utf-8");
  if (actual !== rendered) {
    throw new Error(`Manifest out of sync: ${OUT_PATH}. Run "npm run generate-manifest".`);
  }
  console.log("forepbench_eval/verified_manifest.json is up to date.");
} else {
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, rendered, "utf-8");
  console.log(
    `Wrote ${OUT_PATH}: seed=${manifest.splits.seed.verified_count}/${manifest.splits.seed.total_raw}, ` +
      `synthetic=${manifest.splits.synthetic.verified_count}/${manifest.splits.synthetic.total_raw} (HyperFormula ${HF_VERSION})`,
  );
}
