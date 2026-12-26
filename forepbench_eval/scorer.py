"""Counterfactual execution scorer for FoRepBench."""

from __future__ import annotations

import re
from typing import Any

from inspect_ai.scorer import (
    CORRECT,
    INCORRECT,
    Score,
    Scorer,
    Target,
    accuracy,
    grouped,
    scorer,
    stderr,
)
from inspect_ai.solver import TaskState

from forepbench_eval.grader_bridge import (
    MAX_FORMULA_LENGTH,
    GraderInfrastructureError,
    GraderTimeoutError,
    grade_formula_async,
)
from forepbench_eval.prompts import extract_formula_from_response

_EXCEL365_ONLY_FUNCS = frozenset(
    {
        "AGGREGATE",
        "BYCOL",
        "BYROW",
        "LAMBDA",
        "LET",
        "MAKEARRAY",
        "MAP",
        "REDUCE",
        "SCAN",
        "SORTBY",
        "TEXTAFTER",
        "TEXTBEFORE",
        "TEXTSPLIT",
        "XMATCH",
    }
)
_FUNC_NAME_RE = re.compile(r"\b([A-Z][A-Z0-9_.]+)\s*\(")


def _detect_unsupported_excel365_funcs(formula: str) -> list[str]:
    found = {m.group(1) for m in _FUNC_NAME_RE.finditer(formula.upper())}
    return sorted(found & _EXCEL365_ONLY_FUNCS)


def _extract_stop_reason(state: TaskState) -> str | None:
    if state.output and state.output.choices:
        reason = state.output.choices[0].stop_reason
        return str(reason) if reason is not None else None
    return None


@scorer(
    metrics=[
        accuracy(),
        grouped(accuracy(), "split", all=False),
        stderr(cluster="cluster_id"),
    ]
)
def forepbench_scorer() -> Scorer:
    """Deterministic HyperFormula counterfactual execution scorer.

    Raises GraderInfrastructureError on grader malfunction rather than
    converting infrastructure errors into INCORRECT (IEBP012).
    """

    async def score(state: TaskState, target: Target) -> Score:
        case_payload: dict[str, Any] | None = state.metadata.get("case_payload")
        if not isinstance(case_payload, dict):
            raise GraderInfrastructureError(
                f"Sample {state.sample_id} missing 'case_payload' in metadata."
            )

        raw_completion = state.output.completion if state.output else ""
        stop_reason = _extract_stop_reason(state)
        candidate_formula = extract_formula_from_response(raw_completion)

        if not candidate_formula:
            return Score(
                value=INCORRECT,
                answer="",
                explanation="Model produced an empty or unextractable formula.",
                metadata={
                    "syntax_valid": False,
                    "can_execute": False,
                    "single_state_match": False,
                    "counterfactual_match": False,
                    "overturned_single_state": False,
                    "perturbation_tested": False,
                    "failure_category": "syntax_error",
                    "unsupported_excel365_functions": [],
                    "stop_reason": stop_reason,
                },
            )

        if len(candidate_formula) > MAX_FORMULA_LENGTH:
            return Score(
                value=INCORRECT,
                answer=candidate_formula[:200],
                explanation=f"Candidate formula exceeded {MAX_FORMULA_LENGTH} characters.",
                metadata={
                    "syntax_valid": False,
                    "can_execute": False,
                    "single_state_match": False,
                    "counterfactual_match": False,
                    "overturned_single_state": False,
                    "perturbation_tested": False,
                    "failure_category": "candidate_resource_limit",
                    "unsupported_excel365_functions": [],
                    "stop_reason": stop_reason,
                },
            )

        try:
            result = await grade_formula_async(case_payload, candidate_formula)
        except GraderTimeoutError:
            # Timeout attribution: retry candidate once, then run reference control.
            # Only attribute timeout to the candidate if reference succeeds cleanly.
            try:
                result = await grade_formula_async(case_payload, candidate_formula)
            except GraderTimeoutError as second_timeout:
                control = await grade_formula_async(case_payload, target.text)
                if control.get("status") == "scorable" and control.get("counterfactualMatch"):
                    return Score(
                        value=INCORRECT,
                        answer=candidate_formula,
                        explanation=(
                            "Candidate formula timed out twice in HyperFormula while the "
                            "reference control completed normally."
                        ),
                        metadata={
                            "syntax_valid": False,
                            "can_execute": False,
                            "single_state_match": False,
                            "counterfactual_match": False,
                            "overturned_single_state": False,
                            "perturbation_tested": False,
                            "failure_category": "candidate_resource_limit",
                            "unsupported_excel365_functions": [],
                            "stop_reason": stop_reason,
                        },
                    )
                raise second_timeout

        if result.get("status") != "scorable":
            raise GraderInfrastructureError(
                f"Manifest-verified sample {state.sample_id} returned non-scorable status: "
                f"{result.get('ungradableReason')}"
            )

        counterfactual_match = bool(result.get("counterfactualMatch"))
        single_state_match = bool(result.get("executionMatch"))
        perturbation = result.get("perturbation") or {}
        overturned = bool(perturbation.get("overturnedSingleStateMatch", False))
        perturbation_tested = bool(perturbation.get("perturbationTested", False))
        failure_category = str(result.get("failureCategory") or "unknown")
        cand_output = result.get("candidateOutput") or {}
        ref_output = result.get("referenceOutput") or {}

        unsupported_365: list[str] = []
        if cand_output.get("errorCode") == "#NAME?":
            unsupported_365 = _detect_unsupported_excel365_funcs(candidate_formula)
            if unsupported_365:
                failure_category = "unsupported_function"

        explanation_parts = [
            f"category={failure_category}",
            f"candidate={cand_output.get('display', '')!r}",
            f"reference={ref_output.get('display', '')!r}",
        ]
        if overturned:
            explanation_parts.append(
                f"overturned_on_perturbation="
                f"{perturbation.get('perturbationsMatched')}/"
                f"{perturbation.get('perturbationsValidOnRef')}"
            )
        if unsupported_365:
            explanation_parts.append(f"excel365_unsupported={','.join(unsupported_365)}")

        return Score(
            value=CORRECT if counterfactual_match else INCORRECT,
            answer=candidate_formula,
            explanation="; ".join(explanation_parts),
            metadata={
                "syntax_valid": bool(result.get("syntaxValid")),
                "can_execute": bool(result.get("canExecute")),
                "single_state_match": single_state_match,
                "counterfactual_match": counterfactual_match,
                "overturned_single_state": overturned,
                "perturbation_tested": perturbation_tested,
                "failure_category": failure_category,
                "unsupported_excel365_functions": unsupported_365,
                "stop_reason": stop_reason,
            },
        )

    return score
