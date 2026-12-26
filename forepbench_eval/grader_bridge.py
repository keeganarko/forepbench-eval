"""Isolated Node.js + HyperFormula counterfactual execution bridge.

Security boundary:
- Model-produced Excel formulas are NEVER executed as JavaScript or shell commands.
- The Node worker parses formula strings strictly as spreadsheet data via
  HyperFormula's Chevrotain parser with bounded sheet dimensions (maxRows=5000,
  maxColumns=250) and V8 heap limit (--max-old-space-size=512).
- Subprocesses use fixed constant argv (shell=False), a minimal sanitized
  environment (no API keys, no NODE_OPTIONS), JSON over stdin, bounded stdout/stderr
  reading (1 MiB cap), guaranteed child reaping on timeout/cancellation, and Node's
  --permission read-only model restricted strictly to forepbench_eval/_grader and
  node_modules (blocking access to .env, .git, and parent repo files).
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
MAX_OUTPUT_BYTES = 1024 * 1024
DEFAULT_TIMEOUT_SEC = 10.0
DEFAULT_CONCURRENCY = 8
MIN_NODE_VERSION = (22, 13, 0)

_NODE_VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")


class GraderInfrastructureError(RuntimeError):
    """Raised when Node.js, HyperFormula, or the worker malfunctions (IEBP012)."""


class GraderTimeoutError(GraderInfrastructureError):
    """Raised when a single HyperFormula grading subprocess exceeds timeout_sec."""


def _grader_dir() -> Path:
    return Path(__file__).resolve().parent / "_grader"


def _worker_path() -> Path:
    return _grader_dir() / "worker.js"


def _node_modules_dir() -> Path:
    """Resolve node_modules containing hyperformula (supports editable & installed layouts)."""
    pkg_parent = Path(__file__).resolve().parent.parent
    candidates = [
        pkg_parent / "node_modules",
        Path.cwd() / "node_modules",
    ]
    for cand in candidates:
        if (cand / "hyperformula" / "package.json").is_file():
            return cand.resolve()
    return (pkg_parent / "node_modules").resolve()


def _minimal_env(node_bin: str) -> dict[str, str]:
    """Return a minimal subprocess environment with zero API credentials."""
    node_dir = str(Path(node_bin).resolve().parent)
    return {
        "PATH": f"{node_dir}:/usr/bin:/bin",
        "LANG": "C.UTF-8",
    }


@lru_cache(maxsize=1)
def resolve_node_runtime() -> tuple[str, tuple[int, int, int], Path]:
    """Locate Node.js >= 22.13 and verify HyperFormula runtime dependencies exist."""
    node_bin = shutil.which("node")
    if not node_bin:
        raise GraderInfrastructureError(
            "Node.js (>= 22.13) is required to run the HyperFormula grader. "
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
    if version < MIN_NODE_VERSION:
        raise GraderInfrastructureError(
            f"Node.js >= {MIN_NODE_VERSION[0]}.{MIN_NODE_VERSION[1]} is required for "
            f"--permission isolation (found v{version[0]}.{version[1]}.{version[2]})."
        )

    worker = _worker_path()
    if not worker.is_file():
        raise GraderInfrastructureError(
            f"Missing compiled grader worker at {worker}. Run: npm run build-worker"
        )

    nm_dir = _node_modules_dir()
    hf_pkg = nm_dir / "hyperformula" / "package.json"
    if not hf_pkg.is_file():
        raise GraderInfrastructureError(
            f"HyperFormula runtime not found at {hf_pkg}. "
            "Install the runtime dependency once from the repo root with: "
            "npm ci --omit=dev --ignore-scripts"
        )

    return node_bin, version, nm_dir


def _build_worker_argv(node_bin: str, nm_dir: Path) -> list[str]:
    """Build restricted Node argv allowing read-only access ONLY to _grader and node_modules."""
    return [
        node_bin,
        "--max-old-space-size=512",
        "--permission",
        f"--allow-fs-read={_grader_dir().resolve()}",
        f"--allow-fs-read={nm_dir.resolve()}",
        str(_worker_path().resolve()),
    ]


async def _read_stream_bounded(
    stream: asyncio.StreamReader | None,
    limit: int,
    label: str,
) -> bytes:
    if stream is None:
        return b""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise GraderInfrastructureError(
                f"HyperFormula worker {label} exceeded {limit} bytes."
            )
        chunks.append(chunk)
    return b"".join(chunks)


def verify_grader_runtime() -> None:
    """Run a fast preflight smoke check on one synthetic formula pair."""
    node_bin, _version, nm_dir = resolve_node_runtime()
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
            "scoringTier": "strict",
            "escapeKind": "none",
        }
    ).encode("utf-8")

    proc = subprocess.run(
        _build_worker_argv(node_bin, nm_dir),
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
    scoring_tier: str | None = None,
    escape_kind: str | None = None,
    timeout_sec: float = DEFAULT_TIMEOUT_SEC,
    max_output_bytes: int = MAX_OUTPUT_BYTES,
) -> dict[str, Any]:
    """Grade one candidate Excel formula via an isolated one-shot Node worker."""
    node_bin, _version, nm_dir = resolve_node_runtime()
    req_obj: dict[str, Any] = {
        "testCase": test_case,
        "candidateFormula": candidate_formula,
    }
    if scoring_tier and escape_kind:
        req_obj["scoringTier"] = scoring_tier
        req_obj["escapeKind"] = escape_kind
    payload = json.dumps(req_obj, separators=(",", ":")).encode("utf-8")

    async with concurrency("forepbench_hyperformula", DEFAULT_CONCURRENCY):
        proc = await asyncio.create_subprocess_exec(
            *_build_worker_argv(node_bin, nm_dir),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=_minimal_env(node_bin),
        )
        try:
            async def _communicate_bounded() -> tuple[bytes, bytes, int]:
                assert proc.stdin is not None
                proc.stdin.write(payload)
                await proc.stdin.drain()
                proc.stdin.close()
                stdout_b, stderr_b = await asyncio.gather(
                    _read_stream_bounded(proc.stdout, max_output_bytes, "stdout"),
                    _read_stream_bounded(proc.stderr, max_output_bytes, "stderr"),
                )
                rc = await proc.wait()
                return stdout_b, stderr_b, rc

            stdout_bytes, stderr_bytes, returncode = await asyncio.wait_for(
                _communicate_bounded(),
                timeout=timeout_sec,
            )
        except TimeoutError as exc:
            raise GraderTimeoutError(
                f"HyperFormula worker timed out after {timeout_sec:.1f}s for {test_case.get('id')}"
            ) from exc
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    stdout_text = stdout_bytes.decode("utf-8", errors="replace").strip()
    stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()

    if returncode != 0:
        raise GraderInfrastructureError(
            f"HyperFormula worker failed (exit {returncode}) for {test_case.get('id')}: "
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
