"""Hardened counterfactual execution scorer for FoRepBench."""

from __future__ import annotations

import re
from typing import Any

from inspect_ai.scorer import (
    Score,
    Scorer,
    Target,
    accuracy,
    grouped,
    mean,
    scorer,
    stderr,
)
from inspect_ai.solver import TaskState

from forepbench_eval.grader_bridge import (
    MAX_FORMULA_LENGTH,
    GraderInfrastructureError,
    grade_formula_async,
)
from forepbench_eval.prompts import extract_formula_from_response

_UNSUPPORTED_HF_FUNCS = frozenset(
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


def _detect_unsupported_hf_funcs(formula: str) -> list[str]:
    found = {m.group(1) for m in _FUNC_NAME_RE.finditer(formula.upper())}
    return sorted(found & _UNSUPPORTED_HF_FUNCS)


def _extract_stop_reason(state: TaskState) -> str | None:
    if state.output and state.output.choices:
        reason = state.output.choices[0].stop_reason
        return str(reason) if reason is not None else None
    return None


def _fail_score(
    *,
    answer: str,
    explanation: str,
    failure_category: str,
    scoring_tier: str,
    escape_kind: str,
    stop_reason: str | None,
) -> Score:
    return Score(
        value={"repair": 0.0, "static_exact": 0.0, "can_execute": 0.0},
        answer=answer,
        explanation=explanation,
        metadata={
            "scoring_tier": scoring_tier,
            "escape_kind": escape_kind,
            "syntax_valid": False,
            "can_execute": False,
            "single_state_match": False,
            "strict_counterfactual_match": False,
            "counterfactual_match": False,
            "matched_via_fallback_equivalence": False,
            "escaped_variants_tested": 0,
            "escaped_variants_matched": 0,
            "overturned_single_state": False,
            "perturbation_tested": False,
            "failure_category": failure_category,
            "unsupported_excel365_functions": [],
            "stop_reason": stop_reason,
        },
    )


@scorer(
    metrics={
        "repair": [
            accuracy(),
            grouped(accuracy(), "split", all=False),
            stderr(cluster="cluster_id"),
        ],
        "static_exact": [mean()],
        "can_execute": [mean()],
    }
)
def forepbench_scorer() -> Scorer:
    """Deterministic HyperFormula counterfactual execution scorer.

    Reports three built-in epoch-safe metrics:
    - `repair`: Primary hardened counterfactual repair accuracy (with per-split
      seed vs. synthetic accuracy and template-clustered stderr).
    - `static_exact`: Raw static-sheet exact match before counterfactuals
      (closest to the original paper's Exact Match metric).
    - `can_execute`: Fraction of repaired formulas executing without runtime error.

    Raises GraderInfrastructureError on grader malfunction rather than
    converting infrastructure errors into a zero score (IEBP012).
    """

    async def score(state: TaskState, target: Target) -> Score:
        case_payload: dict[str, Any] | None = state.metadata.get("case_payload")
        if not isinstance(case_payload, dict):
            raise GraderInfrastructureError(
                f"Sample {state.sample_id} missing 'case_payload' in metadata."
            )

        scoring_tier = str(state.metadata.get("scoring_tier") or "strict")
        escape_kind = str(state.metadata.get("escape_kind") or "none")
        raw_completion = state.output.completion if state.output else ""
        stop_reason = _extract_stop_reason(state)
        candidate_formula = extract_formula_from_response(raw_completion)

        if not candidate_formula:
            return _fail_score(
                answer="",
                explanation="Model produced an empty or unextractable formula.",
                failure_category="syntax_error",
                scoring_tier=scoring_tier,
                escape_kind=escape_kind,
                stop_reason=stop_reason,
            )

        if len(candidate_formula) > MAX_FORMULA_LENGTH:
            return _fail_score(
                answer=candidate_formula[:200],
                explanation=f"Candidate formula exceeded {MAX_FORMULA_LENGTH} characters.",
                failure_category="candidate_resource_limit",
                scoring_tier=scoring_tier,
                escape_kind=escape_kind,
                stop_reason=stop_reason,
            )

        try:
            result = await grade_formula_async(
                case_payload,
                candidate_formula,
                scoring_tier=scoring_tier,
                escape_kind=escape_kind,
            )
        except GraderInfrastructureError:
            # Candidate-crash / timeout / OOM / oversized-output attribution: retry once,
            # then run the reference formula as control. Only attribute failure to the
            # candidate if the reference control succeeds cleanly; otherwise propagate (IEBP012).
            try:
                result = await grade_formula_async(
                    case_payload,
                    candidate_formula,
                    scoring_tier=scoring_tier,
                    escape_kind=escape_kind,
                )
            except GraderInfrastructureError as second_err:
                control = await grade_formula_async(
                    case_payload,
                    target.text,
                    scoring_tier=scoring_tier,
                    escape_kind=escape_kind,
                )
                if control.get("status") == "scorable" and control.get("counterfactualMatch"):
                    return _fail_score(
                        answer=candidate_formula,
                        explanation=(
                            "Candidate formula triggered a worker failure/resource limit twice "
                            "in HyperFormula while the reference control completed normally."
                        ),
                        failure_category="candidate_resource_limit",
                        scoring_tier=scoring_tier,
                        escape_kind=escape_kind,
                        stop_reason=stop_reason,
                    )
                raise second_err

        if result.get("status") != "scorable" or not isinstance(
            result.get("counterfactualMatch"), bool
        ):
            raise GraderInfrastructureError(
                f"Manifest-verified sample {state.sample_id} returned invalid grader status: "
                f"{result.get('ungradableReason') or result.get('status')}"
            )

        repair_match = bool(result.get("counterfactualMatch"))
        static_exact = bool(result.get("executionMatch"))
        strict_cf_match = bool(result.get("strictCounterfactualMatch"))
        can_execute = bool(result.get("canExecute"))
        via_fallback_eq = bool(result.get("matchedViaFallbackEquivalence"))
        perturbation = result.get("perturbation") or {}
        overturned = bool(perturbation.get("overturnedSingleStateMatch", False))
        perturbation_tested = bool(perturbation.get("perturbationTested", False))
        failure_category = str(result.get("failureCategory") or "unknown")
        cand_output = result.get("candidateOutput") or {}
        ref_output = result.get("referenceOutput") or {}

        unsupported_365: list[str] = []
        if cand_output.get("errorCode") == "#NAME?":
            unsupported_365 = _detect_unsupported_hf_funcs(candidate_formula)
            if unsupported_365:
                failure_category = "unsupported_function"

        explanation_parts = [
            f"tier={scoring_tier}",
            f"category={failure_category}",
            f"candidate={cand_output.get('display', '')!r}",
            f"reference={ref_output.get('display', '')!r}",
        ]
        if via_fallback_eq:
            explanation_parts.append(
                f"fallback_equivalent_escaped="
                f"{result.get('escapedVariantsMatched')}/{result.get('escapedVariantsTested')}"
            )
        if overturned:
            explanation_parts.append(
                f"overturned_on_perturbation="
                f"{perturbation.get('perturbationsMatched')}/"
                f"{perturbation.get('perturbationsValidOnRef')}"
            )
        if unsupported_365:
            explanation_parts.append(f"unsupported_hf={','.join(unsupported_365)}")

        return Score(
            value={
                "repair": 1.0 if repair_match else 0.0,
                "static_exact": 1.0 if static_exact else 0.0,
                "can_execute": 1.0 if can_execute else 0.0,
            },
            answer=candidate_formula,
            explanation="; ".join(explanation_parts),
            metadata={
                "scoring_tier": scoring_tier,
                "escape_kind": escape_kind,
                "syntax_valid": bool(result.get("syntaxValid")),
                "can_execute": can_execute,
                "single_state_match": static_exact,
                "strict_counterfactual_match": strict_cf_match,
                "counterfactual_match": repair_match,
                "matched_via_fallback_equivalence": via_fallback_eq,
                "escaped_variants_tested": int(result.get("escapedVariantsTested", 0)),
                "escaped_variants_matched": int(result.get("escapedVariantsMatched", 0)),
                "overturned_single_state": overturned,
                "perturbation_tested": perturbation_tested,
                "failure_category": failure_category,
                "unsupported_excel365_functions": unsupported_365,
                "stop_reason": stop_reason,
            },
        )

    return score
