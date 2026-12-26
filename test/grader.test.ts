import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadPredictionsStrict } from "../src/cli.js";
import { gradeRepairHardened } from "../src/counterfactual.js";
import { loadSplit, validateSplit } from "../src/dataset.js";
import { gradeRepair, parseA1, prepareCase } from "../src/grader.js";
import { extractReferencedCells, gradeRepairWithPerturbations } from "../src/perturbation.js";
import {
  clusterBootstrapCI,
  cohensKappa,
  kappaBootstrapCI,
  mcnemarExactPValue,
  wilsonCI,
} from "../src/stats.js";
import type { FoRepBenchCase } from "../src/types.js";

const SAMPLE_CASE: FoRepBenchCase = {
  id: "unit-value-1",
  split: "synthetic",
  clusterId: "unit-c1",
  sourceSeedId: null,
  data: {
    sheets: {
      Sheet1: {
        cells: {
          A1: { t: "s", v: "Product" },
          B1: { t: "s", v: "Price" },
          C1: { t: "s", v: "Qty" },
          A2: { t: "s", v: "Apple" },
          B2: { t: "n", v: "1.2" },
          C2: { t: "n", v: "10" },
        },
      },
    },
  },
  faulty_formula: '=B2*C2 + "abc"',
  correct_formula: "=B2*C2",
  runtime_errors: ["#VALUE!"],
  faulty_formula_cell_location: "D2",
};

describe("A1 coordinate parser", () => {
  it("parses single- and multi-letter columns with optional anchors", () => {
    assert.deepEqual(parseA1("A1"), { col: 0, row: 0 });
    assert.deepEqual(parseA1("$B$10"), { col: 1, row: 9 });
    assert.deepEqual(parseA1("AA2"), { col: 26, row: 1 });
    assert.equal(parseA1("bad"), null);
  });
});

describe("3-stage FoRepBench execution grader & Excel semantics", () => {
  it("passes exact numeric match and counterfactual perturbation", () => {
    const g = gradeRepairWithPerturbations(SAMPLE_CASE, "=B2*C2");
    assert.equal(g.status, "scorable");
    assert.equal(g.syntaxValid, true);
    assert.equal(g.canExecute, true);
    assert.equal(g.executionMatch, true);
    assert.equal(g.counterfactualMatch, true);
    assert.equal(g.failureCategory, "exact_match");
    assert.equal(g.perturbation?.perturbationsValidOnRef, 3);
    assert.equal(g.perturbation?.perturbationsMatched, 3);
  });

  it("overturns hardcoded constant cheat (=12) via counterfactual perturbation", () => {
    const g = gradeRepairWithPerturbations(SAMPLE_CASE, "=12");
    assert.equal(g.executionMatch, true);
    assert.equal(g.counterfactualMatch, false);
    assert.equal(g.perturbation?.overturnedSingleStateMatch, true);
    assert.equal(g.failureCategory, "counterfactual_divergence");
  });

  it("ignores function names like ATAN2( and LOG10( when extracting cell references", () => {
    const refs = extractReferencedCells("=ATAN2(B2, C2) + LOG10(D3)", "Sheet1", ["Sheet1"]);
    const coords = refs.map((r) => `${r.col},${r.row}`).sort();
    assert.deepEqual(coords, ["1,1", "2,1", "3,2"]);
  });

  it("overturns =0 cheat on Figure 8 via counterfactual numeric input check when valid", () => {
    const numCase: FoRepBenchCase = {
      ...SAMPLE_CASE,
      id: "unit-const-zero",
      data: {
        sheets: {
          Sheet1: {
            cells: {
              B3: { t: "n", v: 0 },
              C3: { t: "n", v: 10 },
            },
          },
        },
      },
      faulty_formula: '=B3*C3+"x"',
      correct_formula: "=B3*C3",
      faulty_formula_cell_location: "D3",
    };
    const cheat = gradeRepairWithPerturbations(numCase, "=0");
    assert.equal(cheat.executionMatch, true);
    assert.equal(cheat.counterfactualMatch, false);
    assert.equal(cheat.failureCategory, "counterfactual_divergence");
  });

  it("flags Figure 8 error-masking string literal (#VALUE! as text)", () => {
    const fig8: FoRepBenchCase = {
      ...SAMPLE_CASE,
      id: "unit-fig8",
      data: {
        sheets: {
          Sheet1: {
            cells: {
              B3: { t: "n", v: 4 },
              C3: { t: "s", v: "not-a-number" },
            },
          },
        },
      },
      faulty_formula: "=B3*C3",
      correct_formula: "=IF(ISNUMBER(C3),B3*C3,0)",
      faulty_formula_cell_location: "D3",
    };
    const g = gradeRepair(fig8, '=IF(ISNUMBER(C3),B3*C3,"#VALUE!")');
    assert.equal(g.syntaxValid, true);
    assert.equal(g.canExecute, true);
    assert.equal(g.executionMatch, false);
    assert.equal(g.failureCategory, "error_masking_literal");
  });

  it("handles case-insensitive Excel string equality and quoted sheet prefixes", () => {
    const quotedCase: FoRepBenchCase = {
      ...SAMPLE_CASE,
      id: "unit-quoted",
      data: {
        sheets: {
          "Sales Q1": {
            cells: {
              A1: { t: "s", v: "Apple" },
              B1: { t: "n", v: 1.5 },
            },
          },
        },
      },
      faulty_formula: '=VLOOKUP("Apples",A1:B1,2,FALSE)',
      correct_formula: '=IF(B1>1,"Apple","Other")',
      runtime_errors: ["#N/A"],
      faulty_formula_cell_location: "'Sales Q1'!D1",
    };
    const g = gradeRepair(quotedCase, `'Sales Q1'!D1=IF(B1>1,"apple","other")`);
    assert.equal(g.status, "scorable");
    assert.equal(g.executionMatch, true);
  });

  it("marks ungradable references explicitly instead of penalizing models", () => {
    const badRef: FoRepBenchCase = {
      ...SAMPLE_CASE,
      id: "unit-ungradable",
      correct_formula: "=NONEXISTENT_EXCEL_FN(B2:C2)",
    };
    const g = gradeRepair(badRef, "=B2*C2");
    assert.equal(g.status, "ungradable_reference");
    assert.equal(g.failureCategory, "ungradable_reference");
  });
});

