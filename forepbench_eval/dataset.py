"""Pinned dataset loading, SHA-256 verification, and Sample construction for FoRepBench."""

from __future__ import annotations

import hashlib
import importlib.resources
import json
import os
import re
import urllib.request
from pathlib import Path
from typing import Any, Literal

from inspect_ai.dataset import MemoryDataset, Sample
from platformdirs import user_cache_dir

from forepbench_eval.prompts import format_workbook_for_prompt

SplitName = Literal["all", "seed", "synthetic"]
ConcreteSplit = Literal["seed", "synthetic"]

_HEADER_CELL_RE = re.compile(r"^[A-Z]+1$", re.IGNORECASE)
_DOWNLOAD_TIMEOUT_SEC = 30

_UPSTREAM_ISSUE_ROOT = "https://github.com/microsoft/prose-benchmarks/issues/27"
_UPSTREAM_AUDIT_COMMENT = (
    "https://github.com/microsoft/prose-benchmarks/issues/27#issuecomment-8098649772"
)

# Model-blind audit exclusions of provably defective synthetic ground-truth references
# (4 prompt-fallback contradictions, 8 prompt-contradicting lookup swaps, 4 algebraic/structural
# bugs). Every entry links its public upstream report (IEBP009).
KNOWN_BROKEN: dict[str, str] = {
    "synthetic-015": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-019": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-043": _UPSTREAM_ISSUE_ROOT,
    "synthetic-089": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-110": _UPSTREAM_ISSUE_ROOT,
    "synthetic-240": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-244": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-364": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-436": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-446": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-476": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-477": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-504": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-560": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-565": _UPSTREAM_AUDIT_COMMENT,
    "synthetic-572": _UPSTREAM_AUDIT_COMMENT,
}


def drop_known_broken(
    samples: list[Sample],
    *,
    broken: dict[str, str],
) -> list[Sample]:
    """Exclude samples with documented upstream ground-truth defects (IEBP009)."""
    return [sample for sample in samples if str(sample.id) not in broken]


def load_verified_manifest() -> dict[str, Any]:
    """Load the static verified-ID and scoring-tier manifest checked into forepbench_eval/."""
    text = (
        importlib.resources.files("forepbench_eval")
        .joinpath("verified_manifest.json")
        .read_text(encoding="utf-8")
    )
    data: dict[str, Any] = json.loads(text)
    return data


def get_cache_dir() -> Path:
    """Return the local dataset cache directory (respecting INSPECT_EVALS_CACHE_DIR)."""
    override = os.environ.get("INSPECT_EVALS_CACHE_DIR")
    if override:
        return Path(override) / "forepbench-eval"
    return Path(user_cache_dir("forepbench-eval"))


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _verify_file_sha256(path: Path, expected_sha256: str) -> bytes:
    payload = path.read_bytes()
    actual = _sha256_bytes(payload)
    if actual != expected_sha256:
        raise RuntimeError(
            f"SHA-256 mismatch for {path}: expected {expected_sha256}, got {actual}"
        )
    return payload


def _download_pinned_split(url: str, dest: Path, expected_sha256: str) -> bytes:
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "forepbench-eval/0.3.1"},
    )
    with urllib.request.urlopen(req, timeout=_DOWNLOAD_TIMEOUT_SEC) as resp:
        if getattr(resp, "status", 200) != 200:
            raise RuntimeError(f"Failed to download {url}: HTTP {resp.status}")
        payload: bytes = resp.read()

    actual = _sha256_bytes(payload)
    if actual != expected_sha256:
        raise RuntimeError(
            f"SHA-256 mismatch for downloaded {url}: expected {expected_sha256}, got {actual}"
        )

    tmp_path = dest.with_name(f"{dest.name}.tmp-{os.getpid()}")
    tmp_path.write_bytes(payload)
    os.replace(tmp_path, dest)
    return payload


