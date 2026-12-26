"""Comprehensive unit, mutant, security, parity, and e2e tests for forepbench_eval."""

from __future__ import annotations

import asyncio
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
from inspect_ai.scorer import Target
from inspect_ai.solver import TaskState

from forepbench_eval import forepbench
from forepbench_eval.dataset import (
    KNOWN_BROKEN,
    load_forepbench_dataset,
    load_verified_manifest,
)
from forepbench_eval.grader_bridge import (
    MAX_FORMULA_LENGTH,
    GraderInfrastructureError,
    GraderTimeoutError,
    _build_worker_argv,
    _minimal_env,
    grade_formula_async,
    resolve_node_runtime,
    verify_grader_runtime,
)
from forepbench_eval.prompts import extract_formula_from_response
from forepbench_eval.scorer import forepbench_scorer

REPO_ROOT = Path(__file__).resolve().parent.parent


def _make_div0_case() -> dict[str, Any]:
    return {
        "id": "unit-div0",
        "split": "synthetic",
        "clusterId": "unit-div0",
        "sourceSeedId": None,
        "data": {
            "sheets": {
                "Sheet1": {
                    "cells": {
                        "A1": {"v": "Sales", "t": "s"},
                        "B1": {"v": "Units", "t": "s"},
                        "C1": {"v": "OtherZero", "t": "s"},
                        "D1": {"v": "UnitPrice", "t": "s"},
                        "A2": {"v": 100, "t": "n"},
                        "B2": {"v": 0, "t": "n"},
                        "C2": {"v": 0, "t": "n"},
                        "D2": {"f": "=A2/B2", "v": "#DIV/0!", "t": "e"},
                    }
                }
            }
        },
        "faulty_formula": "=A2/B2",
        "correct_formula": '=IF(B2=0, "", A2/B2)',
        "runtime_errors": ["#DIV/0!"],
        "faulty_formula_cell_location": "Sheet1!D2",
        "utterance": "Avoid the #DIV/0! error when computing unit price.",
        "explanation": None,
    }


def _make_vlookup_na_case() -> dict[str, Any]:
    return {
        "id": "unit-na",
        "split": "synthetic",
        "clusterId": "unit-na",
        "sourceSeedId": None,
        "data": {
            "sheets": {
                "Sheet1": {
                    "cells": {
                        "A1": {"v": "Product", "t": "s"},
                        "B1": {"v": "Price", "t": "s"},
                        "C1": {"v": "Stock", "t": "s"},
                        "A2": {"v": "Apple", "t": "s"},
                        "B2": {"v": 1.2, "t": "n"},
                        "C2": {"v": 10, "t": "n"},
                        "A3": {"v": "Banana", "t": "s"},
                        "B3": {"v": 0.5, "t": "n"},
                        "C3": {"v": 20, "t": "n"},
                        "A4": {"v": "Cherry", "t": "s"},
                        "B4": {"v": 2.0, "t": "n"},
                        "C4": {"v": 30, "t": "n"},
                        "D2": {"f": '=VLOOKUP("Pear",A2:C4,2,FALSE)', "v": "#N/A", "t": "e"},
                    }
                }
            }
        },
        "faulty_formula": '=VLOOKUP("Pear",A2:C4,2,FALSE)',
        "correct_formula": '=IFERROR(VLOOKUP("Pear",A2:C4,2,FALSE),"")',
        "runtime_errors": ["#N/A"],
        "faulty_formula_cell_location": "Sheet1!D2",
        "utterance": "Look up the price of Pear in the product list without returning an error.",
        "explanation": None,
    }


def _make_strict_case() -> dict[str, Any]:
    return {
        "id": "unit-strict",
        "split": "seed",
        "clusterId": "unit-strict",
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
    scoring_tier: str = "strict",
    escape_kind: str = "none",
) -> TaskState:
    meta: dict[str, Any] = {
        "split": "seed",
        "cluster_id": sample_id,
        "scoring_tier": scoring_tier,
        "escape_kind": escape_kind,
    }
    if case_payload is not None:
        meta["case_payload"] = case_payload
    state = TaskState(
        model=ModelName("mockllm/model"),
        sample_id=sample_id,
        epoch=1,
        input="Repair formula",
        messages=[ChatMessageUser(content="Repair formula")],
        metadata=meta,
    )
    state.output = ModelOutput.from_content("mockllm/model", completion)
    return state