describe("statistical audit primitives & strict input validation", () => {
  it("returns null kappa when pe == 1 (undefined) instead of fake 1.0", () => {
    const undef = cohensKappa([true, true, true], [true, true, true]);
    assert.equal(undef.kappa, null);
    assert.equal(undef.observedAgreement, 1);

    const mod = cohensKappa(
      [true, true, true, true, true, false, false, false, false, false],
      [true, true, true, true, false, true, false, false, false, false],
    );
    assert.ok(mod.kappa !== null && Math.abs(mod.kappa - 0.6) < 1e-9);
    const boot = kappaBootstrapCI(
      [true, true, true, true, true, false, false, false, false, false],
      [true, true, true, true, false, true, false, false, false, false],
      500,
    );
    assert.ok(boot.estimate !== null && boot.low !== null && boot.high !== null);
  });

  it("computes Wilson CI, cluster bootstrap CI, and exact McNemar p-value", () => {
    const ci = wilsonCI(24, 59);
    assert.ok(ci.low > 0.28 && ci.high < 0.55);

    const cci = clusterBootstrapCI(
      [
        { clusterId: "c1", pass: true },
        { clusterId: "c1", pass: true },
        { clusterId: "c2", pass: false },
        { clusterId: "c3", pass: true },
      ],
      500,
    );
    assert.equal(cci.clusters, 3);
    assert.ok(cci.low <= cci.estimate && cci.estimate <= cci.high);

    assert.ok(mcnemarExactPValue(12, 1) < 0.005);
  });

  it("fails fast on unknown or duplicate case IDs in prediction files", () => {
    const map = new Map([[SAMPLE_CASE.id, SAMPLE_CASE]]);
    const tmpUnknown = path.join(os.tmpdir(), `fb-unknown-${Date.now()}.jsonl`);
    const tmpDup = path.join(os.tmpdir(), `fb-dup-${Date.now()}.jsonl`);
    fs.writeFileSync(tmpUnknown, JSON.stringify({ id: "nonexistent", formula: "=1" }) + "\n");
    fs.writeFileSync(
      tmpDup,
      [
        JSON.stringify({ id: SAMPLE_CASE.id, formula: "=B2*C2" }),
        JSON.stringify({ id: SAMPLE_CASE.id, formula: "=B2*C2" }),
      ].join("\n") + "\n",
    );
    try {
      assert.throws(() => loadPredictionsStrict(tmpUnknown, map), /Unknown case ID/);
      assert.throws(() => loadPredictionsStrict(tmpDup, map), /Duplicate prediction/);
    } finally {
      fs.unlinkSync(tmpUnknown);
      fs.unlinkSync(tmpDup);
    }
  });
});

