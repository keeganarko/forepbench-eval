"""Prompts, workbook serialization, and formula extraction for FoRepBench."""

from __future__ import annotations

import re
from typing import Any

MAX_PROMPT_CELLS_PER_SHEET = 400

REPAIR_SYSTEM_PROMPT = """\
You are an Excel formula repair expert.
Given a spreadsheet excerpt, a faulty Excel formula, its runtime error, and the user's goal, \
return ONLY the repaired Excel formula starting with "=".
Rules:
- Preserve the user's actual calculation intent (never mask an error by returning a hardcoded \
string like "#VALUE!" or a hardcoded constant like =0 unless genuinely required by the task).
- Use Excel functions supported by HyperFormula 3.5 (avoid unsupported functions such as \
LET, LAMBDA, AGGREGATE, XMATCH, SORTBY, TEXTSPLIT, TEXTBEFORE, TEXTAFTER, MAP, or REDUCE).
- Output ONLY the single repaired formula on one line with no markdown fences and no explanation.\
"""

_THINK_BLOCK_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)
_FENCED_BLOCK_RE = re.compile(r"```(?:excel|formula|text)?\s*\n?([\s\S]*?)```", re.IGNORECASE)


def format_workbook_for_prompt(test_case: dict[str, Any]) -> str:
    """Serialize workbook cells, faulty formula, runtime errors, and user goal.

    Includes up to MAX_PROMPT_CELLS_PER_SHEET (400) non-empty cells per sheet,
    which covers 100% of all HyperFormula-verified FoRepBench cases without
    truncating referenced cells (maximum verified sheet has 304 non-empty cells).
    """
    sheets = (test_case.get("data") or {}).get("sheets") or {}
    lines: list[str] = []
    for sheet_name, sheet_data in sheets.items():
        lines.append(f'Sheet "{sheet_name}":')
        raw_cells = (sheet_data or {}).get("cells") or {}
        emitted = 0
        for ref, cell in raw_cells.items():
            if not isinstance(cell, dict):
                continue
            val = cell.get("v")
            cell_type = cell.get("t")
            if (
                cell_type == "z"
                or val is None
                or str(val).lower() == "nan"
            ):
                continue
            formula = cell.get("f")
            display = f"{formula} (val={val})" if formula else str(val)
            lines.append(f"  {ref}: {display}")
            emitted += 1
            if emitted >= MAX_PROMPT_CELLS_PER_SHEET:
                break

    loc = test_case.get("faulty_formula_cell_location")
    loc_str = f" at {loc}" if loc else ""
    faulty = str(test_case.get("faulty_formula") or "")
    lines.append(f"Faulty formula{loc_str}: {faulty}")

    runtime_errors = test_case.get("runtime_errors") or []
    err_str = ", ".join(str(e) for e in runtime_errors) if runtime_errors else "unknown"
    lines.append(f"Observed runtime error(s): {err_str}")

    utterance = test_case.get("utterance")
    if utterance:
        lines.append(f"User goal: {utterance}")

    return "\n".join(lines)


def extract_formula_from_response(raw: str) -> str:
    """Extract a single repaired Excel formula from a raw model completion."""
    if not raw or not raw.strip():
        return ""
    cleaned = _THINK_BLOCK_RE.sub("", raw).strip()
    if not cleaned:
        return ""

    fences = _FENCED_BLOCK_RE.findall(cleaned)
    body = fences[-1].strip() if fences else cleaned

    eq_lines: list[str] = []
    for line in body.splitlines():
        stripped = line.strip().strip("`")
        if stripped.startswith("="):
            eq_lines.append(stripped)
    if eq_lines:
        return eq_lines[-1]

    first = body.splitlines()[0].strip().strip("`") if body.splitlines() else ""
    if not first:
        return ""
    return first if first.startswith("=") else f"={first}"