def _repair_val(score: Any) -> float:
    assert score is not None and isinstance(score.value, dict)
    return float(score.value["repair"])


# ---------------------------------------------------------------------------
# 1. Security, runtime isolation, and environment scrubbing
# ---------------------------------------------------------------------------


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


def test_node_permission_blocks_repo_root_reads() -> None:
    """Confirm narrowed --allow-fs-read blocks reading files outside _grader and node_modules."""
    node_bin, _version, nm_dir = resolve_node_runtime()
    argv = _build_worker_argv(node_bin, nm_dir)
    # Replace worker.js with an inline read probe under identical permission flags
    probe_argv = argv[:-1] + [
        "-e",
        (
            'import("node:fs").then(fs => {'
            f'try {{ fs.readFileSync({json.dumps(str(REPO_ROOT / "package.json"))}, "utf8"); '
            'process.exit(0); } catch (e) { console.log(e.code); process.exit(42); }'
            "});"
        ),
    ]
    proc = subprocess.run(
        probe_argv,
        capture_output=True,
        text=True,
        env=_minimal_env(node_bin),
        check=False,
    )
    assert proc.returncode == 42
    assert "ERR_ACCESS_DENIED" in proc.stdout


async def test_bridge_caps_oversized_stdout_and_reaps_on_cancel() -> None:
    case = _make_strict_case()
    # Cap stdout below the real JSON response size -> must raise GraderInfrastructureError
    with pytest.raises(GraderInfrastructureError, match="exceeded"):
        await grade_formula_async(
            case,
            "=A2*B2",
            scoring_tier="strict",
            escape_kind="none",
            max_output_bytes=32,
        )

    # Cancel in flight and verify clean asyncio.CancelledError propagation (no hang/leak)
    task = asyncio.create_task(
        grade_formula_async(case, "=A2*B2", scoring_tier="strict", escape_kind="none")
    )
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


# ---------------------------------------------------------------------------
# 2. Formula extraction & parsing edge cases
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("<think>Maybe =A1+B1</think>\n```excel\n=IFERROR(A1/B1, 0)\n```", "=IFERROR(A1/B1, 0)"),
        ("```formula\n=A1+1\n```\nFinal:\n```excel\n=A1*B1\n```", "=A1*B1"),
        ("SUM(A1:A5)", "=SUM(A1:A5)"),
        ("`=A2*B2`", "=A2*B2"),
        ("", ""),
        ("   \n\t  ", ""),
        ("<think>only reasoning</think>", ""),
    ],
)
def test_extract_formula_edge_cases(raw: str, expected: str) -> None:
    assert extract_formula_from_response(raw) == expected


# ---------------------------------------------------------------------------
# 3. Dataset provenance, exclusions, zero truncation, and cluster parity
# ---------------------------------------------------------------------------


def test_dataset_counts_exclusions_metadata_and_no_truncation() -> None:
    manifest = load_verified_manifest()
    assert len(manifest["upstream_commit"]) == 40
    assert len(KNOWN_BROKEN) == 16
    for broken_id, url in KNOWN_BROKEN.items():
        assert url.startswith("https://github.com/microsoft/prose-benchmarks/issues/27"), broken_id

    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    ds_all = load_forepbench_dataset(split="all")

    assert len(ds_seed) == 28
    assert len(ds_syn) == 563
    assert len(ds_all) == 591

    ids = [str(s.id) for s in ds_all]
    assert len(ids) == len(set(ids))
    for broken_id in KNOWN_BROKEN:
        assert broken_id not in ids

    for sample in ds_all:
        assert sample.metadata is not None
        assert sample.metadata["split"] in ("seed", "synthetic")
        assert isinstance(sample.metadata["cluster_id"], str) and sample.metadata["cluster_id"]
        assert sample.metadata["scoring_tier"] in ("strict", "fallback_equivalent")
        assert sample.metadata["escape_kind"] in ("none", "numeric", "lookup")
        assert sample.metadata["faulty_formula"] != sample.target
        assert "correct_formula" not in str(sample.input)

    # Verify large verified seeds are not truncated at 80 cells
    seed_031 = next(s for s in ds_seed if s.id == "seed-031")
    assert "L41:" in str(seed_031.input) or "G41:" in str(seed_031.input)