def load_raw_split_rows(
    split: ConcreteSplit,
    manifest: dict[str, Any] | None = None,
    *,
    cache_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """Load and SHA-256-verify a raw upstream FoRepBench JSON split."""
    mf = manifest if manifest is not None else load_verified_manifest()
    split_info = mf["splits"][split]
    filename: str = split_info["filename"]
    expected_sha: str = split_info["sha256"]
    base_url: str = mf["upstream_base_url"]

    resolved_cache = cache_dir if cache_dir is not None else get_cache_dir()
    cached_path = resolved_cache / filename
    if cached_path.is_file():
        payload = _verify_file_sha256(cached_path, expected_sha)
        rows: list[dict[str, Any]] = json.loads(payload.decode("utf-8"))
        return rows

    repo_data_path = Path(__file__).resolve().parent.parent / "data" / filename
    if repo_data_path.is_file():
        payload = _verify_file_sha256(repo_data_path, expected_sha)
        repo_rows: list[dict[str, Any]] = json.loads(payload.decode("utf-8"))
        return repo_rows

    url = f"{base_url}/{filename}"
    payload = _download_pinned_split(url, cached_path, expected_sha)
    dl_rows: list[dict[str, Any]] = json.loads(payload.decode("utf-8"))
    return dl_rows


def derive_cluster_id(split: ConcreteSplit, row: dict[str, Any], idx: int) -> str:
    """Compute canonical cluster ID matching src/dataset.ts exactly."""
    if split == "seed":
        return f"seed-{idx:03d}"

    raw_errs = row.get("runtime_errors")
    errs = "+".join(sorted(str(e) for e in raw_errs)) if isinstance(raw_errs, list) else "unknown"

    sheets = (row.get("data") or {}).get("sheets") or {}
    first_sheet_cells: dict[str, Any] = {}
    if isinstance(sheets, dict) and sheets:
        first_sheet = next(iter(sheets.values()))
        if isinstance(first_sheet, dict) and isinstance(first_sheet.get("cells"), dict):
            first_sheet_cells = first_sheet["cells"]

    header_items = [
        (ref, cell)
        for ref, cell in first_sheet_cells.items()
        if _HEADER_CELL_RE.match(ref)
    ]
    header_items.sort(key=lambda pair: pair[0].lower())
    headers = "|".join(
        str((cell or {}).get("v") if (cell or {}).get("v") is not None else "").lower().strip()
        for _, cell in header_items
    )
    digest = hashlib.sha256(f"{errs}::{headers}".encode()).hexdigest()[:8]
    return f"syn-cluster-{digest}"


def build_case_record(split: ConcreteSplit, row: dict[str, Any], idx: int) -> dict[str, Any]:
    """Normalize a raw upstream JSON row into the canonical FoRepBenchCase schema."""
    raw_source_id = row.get("id_in_seed_data_file")
    return {
        "id": f"{split}-{idx:03d}",
        "split": split,
        "clusterId": derive_cluster_id(split, row, idx),
        "sourceSeedId": str(raw_source_id) if raw_source_id is not None else None,
        "data": row.get("data") if isinstance(row.get("data"), dict) else {},
        "faulty_formula": str(row.get("faulty_formula") or ""),
        "correct_formula": str(row.get("correct_formula") or ""),
        "runtime_errors": [str(e) for e in (row.get("runtime_errors") or [])],
        "faulty_formula_cell_location": (
            row["faulty_formula_cell_location"]
            if isinstance(row.get("faulty_formula_cell_location"), str)
            else None
        ),
        "utterance": row["utterance"] if isinstance(row.get("utterance"), str) else None,
        "explanation": None,
    }


def load_forepbench_dataset(
    split: SplitName = "all",
    *,
    cache_dir: Path | None = None,
) -> MemoryDataset:
    """Build the verified Inspect MemoryDataset without invoking Node.js."""
    if split not in ("all", "seed", "synthetic"):
        raise ValueError(f"Unsupported split {split!r}; expected 'all', 'seed', or 'synthetic'.")

    manifest = load_verified_manifest()
    splits_to_load: list[ConcreteSplit] = (
        ["seed", "synthetic"] if split == "all" else [split]
    )

    samples: list[Sample] = []
    for concrete in splits_to_load:
        split_meta = manifest["splits"][concrete]
        verified_set = set(split_meta["verified_ids"])
        scoring_tiers: dict[str, dict[str, str]] = split_meta.get("scoring_tiers", {})
        raw_rows = load_raw_split_rows(concrete, manifest, cache_dir=cache_dir)
        for idx, row in enumerate(raw_rows):
            case_id = f"{concrete}-{idx:03d}"
            if case_id not in verified_set:
                continue
            record = build_case_record(concrete, row, idx)
            tier_info = scoring_tiers.get(
                case_id, {"tier": "strict", "escape_kind": "none"}
            )
            samples.append(
                Sample(
                    id=record["id"],
                    input=format_workbook_for_prompt(record),
                    target=record["correct_formula"],
                    metadata={
                        "split": concrete,
                        "cluster_id": record["clusterId"],
                        "source_seed_id": record["sourceSeedId"],
                        "runtime_errors": record["runtime_errors"],
                        "faulty_formula": record["faulty_formula"],
                        "faulty_formula_cell_location": record["faulty_formula_cell_location"],
                        "utterance": record["utterance"],
                        "scoring_tier": tier_info["tier"],
                        "escape_kind": tier_info["escape_kind"],
                        "case_payload": record,
                    },
                )
            )

    filtered_samples = drop_known_broken(samples, broken=KNOWN_BROKEN)
    return MemoryDataset(
        samples=filtered_samples,
        name=f"forepbench_{split}",
        location=manifest["upstream_base_url"],
    )
