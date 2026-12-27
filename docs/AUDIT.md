# Audit Notes & Methodology Caveats

Detailed methodological disclosures, full leaderboard metrics (with 95% cluster bootstrap CIs and judge FP/FN counts), dataset coverage metrics, and case-level failure analyses for the 712 committed runs in [`results/`](../results/) (recorded 2026-12-25 using each provider's live `/v1/models` IDs: `gpt-4.1`, `gpt-4.1-mini`, `claude-sonnet-5-6`, `gemini-3.5-flash`).

## 0. Full Leaderboard Metrics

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

## 1. Methodological Disclosures

- **Single blind judge (`openai/gpt-4.1-mini`):** Evaluates the workbook, faulty formula, error, user goal, and candidate formula without seeing ground-truth execution output. Because `gpt-4.1-mini` is an OpenAI model grading OpenAI, Anthropic, and Google outputs, same-family judge bias is possible, and results characterize this specific judge rather than all LLM judges.
- **Perturbation coverage:** Counterfactual mutation applies only to cases with valid numeric cell perturbations (`13/28` real seeds, `466/579` synthetic pairs). Cases with zero valid numeric perturbations are tracked explicitly as `untested` in `audit` output rather than conflated with perturbation-validated passes.
- **Single-cell scalar scope:** [`src/grader.ts`](../src/grader.ts) evaluates scalar target cells only; multi-cell dynamic array spills are outside scope.
- **Exploratory paired McNemar tests** *(unadjusted for multiple comparisons across 6 pairs and ignoring template clustering)*:
  - On `synthetic` (`n=150`, 110 template clusters): `gpt-4.1` leads `gpt-4.1-mini` (+12.7 pp, discordant `22` vs `3`, unadjusted `p = 0.0002`), `gemini-3.5-flash` (+8.7 pp, `19` vs `6`, unadjusted `p = 0.0146`), and `claude-sonnet-5-6` (+5.3 pp, `11` vs `3`, `p = 0.0574`).
  - On `seed` (`n=28`): pairwise differences have `p = 0.25–1.00`, too noisy to support a definitive ranking.

## 2. Case-Level Counterfactual Overturns (9 Runs Across 3 Cases)

Mutating referenced input cells extracted from **both** reference and candidate formulas overturned 9 single-state matches:

1. **`seed-004` (real MrExcel forum case, all 4 models, unresolved intent).** The [prompt and faulty formula](https://github.com/microsoft/prose-benchmarks/blob/48b16515821e8b9d9964f1264678e998592161ef/FoRepBench/dataset/seed_data.json#L1167-L1181) use `M2` as the lookup value. Each candidate retained `M2`. The reference uses `C2` and searches a range containing `C2` itself. Both returned `"Yes"` on the original sheet. On the changed inputs, each candidate returned `"No"` while the reference stayed `"Yes"`. These four runs count as reference disagreements in the tables above. The 591-case Inspect AI task also retains this case. See the [saved GPT-4.1 response](../results/gpt-4.1_seed.jsonl#L4). A judgment about model correctness would require resolving the intended lookup value.
2. **`synthetic-043` (all 4 models — noisy synthetic reference, reported in [microsoft/prose-benchmarks#27](https://github.com/microsoft/prose-benchmarks/issues/27)):** The user asked to multiply price and stock (`B2*C2`), and all 4 models wrote `=B2*C2`. The synthetic reference retained `=IF(B2=0,0,B2*C2/B2)` (computing `Stock`), hidden on the static sheet where `B2 = 0`.
3. **`synthetic-110` (`gpt-4.1` — noisy synthetic reference, reported in [microsoft/prose-benchmarks#27](https://github.com/microsoft/prose-benchmarks/issues/27)):** The synthetic reference mixed Laptop row `B2:C2` with Tablet denominator `C3` (`=IF(C3<>0,(B2-C2)/C3,"")`), whereas `gpt-4.1` normalized to row 3 (`=IF(C3=0,"",(B3-C3)/C3)`), hidden on the static sheet where `C3 = 0`.

## 3. HyperFormula Engine Coverage vs. Proprietary `Calc.ts`

`npm run validate` isolates `ungradable_reference` cases rather than penalizing models for HyperFormula dialect gaps:

| Split | SHA-256 (12) | Total | Faulty Expected Err | Scorable Refs | Ungradable Refs | Full Verified Pairs | Perturb-Sensitive Pairs |
|---|---|---:|---:|---:|---:|---:|---:|
| `seed` | `95adec20d879` | 59 | 35 (59.3%) | 44 (74.6%) | 15 | 28 (47.5%) | 13 |
| `synthetic` | `7dc32841e8b2` | 618 | 609 (98.5%) | 585 (94.7%) | 33 | 579 (93.7%) | 466 |

### Additional Engineering Catches
- **Model-blind synthetic reference audit (16/579 excluded in Inspect AI task):** Beyond `synthetic-043` and `synthetic-110`, a systematic blind scan across all 579 HyperFormula-verified synthetic rows found 14 additional provably defective ground truths: 4 prompt-fallback contradictions (`019`, `436`, `504`, `560`), 8 lookup key swaps contradicting the user utterance (`015`, `089`, `240`, `244`, `364`, `446`, `565`, `572`), 1 algebraic cancellation twin (`476`), and 1 dropped arithmetic term (`477`). All 16 are documented in [microsoft/prose-benchmarks#27](https://github.com/microsoft/prose-benchmarks/issues/27#issuecomment-8098649772) and excluded via `drop_known_broken()` in `forepbench_eval/dataset.py` (`591` filtered cases: `28` seed + `563` synthetic).
- **Hardened counterfactual & fallback-equivalence grading (Inspect AI v0.3.0):** Auditing the 605-sample live logs revealed that ~40% of synthetic `#DIV/0!` / `#N/A` references return an unspecified error fallback (`""`, `0`, or `"Not Found"`) while the prompt omits fallback style—causing >140 valid repairs per model to fail strict static comparison—and that numeric-only perturbations allowed constant `=""` cheats on missing-key `#N/A` lookups. `src/counterfactual.ts` resolves both via per-cell independent numeric perturbations (including negative denominators and blank-denominator escape), first/middle/last-row exact-match lookup perturbations with distinct column values (blocking `=""` on 100% of exact lookups), and a precomputed model-blind `fallback_equivalent` tier gated by narrow clean fallback-sentinel validation.
- **`seed_data.json` ID collisions:** Contains 4 duplicate `id_in_seed_data_file` values (55 unique across 59 rows). The harness assigns canonical positional IDs (`seed-000`..`seed-058`) and fails fast on unknown, duplicate, or mismatched prediction IDs.
- **Excel dialect normalization:** Rewriting bare `TRUE`/`FALSE` literals to `TRUE()`/`FALSE()` and stripping optional sheet-cell assignment prefixes (`'Sales Q1'!D2=`, `Sheet1!D2=`) lifted verified synthetic pairs from 71.7% to **93.7%**.
- **Reference self-match invariant:** CI verifies 100.0% reference self-match across all 629 scorable cases (TS) and 100.0% reference pass / 0.0% faulty pass across all 591 filtered cases (Inspect hardened grader).
