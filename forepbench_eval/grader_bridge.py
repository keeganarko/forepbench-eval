"""Isolated Node.js + HyperFormula counterfactual execution bridge.

Security boundary:
- Model-produced Excel formulas are NEVER executed as JavaScript or shell commands.
- The Node worker passes formula strings strictly as data into HyperFormula's
  Chevrotain spreadsheet parser with bounded sheet dimensions (maxRows=5000,
  maxColumns=250) and bounded heap (--max-old-space-size=512).
- Subprocesses are launched with a fixed constant argv (shell=False), a minimal
  sanitized environment (no API keys, no NODE_OPTIONS), JSON over stdin, and
  Node's --permission read-only sandbox restricted to the repository root on
  Node >= 22.13.
"""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path
from typing import Any

from inspect_ai.util import concurrency

MAX_FORMULA_LENGTH = 4096
DEFAULT_TIMEOUT_SEC = 10.0
DEFAULT_CONCURRENCY = 8

_NODE_VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")


class GraderInfrastructureError(RuntimeError):
    """Raised when Node.js, HyperFormula, or the worker malfunctions (IEBP012)."""


class GraderTimeoutError(GraderInfrastructureError):
    """Raised when a single HyperFormula grading subprocess exceeds timeout_sec."""


def _repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def _worker_path() -> Path:
    return Path(__file__).resolve().parent / "_grader" / "worker.js"


def _minimal_env(node_bin: str) -> dict[str, str]:
    """Return a minimal subprocess environment with zero API credentials."""
    node_dir = str(Path(node_bin).resolve().parent)
    return {
        "PATH": f"{node_dir}:/usr/bin:/bin",
        "LANG": "C.UTF-8",
    }


@lru_cache(maxsize=1)
def resolve_node_runtime() -> tuple[str, tuple[int, int, int]]:
    """Locate Node.js >= 20 and verify HyperFormula runtime dependencies exist."""
    node_bin = shutil.which("node")
    if not node_bin:
        raise GraderInfrastructureError(
            "Node.js (>= 20) is required to run the HyperFormula grader. "
            "Install Node.js and run: npm ci --omit=dev --ignore-scripts"
        )

    proc = subprocess.run(
        [node_bin, "--version"],
        capture_output=True,
        text=True,
        env=_minimal_env(node_bin),
        timeout=5,
        check=False,
    )
    if proc.returncode != 0:
        raise GraderInfrastructureError(
            f"Failed to query Node.js version ({node_bin}): {proc.stderr.strip()}"
        )
    match = _NODE_VERSION_RE.match(proc.stdout.strip())
    if not match:
        raise GraderInfrastructureError(
            f"Could not parse Node.js version string: {proc.stdout.strip()!r}"
        )
    version = (int(match.group(1)), int(match.group(2)), int(match.group(3)))
    if version < (20, 0, 0):
        raise GraderInfrastructureError(
            f"Node.js >= 20 is required (found v{version[0]}.{version[1]}.{version[2]})."
        )

    worker = _worker_path()
    if not worker.is_file():
        raise GraderInfrastructureError(
            f"Missing compiled grader worker at {worker}. Run: npm run build-worker"
        )

    hf_pkg = _repo_root() / "node_modules" / "hyperformula" / "package.json"
    if not hf_pkg.is_file():
        raise GraderInfrastructureError(
            f"HyperFormula runtime not found at {hf_pkg}. "
            "Install the runtime dependency once from the repo root with: "
            "npm ci --omit=dev --ignore-scripts"
        )

    return node_bin, version


def _build_worker_argv(node_bin: str, version: tuple[int, int, int]) -> list[str]:
    argv = [node_bin, "--max-old-space-size=512"]
    if version >= (22, 13, 0):
        argv.extend(["--permission", f"--allow-fs-read={_repo_root()}"])
    argv.append(str(_worker_path()))
    return argv


def verify_grader_runtime() -> None:
    """Run a fast preflight smoke check on one synthetic formula pair.

    Fails fast at task construction (before any model API calls) if Node.js
    or HyperFormula is missing or broken.
    """
    node_bin, version = resolve_node_runtime()
    smoke_payload = json.dumps(
        {
            "testCase": {
                "id": "preflight-000",
                "split": "seed",
                "clusterId": "preflight-000",
                "sourceSeedId": None,
                "data": {
                    "sheets": {
                        "Sheet1": {
                            "cells": {
                                "A1": {"v": 4, "t": "n"},
                                "B1": {"v": 3, "t": "n"},
                                "C1": {"f": "=A1/0", "v": "#DIV/0!", "t": "e"},
                            }
                        }
                    }
                },
                "faulty_formula": "=A1/0",
                "correct_formula": "=A1*B1",
                "runtime_errors": ["#DIV/0!"],
                "faulty_formula_cell_location": "Sheet1!C1",
                "utterance": "Multiply A1 and B1",
                "explanation": None,
            },
            "candidateFormula": "=A1*B1",
        }
    ).encode("utf-8")

    proc = subprocess.run(
        _build_worker_argv(node_bin, version),
        input=smoke_payload,
        capture_output=True,
        env=_minimal_env(node_bin),
        timeout=DEFAULT_TIMEOUT_SEC,
        check=False,
    )
    if proc.returncode != 0:
        raise GraderInfrastructureError(
            f"Grader preflight failed (exit {proc.returncode}): "
            f"{proc.stderr.decode('utf-8', errors='replace').strip()}"
        )
    data = json.loads(proc.stdout.decode("utf-8"))
    if not data.get("ok") or not data.get("result", {}).get("counterfactualMatch"):
        raise GraderInfrastructureError(f"Unexpected preflight grader response: {data}")


async def grade_formula_async(
    test_case: dict[str, Any],
    candidate_formula: str,
    *,
    timeout_sec: float = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    """Grade one candidate Excel formula via an isolated one-shot Node worker."""
    node_bin, version = resolve_node_runtime()
    payload = json.dumps(
        {
            "testCase": test_case,
            "candidateFormula": candidate_formula,
        },
        separators=(",", ":"),
    ).encode("utf-8")

    async with concurrency("forepbench_hyperformula", DEFAULT_CONCURRENCY):
        proc = await asyncio.create_subprocess_exec(
            *_build_worker_argv(node_bin, version),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=_minimal_env(node_bin),
        )
        try:
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                proc.communicate(payload),
                timeout=timeout_sec,
            )
        except TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise GraderTimeoutError(
                f"HyperFormula worker timed out after {timeout_sec:.1f}s for {test_case.get('id')}"
            ) from exc

    stdout_text = stdout_bytes.decode("utf-8", errors="replace").strip()
    stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()

    if proc.returncode != 0:
        raise GraderInfrastructureError(
            f"HyperFormula worker failed (exit {proc.returncode}) for {test_case.get('id')}: "
            f"{stderr_text or stdout_text}"
        )

    try:
        parsed = json.loads(stdout_text)
    except json.JSONDecodeError as exc:
        raise GraderInfrastructureError(
            f"Malformed JSON from HyperFormula worker for {test_case.get('id')}: "
            f"{stdout_text[:200]!r}"
        ) from exc

    if not isinstance(parsed, dict) or not parsed.get("ok") or not isinstance(
        parsed.get("result"), dict
    ):
        raise GraderInfrastructureError(
            f"HyperFormula worker returned error for {test_case.get('id')}: {parsed}"
        )

    result: dict[str, Any] = parsed["result"]
    return result