describe("public FoRepBench dataset invariants (100% reference self-match)", () => {
  it("guarantees unique IDs and 100% reference self-match on all scorable cases", () => {
    const dataDir = path.resolve(process.cwd(), "data");
    if (!fs.existsSync(path.join(dataDir, "seed_data.json"))) return;

    const seeds = loadSplit(dataDir, "seed");
    const syn = loadSplit(dataDir, "synthetic");
    assert.equal(seeds.length, 59);
    assert.equal(syn.length, 618);
    assert.equal(new Set(seeds.map((s) => s.id)).size, 59);
    assert.equal(new Set(syn.map((s) => s.id)).size, 618);

    // Core scoring contract: submitting the ground-truth reference formula MUST score 100%
    // on every scorable case (both single-state and counterfactual perturbation).
    for (const tc of [...seeds, ...syn]) {
      const prep = prepareCase(tc);
      if (!prep.scorable) continue;
      const g = gradeRepairWithPerturbations(tc, tc.correct_formula);
      assert.equal(g.status, "scorable");
      assert.equal(g.executionMatch, true, `reference failed self-match on ${tc.id}`);
      assert.equal(g.counterfactualMatch, true, `reference failed perturbation self-match on ${tc.id}`);
    }

    const report = validateSplit(dataDir, syn);
    assert.ok(report.fullyVerifiedPairs >= 570);
  });

  it("enforces hardened counterfactual invariants (100% ref pass, 0% faulty pass) on all 591 clean cases", () => {
    const dataDir = path.resolve(process.cwd(), "data");
    const manifestPath = path.resolve(process.cwd(), "forepbench_eval", "verified_manifest.json");
    if (!fs.existsSync(path.join(dataDir, "seed_data.json")) || !fs.existsSync(manifestPath)) return;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
      splits: Record<
        "seed" | "synthetic",
        { verified_ids: string[]; scoring_tiers: Record<string, { tier: "strict" | "fallback_equivalent"; escape_kind: "none" | "numeric" | "lookup" }> }
      >;
    };
    const knownBroken = new Set([
      "synthetic-015", "synthetic-019", "synthetic-043", "synthetic-089",
      "synthetic-110", "synthetic-240", "synthetic-244", "synthetic-364",
      "synthetic-436", "synthetic-446", "synthetic-476", "synthetic-477",
      "synthetic-504", "synthetic-560", "synthetic-565", "synthetic-572",
    ]);

    let checked = 0;
    for (const split of ["seed", "synthetic"] as const) {
      const vset = new Set(manifest.splits[split].verified_ids);
      const tiers = manifest.splits[split].scoring_tiers;
      for (const tc of loadSplit(dataDir, split)) {
        if (!vset.has(tc.id) || knownBroken.has(tc.id)) continue;
        checked++;
        const t = tiers[tc.id]!;
        const ov = { tier: t.tier, escapeKind: t.escape_kind };
        const refRes = gradeRepairHardened(tc, tc.correct_formula, ov);
        assert.equal(refRes.counterfactualMatch, true, `hardened ref self-match failed on ${tc.id}`);
        const faultyRes = gradeRepairHardened(tc, tc.faulty_formula, ov);
        assert.equal(faultyRes.counterfactualMatch, false, `faulty formula unexpectedly passed on ${tc.id}`);
      }
    }
    assert.equal(checked, 591);
  });
});
