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

4 models across all **28 HyperFormula-verified real MrExcel seeds** (`sha256: 95adec20d879`) and **150 error-stratified verified synthetic cases** (`sha256: 7dc32841e8b2`) — 712 traced runs committed in [`results/`](./results/). Both the figure and compact summary below are auto-generated from `results/*.jsonl` (`node scripts/render-results.mjs`) and checked in CI:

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
