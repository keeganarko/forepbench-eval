# forepbench-eval

Independent open-source TypeScript execution grader, counterfactual perturbation harness, and statistical judge-agreement audit suite for **[FoRepBench](https://arxiv.org/abs/2508.11715)** (*Benchmark Dataset Generation and Evaluation for Excel Formula Repair with LLMs*, KDD 2025 Workshop).

> **Independent reimplementation notice:** Built from scratch on open-source [HyperFormula](https://hyperformula.handsontable.com/) and Microsoft's publicly released [FoRepBench dataset](https://github.com/microsoft/prose-benchmarks/tree/main/FoRepBench/dataset). Contains **no proprietary Microsoft code** (the original KDD 2025 Workshop paper evaluated formulas inside Microsoft's proprietary `Calc.ts` engine).

## Key Empirical Findings (4 Models, 712 Traced Runs — Dec 25, 2026)

All raw model completions and blind judge verdicts are committed in [`results/`](./results/) so every metric below is deterministically replayable offline. Provider model IDs (`gpt-4.1`, `gpt-4.1-mini`, `claude-sonnet-5-6`, `gemini-3.5-flash`) are the exact live IDs returned by each provider's `/v1/models` endpoint on 2026-12-25.

### 1. Real vs. Synthetic Leaderboard (Verified HyperFormula-Scorable Pairs)

Evaluated across **all 28 HyperFormula-verified real MrExcel seeds** (`sha256: 95adec20d879`, 13 perturbation-sensitive) and **150 error-stratified verified synthetic cases** (`sha256: 7dc32841e8b2`, 110 template clusters):

| Model | Split | Syntax | Can Execute | Single-State Match | Counterfactual Match | 95% Cluster Bootstrap CI | Overturned Matches | Blind Judge κ (95% CI) | Judge FP / FN |
|---|---|---:|---:|---:|---:|---|---:|---|---:|
| `gemini-3.5-flash` | `seed` (n=28) | 100.0% | 89.3% | **57.1%** (16/28) | **53.6%** (15/28) | 35.7%–71.4% | **1** | 0.407 (0.103–0.714) | 7 / 1 |
| `claude-sonnet-5-6` | `seed` (n=28) | 96.4% | 78.6% | 53.6% (15/28) | 50.0% (14/28) | 32.1%–67.9% | **1** | 0.143 (-0.138–0.448) | 10 / 2 |
| `gpt-4.1` | `seed` (n=28) | 100.0% | 75.0% | 46.4% (13/28) | 42.9% (12/28) | 25.0%–60.7% | **1** | 0.340 (0.125–0.632) | 10 / 0 |
| `gpt-4.1-mini` | `seed` (n=28) | 96.4% | 75.0% | 46.4% (13/28) | 42.9% (12/28) | 25.0%–60.7% | **1** | 0.267 (0.000–0.571) | 10 / 1 |
| `gpt-4.1` | `synthetic` (n=150) | 100.0% | 98.0% | **67.3%** (101/150) | **66.0%** (99/150) | 56.8%–75.0% | **2** | 0.396 (0.235–0.551) | 28 / 9 |
| `claude-sonnet-5-6` | `synthetic` (n=150) | 100.0% | 100.0% | 61.3% (92/150) | 60.7% (91/150) | 51.5%–70.1% | **1** | 0.338 (0.186–0.483) | 37 / 6 |
| `gemini-3.5-flash` | `synthetic` (n=150) | 100.0% | 100.0% | 58.0% (87/150) | 57.3% (86/150) | 48.9%–66.0% | **1** | 0.474 (0.324–0.611) | 29 / 8 |
| `gpt-4.1-mini` | `synthetic` (n=150) | 100.0% | 98.7% | 54.0% (81/150) | 53.3% (80/150) | 44.1%–63.0% | **1** | 0.419 (0.293–0.550) | 39 / 3 |

*Methodological disclosures:*
- **Single blind judge (`openai/gpt-4.1-mini`):** Evaluates the workbook, faulty formula, error, user goal, and candidate formula without seeing ground-truth execution output. Because `gpt-4.1-mini` is an OpenAI model grading OpenAI, Anthropic, and Google outputs, same-family judge bias is possible, and results characterize this specific judge rather than all LLM judges.
- **Perturbation coverage:** Counterfactual mutation applies only to cases with valid numeric cell perturbations (13/28 real seeds, 465/579 synthetic pairs). Cases with zero valid numeric perturbations are explicitly tracked as `untested` in `audit` output rather than conflated with perturbation-validated passes.
- **Exploratory paired McNemar tests (unadjusted for multiple comparisons across 6 pairs and ignoring template clustering):** On `synthetic` (`n=150`), `gpt-4.1` leads `gpt-4.1-mini` (+12.7 pp, discordant `22` vs `3`, unadjusted `p = 0.0002`), `gemini-3.5-flash` (+8.7 pp, `19` vs `6`, unadjusted `p = 0.0146`), and `claude-sonnet-5-6` (+5.3 pp, `11` vs `3`, `p = 0.0574`). On `seed` (`n=28`), pairwise differences have `p = 0.25–1.00`, too noisy to support a definitive ranking.

### 2. Three Grader & Benchmark Failure Modes Exposed

1. **Counterfactual perturbation exposes BOTH real wrong-cell bugs AND noisy synthetic references:** Across 712 total runs, mutating referenced input cells from both reference and candidate formulas overturned **9** single-state matches across **3 unique cases** (`seed-004` across all 4 models; `synthetic-043` across all 4 models; `synthetic-110` on `gpt-4.1`):
   - On real MrExcel case **`seed-004`**, candidates searched `M2` instead of `C2` (`SEARCH(M2, C:C)`). On the static sheet, both returned `"Yes"`, passing single-state execution; perturbing `M2` flipped the candidate to `"No"` while the reference remained `"Yes"`.
   - On **`synthetic-043`** and **`synthetic-110`**, inspecting the overturned traces revealed **flaws in the synthetic references themselves**, previously hidden by zero-valued cells: on `synthetic-043`, the user asked to multiply price and stock (`B2*C2`) and all 4 models wrote `=B2*C2`, whereas the synthetic reference kept `=IF(B2=0,0,B2*C2/B2)` (computing `Stock`); on `synthetic-110`, the synthetic reference mixed Laptop row `B2:C2` with Tablet denominator `C3` (`=IF(C3<>0,(B2-C2)/C3,"")`), while `gpt-4.1` normalized to row 3 (`=IF(C3=0,"",(B3-C3)/C3)`).
2. **Execution-free judge (`gpt-4.1-mini`) exhibits large false-positive rates on runnable formulas:** On `synthetic`, 98%–100% of candidate repairs compile and run without runtime errors, yet 31%–45% disagree with the reference output (`silent_intent_mismatch`). Blind judging yielded **28–39 false positives per 150 cases** (`κ = 0.34–0.47`), driven by a mix of plausible-looking wrong formulas and ambiguous/noisy synthetic references.
3. **Engine coverage gap vs. proprietary Excel `Calc.ts`:** `npm run validate` isolates `ungradable_reference` cases rather than penalizing models for HyperFormula limitations:

| Split | SHA-256 (12) | Total | Faulty Expected Err | Scorable Refs | Ungradable Refs | Full Verified Pairs | Perturb-Sensitive Pairs |
|---|---|---:|---:|---:|---:|---:|---:|
| `seed` | `95adec20d879` | 59 | 35 (59.3%) | 44 (74.6%) | 15 | 28 (47.5%) | 13 |
| `synthetic` | `7dc32841e8b2` | 618 | 609 (98.5%) | 585 (94.7%) | 33 | 579 (93.7%) | 465 |

*Additional engineering catches:*
- `seed_data.json` contains **4 duplicate `id_in_seed_data_file` values** (55 unique across 59 rows); this harness assigns canonical positional IDs (`seed-000`..`seed-058`) and fails fast on unknown, duplicate, or mismatched prediction IDs.
- Normalizing bare Excel `TRUE`/`FALSE` literals to `TRUE()`/`FALSE()` and stripping optional sheet-cell assignment prefixes (`'Sales Q1'!D2=`, `Sheet1!D2=`) lifted synthetic pair verification from 71.7% to **93.7%**.
- CI enforces a **100.0% reference self-match invariant** across all 629 scorable cases (both single-state and counterfactual perturbation).

## Quickstart & Offline Reproduction

```bash
npm install
npm run build         # compile TypeScript to dist/
npm run fetch-data    # downloads Microsoft's public 59 real + 618 synthetic JSONs into data/
npm run typecheck     # strict TypeScript check (noUncheckedIndexedAccess)
npm test              # unit tests + 100% reference self-match invariant across 629 scorable cases
npm run validate      # dataset SHA-256 & HyperFormula coverage audit

# Replay committed leaderboard audits & paired McNemar comparisons offline:
node dist/src/cli.js audit --file results/gpt-4.1_synthetic.jsonl
node dist/src/cli.js audit --file results/claude-sonnet-5-6_seed.jsonl
node dist/src/cli.js compare --a results/gpt-4.1_synthetic.jsonl --b results/gpt-4.1-mini_synthetic.jsonl
```

Run a live model evaluation + blind judge pass:

```bash
OPENAI_API_KEY=... node dist/src/cli.js run --provider openai --model gpt-4.1 --split seed --verified-only --out results/custom_seed.jsonl
OPENAI_API_KEY=... node dist/src/cli.js judge --provider openai --model gpt-4.1-mini --in results/custom_seed.jsonl
```

## Architecture & Scope Limits

- [`src/grader.ts`](./src/grader.ts) — Single-cell scalar evaluation with workbook caching, Excel case-insensitive string equality, float tolerance `1e-6`, quoted sheet prefixes, explicit `ungradable_reference` separation, and Paper Figure 8 `error_masking_literal` detection. *(Single-cell scalar only; multi-cell dynamic array spills are outside scope.)*
- [`src/perturbation.ts`](./src/perturbation.ts) — Formula cell/range reference extractor (over both reference and candidate formulas, guarding function names like `ATAN2`/`LOG10`) + `K = 3` deterministic affine counterfactual workbook mutations.
- [`src/stats.ts`](./src/stats.ts) — Pairwise Cohen's κ (returns `null` when `pe = 1`), seeded percentile bootstrap CIs for κ, 95% Wilson intervals, cluster-level bootstrap CIs, and exact two-sided McNemar tests.
- [`src/runner.ts`](./src/runner.ts) — Zero-SDK native-`fetch` async runner for OpenAI, Anthropic, and Google Gemini with retry/backoff, formula extraction, and strict JSON blind judging.
- [`src/dataset.ts`](./src/dataset.ts) — SHA-256 dataset versioning, unique positional IDs, template-header cluster IDs, and error-stratified sampling.

## Attribution & License

- Paper: *Benchmark Dataset Generation and Evaluation for Excel Formula Repair with LLMs* (KDD 2025 Workshop, [arXiv:2508.11715](https://arxiv.org/abs/2508.11715)).
- Public Dataset: [microsoft/prose-benchmarks — FoRepBench](https://github.com/microsoft/prose-benchmarks/tree/main/FoRepBench/dataset).
- Harness code is MIT-licensed; HyperFormula runtime dependency is GPLv3 for open-source use.
