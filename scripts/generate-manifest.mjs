#!/usr/bin/env node
/**
 * Deterministically generates forepbench_eval/verified_manifest.json from the
 * authoritative TypeScript dataset verifier and model-blind tier classifier.
 *
 * Pass --check in CI to assert zero drift.
 */
import fs from "node:fs";
import path from "node:path";
import { classifyScoringTier } from "../dist/src/counterfactual.js";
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
  const scoringTiers = {};
  let perturbSensitiveCount = 0;
  let fallbackEquivalentCount = 0;
  let fallbackLookupCount = 0;
  let fallbackNumericCount = 0;

  for (const tc of cases) {
    if (isVerifiedPair(tc)) {
      verifiedIds.push(tc.id);
      const selfGrade = gradeRepairWithPerturbations(tc, tc.correct_formula);
      if ((selfGrade.perturbation?.referenceSensitiveVariants ?? 0) > 0) {
        perturbSensitiveCount++;
      }
      const cls = classifyScoringTier(tc);
      scoringTiers[tc.id] = {
        tier: cls.tier,
        escape_kind: cls.escapeKind,
      };
      if (cls.tier === "fallback_equivalent") {
        fallbackEquivalentCount++;
        if (cls.escapeKind === "lookup") fallbackLookupCount++;
        if (cls.escapeKind === "numeric") fallbackNumericCount++;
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
    fallback_equivalent_count: fallbackEquivalentCount,
    fallback_lookup_count: fallbackLookupCount,
    fallback_numeric_count: fallbackNumericCount,
    verified_ids: verifiedIds,
    scoring_tiers: scoringTiers,
  };
}

const manifest = {
  schema_version: 2,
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
    `Wrote ${OUT_PATH}: seed=${manifest.splits.seed.verified_count}/${manifest.splits.seed.total_raw} ` +
      `(fallback_eq=${manifest.splits.seed.fallback_equivalent_count}), ` +
      `synthetic=${manifest.splits.synthetic.verified_count}/${manifest.splits.synthetic.total_raw} ` +
      `(fallback_eq=${manifest.splits.synthetic.fallback_equivalent_count}: ` +
      `numeric=${manifest.splits.synthetic.fallback_numeric_count}, lookup=${manifest.splits.synthetic.fallback_lookup_count})`,
  );
}
