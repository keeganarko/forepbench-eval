# forepbench-eval

Execution-based TypeScript grader, counterfactual perturbation harness, and judge-agreement audit suite for [FoRepBench](https://arxiv.org/abs/2508.11715) (KDD 2025 Workshop). Built from scratch on open-source [HyperFormula](https://hyperformula.handsontable.com/) and the public [FoRepBench dataset](https://github.com/microsoft/prose-benchmarks/tree/main/FoRepBench/dataset); contains no proprietary Microsoft `Calc.ts` code.

## Quickstart

```bash
npm install
npm run fetch-data    # downloads 59 real MrExcel seeds + 618 synthetic cases into data/
npm test              # unit tests + 100% reference self-match invariant (629 scorable cases)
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

## Results

4 models across all **28 HyperFormula-verified real MrExcel seeds** (`sha256: 95adec20d879`) and **150 error-stratified verified synthetic cases** (`sha256: 7dc32841e8b2`) — 712 traced runs committed in [`results/`](./results/) for deterministic offline replay:

| Model | Split | Syntax | Can Exec | Single-State | Counterfactual | 95% Cluster CI | Overturned | Judge κ (95% CI) | Judge FP/FN |
|---|---|---:|---:|---:|---:|---|---:|---|---:|
| `gemini-3.5-flash` | `seed` (n=28) | 100.0% | 89.3% | **57.1%** (16/28) | **53.6%** (15/28) | 35.7–71.4% | 1 | 0.407 (0.103–0.714) | 7 / 1 |
| `claude-sonnet-5-6` | `seed` (n=28) | 96.4% | 78.6% | 53.6% (15/28) | 50.0% (14/28) | 32.1–67.9% | 1 | 0.143 (-0.138–0.448) | 10 / 2 |
| `gpt-4.1` | `seed` (n=28) | 100.0% | 75.0% | 46.4% (13/28) | 42.9% (12/28) | 25.0–60.7% | 1 | 0.340 (0.125–0.632) | 10 / 0 |
| `gpt-4.1-mini` | `seed` (n=28) | 96.4% | 75.0% | 46.4% (13/28) | 42.9% (12/28) | 25.0–60.7% | 1 | 0.267 (0.000–0.571) | 10 / 1 |
| `gpt-4.1` | `synthetic` (n=150) | 100.0% | 98.0% | **67.3%** (101/150) | **66.0%** (99/150) | 56.8–75.0% | 2 | 0.396 (0.235–0.551) | 28 / 9 |
| `claude-sonnet-5-6` | `synthetic` (n=150) | 100.0% | 100.0% | 61.3% (92/150) | 60.7% (91/150) | 51.5–70.1% | 1 | 0.338 (0.186–0.483) | 37 / 6 |
| `gemini-3.5-flash` | `synthetic` (n=150) | 100.0% | 100.0% | 58.0% (87/150) | 57.3% (86/150) | 48.9–66.0% | 1 | 0.474 (0.324–0.611) | 29 / 8 |
| `gpt-4.1-mini` | `synthetic` (n=150) | 100.0% | 98.7% | 54.0% (81/150) | 53.3% (80/150) | 44.1–63.0% | 1 | 0.419 (0.293–0.550) | 39 / 3 |

Key takeaways:
- **Counterfactual perturbation caught real wrong-cell bugs and flawed synthetic references:** Mutating referenced input cells (`K = 3`) overturned **9** single-state matches across 3 cases — all 4 models searched `M2` instead of `C2` on real forum case `seed-004`, while `synthetic-043` and `synthetic-110` exposed bugs in the synthetic ground-truth formulas hidden by zero cells.
- **Blind judging over-credits runnable wrong formulas:** Execution-free judging (`openai/gpt-4.1-mini`) produced **28–39 false positives per 150 synthetic cases** (`κ = 0.34–0.47`; `0.14–0.41` on seeds), even though 98–100% of synthetic repairs executed cleanly.
- **Dataset & harness fixes:** Assigned canonical positional IDs to fix 4 colliding IDs in `seed_data.json`, normalized Excel bare `TRUE`/`FALSE` literals and sheet-cell prefixes (`71.7% → 93.7%` verified synthetic pairs), and separated `ungradable_reference` cases from model errors.

Full methodology caveats (same-family judge bias, perturbation coverage, unadjusted McNemar tests) and HyperFormula coverage audit: [docs/AUDIT.md](./docs/AUDIT.md).

## Layout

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

Harness code is MIT-licensed; HyperFormula runtime dependency is GPLv3.
