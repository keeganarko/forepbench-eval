"""Comprehensive unit, parity, security, and e2e tests for forepbench_eval."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from inspect_ai import Task
from inspect_ai import eval as inspect_eval
from inspect_ai.dataset import MemoryDataset, Sample
from inspect_ai.model import ChatMessageUser, ModelName, ModelOutput, get_model
from inspect_ai.scorer import CORRECT, INCORRECT, Target
from inspect_ai.solver import TaskState

from forepbench_eval import forepbench
from forepbench_eval.dataset import load_forepbench_dataset, load_verified_manifest
from forepbench_eval.grader_bridge import (
    MAX_FORMULA_LENGTH,
    GraderInfrastructureError,
    GraderTimeoutError,
    _minimal_env,
    grade_formula_async,
    verify_grader_runtime,
)
from forepbench_eval.prompts import extract_formula_from_response
from forepbench_eval.scorer import forepbench_scorer

REPO_ROOT = Path(__file__).resolve().parent.parent


def _make_sample_case() -> dict[str, Any]:
    return {
        "id": "unit-000",
        "split": "seed",
        "clusterId": "unit-000",
        "sourceSeedId": "0",
        "data": {
            "sheets": {
                "Sheet1": {
                    "cells": {
                        "A1": {"v": "Price", "t": "s"},
                        "B1": {"v": "Qty", "t": "s"},
                        "C1": {"v": "Total", "t": "s"},
                        "A2": {"v": 4, "t": "n"},
                        "B2": {"v": 3, "t": "n"},
                        "C2": {"f": "=A2/0", "v": "#DIV/0!", "t": "e"},
                    }
                }
            }
        },
        "faulty_formula": "=A2/0",
        "correct_formula": "=A2*B2",
        "runtime_errors": ["#DIV/0!"],
        "faulty_formula_cell_location": "Sheet1!C2",
        "utterance": "Multiply price and quantity in row 2",
        "explanation": None,
    }


def _make_state(
    completion: str,
    case_payload: dict[str, Any] | None = None,
    *,
    sample_id: str = "unit-000",
) -> TaskState:
    state = TaskState(
        model=ModelName("mockllm/model"),
        sample_id=sample_id,
        epoch=1,
        input="Repair formula",
        messages=[ChatMessageUser(content="Repair formula")],
        metadata={
            "split": "seed",
            "cluster_id": sample_id,
            **({"case_payload": case_payload} if case_payload is not None else {}),
        },
    )
    state.output = ModelOutput.from_content("mockllm/model", completion)
    return state


def test_preflight_and_minimal_env_strip_secrets() -> None:
    verify_grader_runtime()
    with patch.dict(
        os.environ,
        {
            "OPENAI_API_KEY": "sk-secret",
            "ANTHROPIC_API_KEY": "ant-secret",
            "GEMINI_API_KEY": "gem-secret",
            "NODE_OPTIONS": "--require /tmp/evil.js",
        },
    ):
        env = _minimal_env("/usr/local/bin/node")
    assert "OPENAI_API_KEY" not in env
    assert "ANTHROPIC_API_KEY" not in env
    assert "GEMINI_API_KEY" not in env
    assert "NODE_OPTIONS" not in env


def test_extract_formula_handles_think_and_fences() -> None:
    raw = "<think>Maybe =A1+B1, wait no</think>\n```excel\n=IFERROR(A1/B1, 0)\n```"
    assert extract_formula_from_response(raw) == "=IFERROR(A1/B1, 0)"
    assert extract_formula_from_response("") == ""
    assert extract_formula_from_response("   \n  ") == ""
    assert extract_formula_from_response("=SUM(A1:A5)") == "=SUM(A1:A5)"


def test_dataset_counts_metadata_no_leakage_and_no_truncation() -> None:
    manifest = load_verified_manifest()
    assert len(manifest["upstream_commit"]) == 40

    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    ds_all = load_forepbench_dataset(split="all")

    assert len(ds_seed) == 28
    assert len(ds_syn) == 577
    assert len(ds_all) == 605

    ids = [str(s.id) for s in ds_all]
    assert len(ids) == len(set(ids))
    assert "synthetic-043" not in ids
    assert "synthetic-110" not in ids

    for sample in ds_all:
        assert sample.metadata is not None
        assert sample.metadata["split"] in ("seed", "synthetic")
        assert isinstance(sample.metadata["cluster_id"], str) and sample.metadata["cluster_id"]
        # Reference formula must not be directly leaked via an "explanation" or identical faulty
        assert sample.metadata["faulty_formula"] != sample.target
        assert "correct_formula" not in str(sample.input)

    # Verify seed-031 (304 cells) is NOT truncated at 80 cells
    seed_031 = next(s for s in ds_seed if s.id == "seed-031")
    assert "L41:" in str(seed_031.input) or "G41:" in str(seed_031.input)


def test_cluster_id_parity_with_typescript() -> None:
    """Assert 100% cluster_id parity between Python and compiled TypeScript across all 607 cases."""
    dist_dataset = REPO_ROOT / "dist" / "src" / "dataset.js"
    if not dist_dataset.is_file():
        pytest.skip("TypeScript dist/ not built")

    proc = subprocess.run(
        [
            "node",
            "-e",
            (
                'import("./dist/src/dataset.js").then(({loadSplit}) => {'
                'const out = {};'
                'for (const s of ["seed", "synthetic"]) {'
                '  for (const c of loadSplit("data", s)) out[c.id] = c.clusterId;'
                '}'
                'process.stdout.write(JSON.stringify(out));'
                "});"
            ),
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    ts_clusters: dict[str, str] = json.loads(proc.stdout)
    ds_all = load_forepbench_dataset(split="all")
    for sample in ds_all:
        assert sample.metadata is not None
        assert sample.metadata["cluster_id"] == ts_clusters[str(sample.id)], (
            f"cluster_id mismatch on {sample.id}"
        )


def test_tampered_cache_fails_closed(tmp_path: Path) -> None:
    (tmp_path / "seed_data.json").write_text("[]", encoding="utf-8")
    with pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        load_forepbench_dataset(split="seed", cache_dir=tmp_path)


async def test_scorer_adversarial_and_positive_controls() -> None:
    case = _make_sample_case()
    score_fn = forepbench_scorer()
    target = Target("=A2*B2")

    # 1. Positive control: exact repair passes counterfactual perturbation
    s_ok = await score_fn(_make_state("=A2*B2", case), target)
    assert s_ok is not None and s_ok.value == CORRECT
    assert s_ok.metadata is not None and s_ok.metadata["counterfactual_match"] is True

    # 2. Constant-return cheat (=12 matches 4*3 statically, overturned by perturbation!)
    s_cheat = await score_fn(_make_state("=12", case), target)
    assert s_cheat is not None and s_cheat.value == INCORRECT
    assert s_cheat.metadata is not None
    assert s_cheat.metadata["single_state_match"] is True
    assert s_cheat.metadata["overturned_single_state"] is True
    assert s_cheat.metadata["failure_category"] == "counterfactual_divergence"

    # 3. Error-masking literal
    s_mask = await score_fn(_make_state('="#DIV/0!"', case), target)
    assert s_mask is not None and s_mask.value == INCORRECT
    assert s_mask.metadata is not None
    assert s_mask.metadata["failure_category"] == "error_masking_literal"

    # 4. Unsupported Excel function (LET is not in HyperFormula 3.5) flagged explicitly
    s_365 = await score_fn(_make_state("=LET(x, A2, x*B2)", case), target)
    assert s_365 is not None and s_365.value == INCORRECT
    assert s_365.metadata is not None
    assert s_365.metadata["failure_category"] == "unsupported_function"
    assert s_365.metadata["unsupported_excel365_functions"] == ["LET"]

    # 5. Formula-DoS bounded safely by HyperFormula maxRows/maxColumns
    s_dos = await score_fn(_make_state("=SUM(A1:XFD1048576)", case), target)
    assert s_dos is not None and s_dos.value == INCORRECT

    # 6. Empty / overly long response
    s_empty = await score_fn(_make_state("", case), target)
    assert s_empty is not None and s_empty.value == INCORRECT
    s_long = await score_fn(_make_state("=" + "A" * (MAX_FORMULA_LENGTH + 10), case), target)
    assert s_long is not None and s_long.value == INCORRECT
    assert s_long.metadata is not None
    assert s_long.metadata["failure_category"] == "candidate_resource_limit"


async def test_scorer_iebp012_infra_failure_and_timeout_attribution() -> None:
    case = _make_sample_case()
    score_fn = forepbench_scorer()
    target = Target("=A2*B2")

    # Missing case_payload must raise (IEBP012)
    with pytest.raises(GraderInfrastructureError):
        await score_fn(_make_state("=A2*B2", None), target)

    # Candidate times out twice while reference control passes -> candidate_resource_limit
    control_ok = await grade_formula_async(case, "=A2*B2")
    with patch(
        "forepbench_eval.scorer.grade_formula_async",
        new=AsyncMock(side_effect=[GraderTimeoutError("t1"), GraderTimeoutError("t2"), control_ok]),
    ):
        s_to = await score_fn(_make_state("=A2*B2", case), target)
    assert s_to is not None and s_to.value == INCORRECT
    assert s_to.metadata is not None
    assert s_to.metadata["failure_category"] == "candidate_resource_limit"

    # Both candidate AND reference control time out -> raise infra error (IEBP012)
    with (
        patch(
            "forepbench_eval.scorer.grade_formula_async",
            new=AsyncMock(side_effect=GraderTimeoutError("infra_down")),
        ),
        pytest.raises(GraderTimeoutError),
    ):
        await score_fn(_make_state("=A2*B2", case), target)


def test_end_to_end_mockllm_and_epoch_safety(tmp_path: Path) -> None:
    """Verify full Inspect eval, grouped split metrics, clustered stderr, and epochs=2."""
    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    subset: list[Sample] = [ds_seed[0], ds_seed[1], ds_syn[0], ds_syn[1]]

    # Inspect runs epoch 1 across all 4 samples, then epoch 2 across all 4 samples.
    # seed-0 passes both (1.0), seed-1 passes epoch 1 only (0.5) -> seed mean = 0.75.
    # syn-0 passes both (1.0), syn-1 fails both (0.0) -> synthetic mean = 0.50.
    outputs = [
        # Epoch 1: s0 pass, s1 pass, y0 pass, y1 fail
        ModelOutput.from_content("mockllm/model", str(subset[0].target)),
        ModelOutput.from_content("mockllm/model", str(subset[1].target)),
        ModelOutput.from_content("mockllm/model", str(subset[2].target)),
        ModelOutput.from_content("mockllm/model", "=0"),
        # Epoch 2: s0 pass, s1 fail, y0 pass, y1 fail
        ModelOutput.from_content("mockllm/model", str(subset[0].target)),
        ModelOutput.from_content("mockllm/model", "=0"),
        ModelOutput.from_content("mockllm/model", str(subset[2].target)),
        ModelOutput.from_content("mockllm/model", "=0"),
    ]
    task = Task(
        dataset=MemoryDataset(subset),
        scorer=forepbench_scorer(),
    )
    [log] = inspect_eval(
        task,
        model=get_model("mockllm/model", custom_outputs=outputs),
        epochs=2,
        max_samples=1,
        max_connections=1,
        display="none",
        log_dir=str(tmp_path),
    )
    assert log.status == "success"
    assert log.results is not None
    metrics = {k: v.value for k, v in log.results.scores[0].metrics.items()}
    assert pytest.approx(metrics["seed"], abs=1e-6) == 0.75
    assert pytest.approx(metrics["synthetic"], abs=1e-6) == 0.50
    assert pytest.approx(metrics["accuracy"], abs=1e-6) == 0.625
    assert "stderr" in metrics and metrics["stderr"] > 0.0


def test_task_factory_constructs_valid_task() -> None:
    task = forepbench(split="seed")
    assert len(task.dataset) == 28
    assert task.version == "0.2.0"


async def test_python_typescript_grading_parity_on_real_cases() -> None:
    """Assert exact grading parity between Python bridge and TS grader on real cases."""
    dist_pert = REPO_ROOT / "dist" / "src" / "perturbation.js"
    if not dist_pert.is_file():
        pytest.skip("TypeScript dist/ not built")

    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    probe_samples = list(ds_seed[:5]) + list(ds_syn[:5])

    # Load real GPT-4.1 predictions for the probe IDs to test both passes and failures
    pred_map: dict[str, str] = {}
    for fname in ("gpt-4.1_seed.jsonl", "gpt-4.1_synthetic.jsonl"):
        p = REPO_ROOT / "results" / fname
        if p.is_file():
            for line in p.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    rec = json.loads(line)
                    pred_map[rec["id"]] = rec["formula"]

    pairs = []
    for sample in probe_samples:
        assert sample.metadata is not None
        case = sample.metadata["case_payload"]
        cand = pred_map.get(str(sample.id), str(sample.target))
        pairs.append((case, cand))

    # Grade via direct TypeScript
    ts_in = json.dumps([{"testCase": c, "candidateFormula": f} for c, f in pairs])
    ts_script = (
        'import("./dist/src/perturbation.js").then(async (m) => {'
        "const chunks = []; for await (const c of process.stdin) chunks.push(c);"
        'const items = JSON.parse(Buffer.concat(chunks).toString("utf-8"));'
        "const out = items.map(x => m.gradeRepairWithPerturbations("
        "x.testCase, x.candidateFormula));"
        "process.stdout.write(JSON.stringify(out));"
        "});"
    )
    proc = subprocess.run(
        ["node", "-e", ts_script],
        cwd=REPO_ROOT,
        input=ts_in,
        capture_output=True,
        text=True,
        check=True,
    )
    ts_results: list[dict[str, Any]] = json.loads(proc.stdout)

    for (case, cand), ts_res in zip(pairs, ts_results, strict=True):
        py_res = await grade_formula_async(case, cand)
        for key in (
            "status",
            "syntaxValid",
            "canExecute",
            "executionMatch",
            "counterfactualMatch",
            "failureCategory",
        ):
            assert py_res[key] == ts_res[key], f"Parity mismatch on {case['id']} field {key}"

