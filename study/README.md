# Can three input changes predict which spreadsheet formulas will fail?

Both methods missed the same two failures. Trying a different test after seeing the last result changed when the investigator raised an alert, but it never changed the final decision on this sample.

[Protocol](PROTOCOL.md) · [Prediction record](FREEZE.md) · [One-shot attempts](attempts.txt) · [Predictions and trials](predictions.json) · [Outcomes](outcomes.json) · [Investigator and scorer](run.mjs) · [Workbook reader](workbooks.py)

## What was held out

SpreadsheetBench has multiple workbooks for the same question. The investigator saw only the first pair. A fixed policy changed every referenced numeric input together. The adaptive policy started with one change and used the observed effect to select the next probe. Each method got three trials. An alert meant the candidate and reference produced different, error-free outputs on at least one change. A failure meant the candidate disagreed with a saved answer on at least one of two other distinct inputs. A false alarm here means both later checks passed. The formula may still fail elsewhere.

The primary group uses one ChatGPT answer per task, produced in one conversation from the instruction and partial views of the original input. The second group uses the original formulas. Both apply the same eligibility checks. These are public tasks, held out from the investigator during this pilot. They could have been in training data. No human baseline or training experiment was run.

## Results by source

| Source | Candidates | Predictions | Scored tasks | Failures | Detected | Missed | False alarms | Correct non-alerts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ChatGPT | 89 | 34 | 32 | 3 | 1 | 2 | 3 | 26 |
| Original formula | 34 | 3 | 3 | 3 | 1 | 2 | 0 | 0 |

These counts apply to each policy. All 32 paired ChatGPT decisions tied. Both methods detected 1/3 failures, left 26/29 passes unflagged and had 61.5% balanced accuracy. No discordant decisions gave an exact paired p of 1. Only three failures were available, below the predeclared minimum of ten. **Inconclusive.** There is no evidence here that adapting helps, and the result cannot establish equivalence. All three original formulas failed a later check, so specificity and balanced accuracy are undefined. The groups overlap by task and should never be pooled.

The fixed policy found all four ChatGPT alerts on its first trial. Adaptive first alerted twice on trial 1, once on trial 2 and once on trial 3. For the only detected ChatGPT failure, both alerted on trial 1. For the original formula alert, fixed alerted on trial 1 and adaptive on trial 2. Every policy still spent all three trials. Timing is descriptive.

| Task | ChatGPT outcome | What to inspect |
| --- | --- | --- |
| 47766 | Detected | Both policies split immediately. The candidate failed on pair 2 and passed on pair 3. |
| 53023 and 54274 | Missed | Both policies agreed with the local reference on every probe. The candidate passed on pair 2 and failed on pair 3. |
| 51661 | False alarm | Both policies alerted for both sources. The ChatGPT attempt passed both later inputs and the original formula failed both. |
| 8942 and 59340 | False alarms | Changes exposed disagreements that neither later workbook reproduced. |

In particular, task 53023 uses two text criteria. The policies change numeric literals only, so they cannot directly test different text matches. This is a reason to study text changes in a fresh evaluation. It does not establish why that case failed. Keep these 89 tasks as development data for any revision.

## Coverage and exclusions

| First reason for exclusion | ChatGPT | Original |
| --- | ---: | ---: |
| Reference did not execute reliably | 24 | 8 |
| No directly referenced numeric literals | 8 | 1 |
| Volatile function in input workbook | 4 | 1 |
| Initial output mismatch | 4 | 7 |
| Candidate did not execute reliably | 4 | 10 |
| Missing reference formula | 3 | 1 |
| Reference disagreed with cached value | 3 | 1 |
| Volatile candidate or reference | 3 | 1 |
| Beyond engine grid limits | 1 | 0 |
| Missing or unusable cached answer | 1 | 1 |
| Duplicate input at scoring | 2 | 0 |

The two excluded hidden comparisons were 48982 and 34469. All first-stage exclusions are recorded in predictions.json. Outcomes are recorded only after a task qualifies for probes. Workbook equality compares normalized grids outside the target, ignoring styles. A distinct grid may still have identical relevant inputs. Whole-column or indirect references, text criteria and formulas upstream of a referenced cell can escape the numerical probe set. HyperFormula can disagree with Excel. No discrepancy alone establishes a benchmark error.

## Reproduce locally

Start from the repository root. Download the unmodified [original archive](https://huggingface.co/datasets/KAKA22/SpreadsheetBench/resolve/main/spreadsheetbench_912_v0.1.tar.gz) outside the repo. See [attribution and SHA-256](PROTOCOL.md). Use Python 3.12 and Node 24. The dependency installation needs network access. Everything after setup is offline. openpyxl may warn about unsupported print formatting or data validation. No workbook is saved or modified.

```sh
npm ci --ignore-scripts
npm run build
python -m pip install openpyxl==3.1.5
export ARCHIVE=/path/to/spreadsheetbench_912_v0.1.tar.gz
node study/run.mjs predict "$ARCHIVE" > /tmp/spreadsheetbench-predictions.json
cmp /tmp/spreadsheetbench-predictions.json study/predictions.json
node study/run.mjs score "$ARCHIVE" f4a2a00b8dbd9c832272fd7d5d0f6349eb015df517b21f9d072d96af6ba239e1 > /tmp/spreadsheetbench-outcomes.json
cmp /tmp/spreadsheetbench-outcomes.json study/outcomes.json
```

The scorer also recomputes every prediction and refuses to open held-out workbooks on a preflight mismatch. The private Library lock was made before scoring. It is not an independently verifiable public timestamp. This is an exploratory test of experiment selection, with no claim of autonomous discovery or improvement to a model.
