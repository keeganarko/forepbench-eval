# Audit Notes & Methodology Caveats

Detailed methodological disclosures, dataset coverage metrics, and case-level failure analyses for the 712 committed runs in [`results/`](../results/) (recorded 2026-12-25 using each provider's live `/v1/models` IDs: `gpt-4.1`, `gpt-4.1-mini`, `claude-sonnet-5-6`, `gemini-3.5-flash`).

## 1. Methodological Disclosures

- **Single blind judge (`openai/gpt-4.1-mini`):** Evaluates the workbook, faulty formula, error, user goal, and candidate formula without seeing ground-truth execution output. Because `gpt-4.1-mini` is an OpenAI model grading OpenAI, Anthropic, and Google outputs, same-family judge bias is possible, and results characterize this specific judge rather than all LLM judges.
- **Perturbation coverage:** Counterfactual mutation applies only to cases with valid numeric cell perturbations (`13/28` real seeds, `465/579` synthetic pairs). Cases with zero valid numeric perturbations are tracked explicitly as `untested` in `audit` output rather than conflated with perturbation-validated passes.
- **Single-cell scalar scope:** [`src/grader.ts`](../src/grader.ts) evaluates scalar target cells only; multi-cell dynamic array spills are outside scope.
- **Exploratory paired McNemar tests** *(unadjusted for multiple comparisons across 6 pairs and ignoring template clustering)*:
  - On `synthetic` (`n=150`, 110 template clusters): `gpt-4.1` leads `gpt-4.1-mini` (+12.7 pp, discordant `22` vs `3`, unadjusted `p = 0.0002`), `gemini-3.5-flash` (+8.7 pp, `19` vs `6`, unadjusted `p = 0.0146`), and `claude-sonnet-5-6` (+5.3 pp, `11` vs `3`, `p = 0.0574`).
  - On `seed` (`n=28`): pairwise differences have `p = 0.25–1.00`, too noisy to support a definitive ranking.

## 2. Case-Level Counterfactual Overturns (9 Runs Across 3 Cases)

Mutating referenced input cells extracted from **both** reference and candidate formulas overturned 9 single-state matches:

1. **`seed-004` (real MrExcel forum case, all 4 models):** Candidates searched `M2` instead of `C2` (`SEARCH(M2, C:C)`). On the static sheet both returned `"Yes"`, passing single-state execution; perturbing `M2` flipped the candidate to `"No"` while the reference remained `"Yes"`.
2. **`synthetic-043` (all 4 models — noisy synthetic reference):** The user asked to multiply price and stock (`B2*C2`), and all 4 models wrote `=B2*C2`. The synthetic reference retained `=IF(B2=0,0,B2*C2/B2)` (computing `Stock`), hidden on the static sheet where `B2 = 0`.
3. **`synthetic-110` (`gpt-4.1` — noisy synthetic reference):** The synthetic reference mixed Laptop row `B2:C2` with Tablet denominator `C3` (`=IF(C3<>0,(B2-C2)/C3,"")`), whereas `gpt-4.1` normalized to row 3 (`=IF(C3=0,"",(B3-C3)/C3)`), hidden on the static sheet where `C3 = 0`.

## 3. HyperFormula Engine Coverage vs. Proprietary `Calc.ts`

`npm run validate` isolates `ungradable_reference` cases rather than penalizing models for HyperFormula dialect gaps:

| Split | SHA-256 (12) | Total | Faulty Expected Err | Scorable Refs | Ungradable Refs | Full Verified Pairs | Perturb-Sensitive Pairs |
|---|---|---:|---:|---:|---:|---:|---:|
| `seed` | `95adec20d879` | 59 | 35 (59.3%) | 44 (74.6%) | 15 | 28 (47.5%) | 13 |
| `synthetic` | `7dc32841e8b2` | 618 | 609 (98.5%) | 585 (94.7%) | 33 | 579 (93.7%) | 465 |

### Additional Engineering Catches
- **`seed_data.json` ID collisions:** Contains 4 duplicate `id_in_seed_data_file` values (55 unique across 59 rows). The harness assigns canonical positional IDs (`seed-000`..`seed-058`) and fails fast on unknown, duplicate, or mismatched prediction IDs.
- **Excel dialect normalization:** Rewriting bare `TRUE`/`FALSE` literals to `TRUE()`/`FALSE()` and stripping optional sheet-cell assignment prefixes (`'Sales Q1'!D2=`, `Sheet1!D2=`) lifted verified synthetic pairs from 71.7% to **93.7%**.
- **Reference self-match invariant:** CI verifies 100.0% reference self-match across all 629 scorable cases (both single-state and counterfactual perturbation).
