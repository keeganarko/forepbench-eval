"""Inspect AI task definition for FoRepBench (arXiv:2508.11715)."""

from __future__ import annotations

from inspect_ai import Task, task
from inspect_ai.solver import generate, system_message

from forepbench_eval.dataset import SplitName, load_forepbench_dataset, load_verified_manifest
from forepbench_eval.grader_bridge import verify_grader_runtime
from forepbench_eval.prompts import REPAIR_SYSTEM_PROMPT
from forepbench_eval.scorer import forepbench_scorer

TASK_VERSION = "0.2.0"


@task
def forepbench(
    split: SplitName = "all",
) -> Task:
    """FoRepBench — HyperFormula-verified subset with counterfactual execution grading.

    Evaluates LLMs on repairing faulty Excel formulas across the open-source
    HyperFormula-verifiable subset of FoRepBench (Singha et al., KDD 2025 Workshop,
    arXiv:2508.11715): 28/59 real MrExcel forum seeds and 577/618 synthetic cases
    (605 clean verified cases total; 70 cases requiring unsupported Excel functions such
    as LET, LAMBDA, AGGREGATE, or XMATCH are excluded via a static manifest, and 2
    synthetic cases with flawed ground-truth formulas are excluded via
    drop_known_broken referencing microsoft/prose-benchmarks#27).

    Scores are NOT directly comparable to the paper's proprietary Excel Calc.ts
    numbers. Because the combined split is ~95% synthetic, headline metrics report
    per-split accuracy (seed vs. synthetic) alongside template-clustered stderr.

    Args:
        split: Dataset split to evaluate ("all", "seed", or "synthetic").
    """
    verify_grader_runtime()
    manifest = load_verified_manifest()
    dataset = load_forepbench_dataset(split=split)

    return Task(
        dataset=dataset,
        solver=[
            system_message(REPAIR_SYSTEM_PROMPT),
            generate(),
        ],
        scorer=forepbench_scorer(),
        version=TASK_VERSION,
        metadata={
            "paper_arxiv": "https://arxiv.org/abs/2508.11715",
            "upstream_dataset_repo": manifest["upstream_repo"],
            "upstream_dataset_commit": manifest["upstream_commit"],
            "hyperformula_version": manifest["hyperformula_version"],
            "split": split,
            "seed_sha256": manifest["splits"]["seed"]["sha256"],
            "synthetic_sha256": manifest["splits"]["synthetic"]["sha256"],
        },
    )