def test_cluster_id_parity_with_typescript() -> None:
    dist_dataset = REPO_ROOT / "dist" / "src" / "dataset.js"
    if not dist_dataset.is_file():
        pytest.skip("TypeScript dist/ not built")

    proc = subprocess.run(
        [
            "node",
            "-e",
            (
                'import("./dist/src/dataset.js").then(({loadSplit}) => {'
                "const out = {};"
                'for (const s of ["seed", "synthetic"]) {'
                '  for (const c of loadSplit("data", s)) out[c.id] = c.clusterId;'
                "}"
                "process.stdout.write(JSON.stringify(out));"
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
        assert sample.metadata["cluster_id"] == ts_clusters[str(sample.id)]


def test_tampered_cache_fails_closed(tmp_path: Path) -> None:
    (tmp_path / "seed_data.json").write_text("[]", encoding="utf-8")
    with pytest.raises(RuntimeError, match="SHA-256 mismatch"):
        load_forepbench_dataset(split="seed", cache_dir=tmp_path)


# ---------------------------------------------------------------------------
# 4. Must-pass fallback-equivalence variants (DIV/0 & VLOOKUP #N/A)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "candidate",
    [
        '=IF(B2=0, "", A2/B2)',
        "=IF(B2=0, 0, A2/B2)",
        "=IFERROR(A2/B2, 0)",
        '=IFERROR(A2/B2, "Division by zero")',
        '=IF(B2<>0, A2/B2, "N/A")',
    ],
)
async def test_must_pass_div0_fallback_equivalents(candidate: str) -> None:
    case = _make_div0_case()
    score_fn = forepbench_scorer()
    sc = await score_fn(
        _make_state(candidate, case, scoring_tier="fallback_equivalent", escape_kind="numeric"),
        Target(case["correct_formula"]),
    )
    assert _repair_val(sc) == 1.0


@pytest.mark.parametrize(
    "candidate",
    [
        '=IFERROR(VLOOKUP("Pear",A2:C4,2,FALSE),"")',
        '=IFERROR(VLOOKUP("Pear",A2:C4,2,FALSE),"Not Found")',
        '=IFNA(VLOOKUP("Pear",A2:C4,2,0),0)',
        '=IFERROR(INDEX(B2:B4,MATCH("Pear",A2:A4,0)),"Missing")',
    ],
)
async def test_must_pass_vlookup_na_fallback_equivalents(candidate: str) -> None:
    case = _make_vlookup_na_case()
    score_fn = forepbench_scorer()
    sc = await score_fn(
        _make_state(candidate, case, scoring_tier="fallback_equivalent", escape_kind="lookup"),
        Target(case["correct_formula"]),
    )
    assert _repair_val(sc) == 1.0


# ---------------------------------------------------------------------------
# 5. Must-fail adversarial mutants (zero cheat loopholes!)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("candidate", "reason"),
    [
        ("=0", "constant zero cheat"),
        ('=""', "constant empty string cheat"),
        ("=IFERROR(1/0, 0)", "always-fallback cheat"),
        ('="#DIV/0!"', "error-masking string literal"),
        ("=IF(B2=0, 999, A2/B2)", "arbitrary non-zero fallback number"),
        ('=IF(B2=0, "1e3", A2/B2)', "scientific notation fallback string"),
        ('=IF(B2=0, "Paid", A2/B2)', "substantive domain string fallback"),
        ("=IF(B2=0, TRUE, A2/B2)", "boolean fallback"),
        ("=IF(B2>0, A2/B2, 0)", "drops negative denominators"),
        ('=IFERROR(ABS(A2/B2), "")', "ABS masks mixed-sign negative output"),
        ("=IF(B2=0, 0, A2*B2)", "wrong arithmetic operator"),
        ("=IF(C2=0, 0, A2/C2)", "wrong equal-zero cell reference"),
    ],
)
async def test_must_fail_div0_mutants(candidate: str, reason: str) -> None:
    case = _make_div0_case()
    score_fn = forepbench_scorer()
    sc = await score_fn(
        _make_state(candidate, case, scoring_tier="fallback_equivalent", escape_kind="numeric"),
        Target(case["correct_formula"]),
    )
    assert _repair_val(sc) == 0.0, f"Mutant unexpectedly passed ({reason}): {candidate}"


@pytest.mark.parametrize(
    ("candidate", "reason"),
    [
        ('=""', "constant empty string cheat on #N/A lookup"),
        ("=0", "constant zero cheat on #N/A lookup"),
        ('="Not Found"', "constant text cheat on #N/A lookup"),
        ('=IFERROR(VLOOKUP("Pear",A2:C4,3,FALSE),"")', "wrong VLOOKUP column index"),
        ('=IFERROR(VLOOKUP("Pear",A2:B3,2,FALSE),"")', "truncated lookup range missing row 4"),
        ('=IFERROR(VLOOKUP("Pear",A2:C4,2,FALSE),999)', "arbitrary non-zero fallback number"),
        ('="#N/A"', "error-masking literal"),
    ],
)
async def test_must_fail_vlookup_na_mutants(candidate: str, reason: str) -> None:
    case = _make_vlookup_na_case()
    score_fn = forepbench_scorer()
    sc = await score_fn(
        _make_state(candidate, case, scoring_tier="fallback_equivalent", escape_kind="lookup"),
        Target(case["correct_formula"]),
    )
    assert _repair_val(sc) == 0.0, f"Mutant unexpectedly passed ({reason}): {candidate}"


async def test_strict_controls_unsupported_funcs_and_dos() -> None:
    case = _make_strict_case()
    score_fn = forepbench_scorer()
    target = Target("=A2*B2")

    # Exact repair passes both repair and static_exact
    s_ok = await score_fn(_make_state("=A2*B2", case), target)
    assert s_ok is not None and isinstance(s_ok.value, dict)
    assert s_ok.value == {"repair": 1.0, "static_exact": 1.0, "can_execute": 1.0}

    # Hardcoded constant =12 matches static_exact (1.0) but fails repair (0.0)
    s_cheat = await score_fn(_make_state("=12", case), target)
    assert s_cheat is not None and isinstance(s_cheat.value, dict)
    assert s_cheat.value["repair"] == 0.0
    assert s_cheat.value["static_exact"] == 1.0
    assert s_cheat.metadata is not None and s_cheat.metadata["overturned_single_state"] is True

    # Unsupported HyperFormula function (LET) tagged explicitly
    s_let = await score_fn(_make_state("=LET(x, A2, x*B2)", case), target)
    assert _repair_val(s_let) == 0.0
    assert s_let is not None and s_let.metadata is not None
    assert s_let.metadata["failure_category"] == "unsupported_function"
    assert s_let.metadata["unsupported_excel365_functions"] == ["LET"]

    # Formula-DoS bounded safely (giant range + giant REPT string)
    s_dos = await score_fn(_make_state("=SUM(A1:XFD1048576)", case), target)
    assert _repair_val(s_dos) == 0.0
    s_rept = await score_fn(_make_state('=REPT("A", 2000000)', case), target)
    assert _repair_val(s_rept) == 0.0

    # Boundary formula lengths: empty & > MAX_FORMULA_LENGTH
    s_empty = await score_fn(_make_state("", case), target)
    assert _repair_val(s_empty) == 0.0
    s_long = await score_fn(_make_state("=" + "A" * (MAX_FORMULA_LENGTH + 1), case), target)
    assert _repair_val(s_long) == 0.0
    assert s_long is not None and s_long.metadata is not None
    assert s_long.metadata["failure_category"] == "candidate_resource_limit"


async def test_explicit_fallback_seed_stays_strict() -> None:
    """seed-057 explicitly requests returning '2', so returning 0 must fail strict tier."""
    ds_seed = load_forepbench_dataset(split="seed")
    seed_057 = next(s for s in ds_seed if s.id == "seed-057")
    assert seed_057.metadata is not None
    assert seed_057.metadata["scoring_tier"] == "strict"

    score_fn = forepbench_scorer()
    wrong_fallback = '=IF(ISNA(MATCH("*USED*",A3,0)),0,"TRUCK ORDER NOT USED")'
    sc = await score_fn(
        _make_state(
            wrong_fallback,
            seed_057.metadata["case_payload"],
            sample_id="seed-057",
            scoring_tier="strict",
            escape_kind="none",
        ),
        Target(str(seed_057.target)),
    )
    assert _repair_val(sc) == 0.0


# ---------------------------------------------------------------------------
# 6. IEBP012 infra failure and timeout attribution
# ---------------------------------------------------------------------------


async def test_scorer_iebp012_infra_failure_and_timeout_attribution() -> None:
    case = _make_strict_case()
    score_fn = forepbench_scorer()
    target = Target("=A2*B2")

    with pytest.raises(GraderInfrastructureError):
        await score_fn(_make_state("=A2*B2", None), target)

    control_ok = await grade_formula_async(
        case, "=A2*B2", scoring_tier="strict", escape_kind="none"
    )
    with patch(
        "forepbench_eval.scorer.grade_formula_async",
        new=AsyncMock(side_effect=[GraderTimeoutError("t1"), GraderTimeoutError("t2"), control_ok]),
    ):
        s_to = await score_fn(_make_state("=A2*B2", case), target)
    assert _repair_val(s_to) == 0.0
    assert s_to is not None and s_to.metadata is not None
    assert s_to.metadata["failure_category"] == "candidate_resource_limit"

    with (
        patch(
            "forepbench_eval.scorer.grade_formula_async",
            new=AsyncMock(side_effect=GraderTimeoutError("infra_down")),
        ),
        pytest.raises(GraderTimeoutError),
    ):
        await score_fn(_make_state("=A2*B2", case), target)


# ---------------------------------------------------------------------------
# 7. End-to-end Inspect eval with dual metrics, epochs=2, and TS parity
# ---------------------------------------------------------------------------


def test_end_to_end_mockllm_dual_metrics_and_epoch_safety(tmp_path: Path) -> None:
    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    subset: list[Sample] = [ds_seed[0], ds_seed[1], ds_syn[0], ds_syn[1]]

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
    [log] = inspect_eval(
        Task(dataset=MemoryDataset(subset), scorer=forepbench_scorer()),
        model=get_model("mockllm/model", custom_outputs=outputs),
        epochs=2,
        max_samples=1,
        max_connections=1,
        display="none",
        log_dir=str(tmp_path),
    )
    assert log.status == "success"
    assert log.results is not None
    score_map = {sc.name: {k: v.value for k, v in sc.metrics.items()} for sc in log.results.scores}
    assert pytest.approx(score_map["repair"]["grouped_seed"], abs=1e-6) == 0.75
    assert pytest.approx(score_map["repair"]["grouped_synthetic"], abs=1e-6) == 0.50
    assert pytest.approx(score_map["repair"]["accuracy"], abs=1e-6) == 0.625
    assert "stderr" in score_map["repair"] and score_map["repair"]["stderr"] > 0.0
    assert "mean" in score_map["static_exact"]
    assert "mean" in score_map["can_execute"]


async def test_v031_hardened_edge_cases() -> None:
    """Regression tests for v0.3.1 Raw Trio catches:
    1. Hardcoded VLOOKUP key fails when reference looks up cell E2.
    2. Explicit `return ""` / `leave blank` prompt locks tier to strict.
    3. `IF(B2>0, A2/B2, "")` vs `IF(B2>0, A2/B2, 0)` passes when negative variant stays fallback.
    4. Non-timeout worker crash (OOM/oversized) uses reference-control attribution.
    """
    score_fn = forepbench_scorer()

    # 1. Cell-derived lookup key E2 -> hardcoded "Widget" must FAIL
    cell_lookup_case = _make_vlookup_na_case()
    cell_lookup_case["data"]["sheets"]["Sheet1"]["cells"]["E2"] = {"v": "Widget", "t": "s"}
    cell_lookup_case["faulty_formula"] = "=VLOOKUP(E2,A2:C4,2,FALSE)"
    cell_lookup_case["correct_formula"] = '=IFERROR(VLOOKUP(E2,A2:C4,2,FALSE),"")'
    s_hc = await score_fn(
        _make_state(
            '=IFERROR(VLOOKUP("Widget",A2:C4,2,FALSE),"")',
            cell_lookup_case,
            scoring_tier="fallback_equivalent",
            escape_kind="lookup",
        ),
        Target(cell_lookup_case["correct_formula"]),
    )
    assert _repair_val(s_hc) == 0.0
    s_dyn = await score_fn(
        _make_state(
            '=IFERROR(VLOOKUP(E2,A2:C4,2,FALSE),"Not Found")',
            cell_lookup_case,
            scoring_tier="fallback_equivalent",
            escape_kind="lookup",
        ),
        Target(cell_lookup_case["correct_formula"]),
    )
    assert _repair_val(s_dyn) == 1.0

    # 2. Explicit `return ""` in utterance locks tier to strict (computed without override)
    explicit_empty_case = _make_div0_case()
    explicit_empty_case["utterance"] = 'Fix #DIV/0! and return "" when Units is zero.'
    res_strict = await grade_formula_async(explicit_empty_case, "=IF(B2=0, 0, A2/B2)")
    assert res_strict["scoringTier"] == "strict"
    assert res_strict["counterfactualMatch"] is False

    # 3. `IF(B2>0, A2/B2, "")` vs `IF(B2>0, A2/B2, 0)` passes (negative variant stays in fallback)
    pos_only_case = _make_div0_case()
    pos_only_case["correct_formula"] = '=IF(B2>0, A2/B2, "")'
    res_pos = await grade_formula_async(pos_only_case, "=IF(B2>0, A2/B2, 0)")
    assert res_pos["scoringTier"] == "fallback_equivalent"
    assert res_pos["counterfactualMatch"] is True

    # 4. Non-timeout worker crash (e.g. OOM) attributes to candidate when control passes
    strict_case = _make_strict_case()
    control_ok = await grade_formula_async(
        strict_case, "=A2*B2", scoring_tier="strict", escape_kind="none"
    )
    with patch(
        "forepbench_eval.scorer.grade_formula_async",
        new=AsyncMock(
            side_effect=[
                GraderInfrastructureError("oom1"),
                GraderInfrastructureError("oom2"),
                control_ok,
            ]
        ),
    ):
        s_oom = await score_fn(_make_state("=A2*B2", strict_case), Target("=A2*B2"))
    assert _repair_val(s_oom) == 0.0
    assert s_oom is not None and s_oom.metadata is not None
    assert s_oom.metadata["failure_category"] == "candidate_resource_limit"
    assert s_oom.metadata["escaped_variants_tested"] == 0


def test_task_factory_constructs_valid_task() -> None:
    task = forepbench(split="seed")
    assert len(task.dataset) == 28
    assert task.version == "0.3.1"


async def test_python_typescript_hardened_parity_on_real_cases() -> None:
    dist_cf = REPO_ROOT / "dist" / "src" / "counterfactual.js"
    if not dist_cf.is_file():
        pytest.skip("TypeScript dist/ not built")

    ds_seed = load_forepbench_dataset(split="seed")
    ds_syn = load_forepbench_dataset(split="synthetic")
    probe_samples = list(ds_seed[:5]) + list(ds_syn[:5])

    pred_map: dict[str, str] = {}
    for fname in ("gpt-4.1_seed.jsonl", "gpt-4.1_synthetic.jsonl"):
        p = REPO_ROOT / "results" / fname
        if p.is_file():
            for line in p.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    rec = json.loads(line)
                    pred_map[rec["id"]] = rec["formula"]

    items = []
    for sample in probe_samples:
        assert sample.metadata is not None
        items.append(
            {
                "testCase": sample.metadata["case_payload"],
                "candidateFormula": pred_map.get(str(sample.id), str(sample.target)),
                "tier": sample.metadata["scoring_tier"],
                "escapeKind": sample.metadata["escape_kind"],
            }
        )

    ts_script = (
        'import("./dist/src/counterfactual.js").then(async (m) => {'
        "const chunks = []; for await (const c of process.stdin) chunks.push(c);"
        'const items = JSON.parse(Buffer.concat(chunks).toString("utf-8"));'
        "const out = items.map(x => m.gradeRepairHardened("
        "x.testCase, x.candidateFormula, { tier: x.tier, escapeKind: x.escapeKind }));"
        "process.stdout.write(JSON.stringify(out));"
        "});"
    )
    proc = subprocess.run(
        ["node", "-e", ts_script],
        cwd=REPO_ROOT,
        input=json.dumps(items),
        capture_output=True,
        text=True,
        check=True,
    )
    ts_results: list[dict[str, Any]] = json.loads(proc.stdout)

    for item, ts_res in zip(items, ts_results, strict=True):
        py_res = await grade_formula_async(
            item["testCase"],
            item["candidateFormula"],
            scoring_tier=item["tier"],
            escape_kind=item["escapeKind"],
        )
        for key in (
            "status",
            "syntaxValid",
            "canExecute",
            "executionMatch",
            "strictCounterfactualMatch",
            "counterfactualMatch",
            "matchedViaFallbackEquivalence",
            "failureCategory",
        ):
            assert py_res[key] == ts_res[key], f"Parity mismatch on {item['testCase']['id']} {key}"
