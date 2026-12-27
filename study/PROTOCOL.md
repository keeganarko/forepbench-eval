# Can a better input test predict a spreadsheet failure?

## Question and scope

For a formula that matches the first workbook, does selecting the next input change from earlier results predict a mismatch on two other real workbooks better than three fixed changes?

This is an offline pilot on the [original SpreadsheetBench release](https://huggingface.co/datasets/KAKA22/SpreadsheetBench/blob/main/spreadsheetbench_912_v0.1.tar.gz) by Ma et al. ([paper](https://arxiv.org/abs/2406.14991), [dataset license](https://creativecommons.org/licenses/by-sa/4.0/)). The archive SHA-256 is `9cf7228b54f1edcdd4b372eb736774adf29cb4f804c9920229bac6c154833399`. Download outside this repository. Keep workbooks, instructions and cell contents local.

Use the 89 cell-level tasks with one simple A1 answer address (possibly sheet-qualified or repeated on both sides of a colon) and all three .xlsx input/answer pairs. Before this protocol, only file metadata, instructions for overlap checks, and aggregate target types/counts from the first pair were inspected. No hidden workbook was opened. There were 34 existing formulas and 86 formula references in the initial pairs. No normalized instruction exactly matched a FoRepBench prompt. Shared origins and exposure during model training cannot be excluded.

## Order of operations

1. Freeze this protocol. Use one blind ChatGPT formula attempt per task in a single conversation with task instructions and bounded views of the first input only. No feedback, resampling or paid calls. Freeze attempts before showing solutions. Score the original target formulas separately. They are pre-existing inputs, not new model generations.
2. Use the formula from answer 1 only as a local test oracle. Run both formulas against the first input using the pinned HyperFormula environment and the existing FoRepBench scalar comparison. Require both to match the saved target value and each other without errors. Report every exclusion. Reject unsupported workbooks, volatile formulas, invalid targets and absent cached answers. Do not treat an engine error as evidence against a formula.
3. For each eligible pair use the same referenced finite numeric literals, excluding the target. Give each method three changed-workbook trials, resetting to the original each time. Do not use the hidden pairs to choose inputs, tune thresholds, fix formulas or change eligibility.
4. Publish the code and predictions before evaluating pairs 2 and 3. The predictor receives only first-pair data. The scorer reads the frozen predictions, checks their provenance, then evaluates the unchanged candidate on each additional input and compares to that workbook's cached target. Do not use a hidden reference formula as an oracle.
5. Publish outcomes including all exclusions. Do not silently rerun an unsuccessful experiment or count the additional two workbooks as independent questions.

## Policies and scoring

- **Fixed.** Use the existing FoRepBench perturbations on all referenced numeric inputs. Apply 1.7x + 3, 0.6x + 11, and 2.3x + 5, rounded to four decimal places.
- **Adaptive.** Start by testing whether one input explains a difference, prioritizing asymmetric references and zeros. When outputs split, try to confirm the discrepancy with a second value. If both stay unchanged, test several inputs together. If both move together, vary inputs independently to test for a dependence on ratios or equal values. The policy is deterministic. Log each rationale, action and outcome.
- **Alert.** One or more error-free disagreements in three trials. An invalid probe spends a trial. A method with zero valid probes makes no prediction. Never count absence of disagreement as proof of equality.
- **Outcome.** Both hidden inputs must be executable, have valid saved answers and differ from the initial input and each other outside the target. A mismatch on either counts as one task-level failure. A match on both counts as a pass on those two workbooks only. This measures transfer of a fixed cell formula under HyperFormula, not semantic correctness or the official benchmark score.
- **Comparison.** For each source separately, report coverage, detected failures, false alarms, misses, correct non-alerts, first alert cost and paired wins/losses. Use only tasks with an outcome and predictions from both methods for the comparison. Balanced accuracy is the mean of sensitivity and specificity. Leave it undefined when either class is absent. Primary group is the ChatGPT attempts. The originals are descriptive. Require at least ten failures and ten passes in the primary group and a two-sided paired sign-flip p below 0.05 on the balanced accuracy difference before favoring a method. Always show raw counts. No independent human reviewer was assigned. No human benchmark will be inferred from the answer key.

This tests a constrained experiment selection policy. It does not measure independent research productivity, training improvements, or performance on arbitrary unpublished tasks.
