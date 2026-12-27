# forepbench-eval

**What can a matching spreadsheet value hide?** I tested four models on 178 Excel tasks and reran their repairs after changing the inputs. Nine of 712 repairs matched the reference on the original sheet but diverged on a new input. Those nine disagreements came from three tasks.

- **Ambiguous reference.** On `seed-004`, all four models kept the `M2` lookup from the [user’s original formula](https://github.com/microsoft/prose-benchmarks/blob/48b16515821e8b9d9964f1264678e998592161ef/FoRepBench/dataset/seed_data.json#L1167-L1181). The reference searches for `C2` in a range that includes `C2` itself. Changing the inputs exposed the difference. The test alone cannot tell us which behavior the user intended.
- **Benchmark error.** On `synthetic-043`, a price of zero hid a mistake in the reference formula. Change the price to 3 with 10 units in stock and the correct total is 30. The reference returns 10.

The reruns exposed two faulty references. A separate audit found 14 more. [Read the report with the formulas](https://github.com/microsoft/prose-benchmarks/issues/27) · [Inspect the audit](./docs/AUDIT.md) · [Run the grader](#inspect-ai-quickstart)

**Check the result.** Compare the [saved GPT-4.1 repair](./results/gpt-4.1_seed.jsonl#L4) with the [original prompt and reference](https://github.com/microsoft/prose-benchmarks/blob/48b16515821e8b9d9964f1264678e998592161ef/FoRepBench/dataset/seed_data.json#L1167-L1181). After the [TypeScript setup](#typescript-cli-quickstart), run `node scripts/render-results.mjs --check` to verify the audit table and chart against the saved runs without calling a model.

**[Do input changes predict failures on other workbooks?](./study/README.md)** In a separate SpreadsheetBench pilot, fixed and adaptive tests made the same predictions on all 32 scorable ChatGPT attempts. Each caught one of three failures and raised three false alarms. There were too few failures to favor either method. [Protocol](./study/PROTOCOL.md) · [Trial records](./study/predictions.json) · [Held-out results](./study/outcomes.json)

## Isolating a disagreement offline

[Investigator source](./src/investigate.ts) · [All probes and saved outputs](./docs/investigation.json) · [Human review of the three cases](./docs/AUDIT.md#2-case-level-counterfactual-overturns-9-runs-across-3-cases)

After the TypeScript setup below, run the following from the repository root. The command uses local workbooks and model outputs. It makes no network requests.

```bash
node dist/src/investigate.js > /tmp/forepbench-investigation.json
diff -u docs/investigation.json /tmp/forepbench-investigation.json
# Or investigate one saved run
node dist/src/investigate.js results/gpt-4.1_seed.jsonl
```

Of 712 saved repairs, 418 matched the original output. The existing grader could test changed inputs for 396 of those matches. The remaining 22 had no valid numeric probe. Nine repairs diverged across three tasks.

| Task | Runs | Single input changed | Reference | Repair |
| --- | ---: | --- | --- | --- |
| seed-004 | 4 | M2 from 1533 to 1536 | Yes | No |
| synthetic-043 | 4 | B2 from 0 to 3 | 10 | 30 |
| synthetic-110 | 1 | C3 from 0 to 3 | 266.67 | 165.67 |

For each disagreement, the investigator asks whether changing just one input is sufficient. It tests up to 64 referenced numeric cells in order, starting with zeros. It resets the sheet for each change and tries offsets of +3, +11 and −1. It stops at the first cell with different, error-free outputs at two distinct new values. The JSON retains every attempted change, both formulas and the input file hashes.

All nine had a single-cell explanation. The code leaves correctness unresolved. For instance, changing M2 demonstrates that the formulas disagree about the lookup key, but the intended behavior needs human review. These are development cases from the original audit. Performance on unseen tasks remains unmeasured.

## Implementation and scope

The 591-case Inspect AI task retains `seed-004` for comparability. The [manifest](./forepbench_eval/verified_manifest.json) records that the formulas run under HyperFormula. That check cannot settle the intended lookup cell.

Execution-based grader, counterfactual perturbation harness, and [Inspect AI](https://inspect.aisi.org.uk/) evaluation for the **HyperFormula-verified subset** of [FoRepBench](https://arxiv.org/abs/2508.11715) (KDD 2025 Workshop). Built from scratch on open-source [HyperFormula 3.5](https://hyperformula.handsontable.com/) and the pinned [FoRepBench dataset](https://github.com/microsoft/prose-benchmarks/tree/48b16515821e8b9d9964f1264678e998592161ef/FoRepBench/dataset); contains no proprietary Microsoft `Calc.ts` code.

> **Scope note:** The Inspect AI task (`forepbench_eval`, `v0.3.1`) evaluates **591 of 677 cases after HyperFormula 3.5 checks and reference exclusions** (28/59 real MrExcel forum seeds + 563/618 synthetic cases; 70 cases fail full faulty+reference verification under HyperFormula 3.5 — 48 with ungradable references using unsupported functions such as `LET`, `LAMBDA`, `AGGREGATE`, or `XMATCH` plus 22 where the faulty formula does not reproduce its annotated error — excluded via [`forepbench_eval/verified_manifest.json`](./forepbench_eval/verified_manifest.json), and 16 synthetic cases with verified ground-truth defects — 2 surfaced via live overturns plus 14 via a systematic model-blind scan — excluded via `drop_known_broken()` citing [microsoft/prose-benchmarks#27](https://github.com/microsoft/prose-benchmarks/issues/27#issuecomment-8098649772)). Scores are **not** directly comparable to the paper's proprietary Excel `Calc.ts` numbers. Because the combined split is ~95% synthetic, headline metrics report `seed` and `synthetic` accuracy separately alongside template-clustered `stderr`, plus raw `static_exact` (paper-style exact match) and `can_execute`.

## Inspect AI Quickstart

Clone this repository and install with Python `>= 3.11` (`uv`) and Node.js `>= 22.13` (used with `--permission` narrowed strictly to `forepbench_eval/_grader` and `node_modules`):

```bash
uv sync --locked --extra providers
npm ci --omit=dev --ignore-scripts   # installs HyperFormula 3.5 runtime only (0 dev deps)
uv run inspect eval forepbench_eval/tasks.py --model openai/gpt-4.1-mini
uv run inspect eval forepbench_eval/tasks.py -T split=seed --model openai/gpt-4.1-mini
```

## TypeScript CLI Quickstart

```bash
npm ci --ignore-scripts
npm run fetch-data    # downloads pinned 59 MrExcel seeds + 618 synthetic cases (SHA-256 verified)
npm test              # unit tests + 100% ref self-match (629 scorable refs; 591 filtered cases)
npm run validate      # dataset SHA-256 & HyperFormula coverage audit

# Replay committed audits and paired McNemar comparisons offline
node dist/src/cli.js audit --file results/gpt-4.1_synthetic.jsonl
node dist/src/cli.js compare --a results/gpt-4.1_synthetic.jsonl --b results/gpt-4.1-mini_synthetic.jsonl
```

Run a live model + blind judge pass:

```bash
OPENAI_API_KEY=... node dist/src/cli.js run --provider openai --model gpt-4.1 --split seed --verified-only --out results/custom_seed.jsonl
OPENAI_API_KEY=... node dist/src/cli.js judge --provider openai --model gpt-4.1-mini --in results/custom_seed.jsonl
```

## Inspect AI Baseline Results (591 Filtered Cases)

Full 591-case Inspect AI runs (`28` real MrExcel seeds + `563` filtered synthetic; `0` sample errors). Because 20–35% of passing synthetic repairs rely on `fallback_equivalent` grading over unspecified `#DIV/0!`/`#N/A` sentinels, raw `static_exact` is reported alongside primary `repair` accuracy (note that `claude-sonnet-5-6` leads on `static_exact` while rewriting more synthetic `#DIV/0!` formulas away from the reference arithmetic):

| Model | `repair` | Real Seeds (28) | Synthetic (563) | Clustered SE | `static_exact` | `can_execute` |
|---|---:|---:|---:|---:|---:|---:|
| `openai/gpt-4.1-mini` | **78.2%** | 39.3% | **80.1%** | 2.1% | 57.0% | 98.0% |
| `google/gemini-3.5-flash` | **77.8%** | **53.6%** | 79.0% | 2.1% | 51.8% | 99.7% |
| `anthropic/claude-sonnet-5-6` | **70.1%** | **53.6%** | 70.9% | 2.5% | **57.4%** | 99.7% |

*Global cheat-baseline audit across all 591 filtered cases: gold reference `591/591` (100%), faulty formula `0/591` (0%), `"#DIV/0!"` error-masking `0/591` (0%), constant `=""` `1/591` (0.2%, `0/136` on `#N/A` lookups), constant `=0` `13/591` (2.2%, mostly text-column `SUMPRODUCT` cases where numeric perturbation leaves text cells at 0).*

## Results (TypeScript CLI Strict-Static & Blind-Judge Audit)

The chart and compact table below summarize the **TypeScript CLI audit** (`results/*.jsonl`, strict single-state + numeric perturbation + blind LLM judge across 28 real seeds and 150 error-stratified synthetic cases — separate from the 591-case Inspect AI `repair` evaluation with fallback-equivalence & lookup-escape grading; see [docs/AUDIT.md](./docs/AUDIT.md)). Both the figure and table are auto-generated from `results/*.jsonl` (`node scripts/render-results.mjs`) and checked in CI:

<!-- RESULTS:START -->
![FoRepBench results chart](./assets/results.svg)

| Model | Split | Static | Counterfactual | Overturned | Judge κ |
|---|---|---:|---:|---:|---:|
| Gemini 3.5 Flash | seed (28) | 57.1% | **53.6%** | 1 | 0.41 |
| Claude Sonnet 5.6 | seed (28) | 53.6% | **50.0%** | 1 | 0.14 |
| GPT-4.1 | seed (28) | 46.4% | **42.9%** | 1 | 0.34 |
| GPT-4.1 mini | seed (28) | 46.4% | **42.9%** | 1 | 0.27 |
| GPT-4.1 | synth (150) | 67.3% | **66.0%** | 2 | 0.40 |
| Claude Sonnet 5.6 | synth (150) | 61.3% | **60.7%** | 1 | 0.34 |
| Gemini 3.5 Flash | synth (150) | 58.0% | **57.3%** | 1 | 0.47 |
| GPT-4.1 mini | synth (150) | 54.0% | **53.3%** | 1 | 0.42 |
<!-- RESULTS:END -->

Key takeaways:
- **Nine disagreements across three tasks.** Five came from two faulty synthetic references (`synthetic-043` and `synthetic-110`). The other four came from the ambiguous `seed-004` lookup. The table measures agreement with the reference under changed inputs. The nine reversals should not be counted as nine model errors.
- **Blind judging over-credits runnable wrong formulas:** Execution-free judging (`openai/gpt-4.1-mini`) produced **28–39 false positives per 150 synthetic cases** (`κ = 0.34–0.47`; `0.14–0.41` on seeds), even though 98–100% of synthetic repairs executed cleanly.
- **Dataset & harness fixes:** Assigned canonical positional IDs to fix 4 colliding IDs in `seed_data.json`, normalized Excel bare `TRUE`/`FALSE` literals and sheet-cell prefixes (`71.7% → 93.7%` verified synthetic pairs), and separated `ungradable_reference` cases from model errors.

Full methodology caveats (same-family judge bias, perturbation coverage, unadjusted McNemar tests) and HyperFormula coverage audit: [docs/AUDIT.md](./docs/AUDIT.md).

## Layout

- [`forepbench_eval/`](./forepbench_eval/) — Inspect AI `@task` (`tasks.py`), SHA-256-verified dataset loader (`dataset.py`), isolated read-only Node/HyperFormula bridge (`grader_bridge.py`), dual-metric counterfactual scorer (`scorer.py`), and static verified-ID & scoring-tier manifest (`verified_manifest.json`).
- [`src/counterfactual.ts`](./src/counterfactual.ts) — Hardened counterfactual grader: per-cell independent numeric perturbations (with negative denominators and blank-denominator escape), first/middle/last-row exact-match lookup perturbations, and precomputed `fallback_equivalent` tier with narrow sentinel validation.
- [`src/grader.ts`](./src/grader.ts) — Single-cell scalar HyperFormula grader with workbook caching, float tolerance `1e-6`, `ungradable_reference` separation, and `error_masking_literal` checks.
- [`src/perturbation.ts`](./src/perturbation.ts) — Cell/range reference extractor over reference and candidate formulas + `K = 3` deterministic affine workbook perturbations.
- [`src/stats.ts`](./src/stats.ts) — Cohen's κ with seeded bootstrap CIs, Wilson intervals, cluster-level bootstrap CIs, and exact two-sided McNemar tests.
- [`src/runner.ts`](./src/runner.ts) — Zero-SDK native-`fetch` async runner for OpenAI, Anthropic, and Gemini + strict JSON blind judge.
- [`src/dataset.ts`](./src/dataset.ts) — SHA-256 dataset versioning, unique positional IDs, template clustering, and error-stratified sampling.

## Citation

```bibtex
@misc{singha2025benchmarkdatasetgenerationevaluation,
  title={Benchmark Dataset Generation and Evaluation for Excel Formula Repair with LLMs},
  author={Ananya Singha and Harshita Sahijwani and Walt Williams and Emmanuel Aboah Boateng and Nick Hausman and Miguel Di Luca and Keegan Choudhury and Chaya Binet and Vu Le and Tianwei Chen and Oryan Rokeah Chen and Sulaiman Vesal and Sadid Hasan},
  year={2025},
  eprint={2508.11715},
  archivePrefix={arXiv},
  primaryClass={cs.SE},
  url={https://arxiv.org/abs/2508.11715}
}
```

Harness source code in this repository is MIT-licensed. [HyperFormula](https://hyperformula.handsontable.com/) (`3.5.0`) is dual-licensed (GPLv3 / commercial), is **never vendored** in this repository, and is installed separately by users as an external runtime dependency via `npm ci --omit=dev --ignore-scripts` and invoked over a JSON stdin/stdout process boundary. Upstream FoRepBench dataset files are fetched at runtime from [`microsoft/prose-benchmarks`](https://github.com/microsoft/prose-benchmarks/tree/48b16515821e8b9d9964f1264678e998592161ef/FoRepBench/dataset) under its upstream repository license.
