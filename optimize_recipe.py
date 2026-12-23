"""Run Opik prompt evaluation and optimization for recipe generation.

Mirrors optimize.py (grocery lists) for Seasoned's recipe-generation pipeline:
  - Evaluates baseline or candidate system prompts on the Opik `recipe-gen-eval-v1` dataset
    (auto-seeding starter rows when empty).
  - Enforces hard deterministic safety gates (allergen_safety = 1.0, process_safety = 1.0)
    plus format validity, ingredient-to-step coverage, timing/structure, and pantry utilization.
  - Supports `--meta-optimize` (critique-and-revise or Opik MetaPromptOptimizer) with held-out
    validation and an automated promotion gate (`should_promote_candidate`).

Environment variables:
  OPIK_API_KEY               Required for Opik dataset/experiment logging.
  OPIK_WORKSPACE             Optional, defaults to "recipe-generation".
  OPIK_RECIPE_DATASET        Optional, defaults to "recipe-gen-eval-v1".
  OPIK_RECIPE_MODEL          Optional LiteLLM model (default: "openrouter/meta-llama/llama-3.3-70b-instruct").
  OPIK_META_REASONING_MODEL  Optional model for candidate prompt synthesis (defaults to eval model).
  OPIK_COMPARE_MODEL         Optional second model; when set, runs a model-vs-model comparison
                             (same prompt, same rows) instead of a prompt evaluation.
  OPENROUTER_API_KEY         Required when using an "openrouter/" model.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent
SCRIPTS_DIR = REPO_ROOT / "recipe-generation-worker" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from recipe_opik_helpers import (  # noqa: E402
    BASELINE_SYSTEM_PROMPT,
    allergen_safety_score,
    allergen_violations,
    build_model_comparison,
    format_validity_score,
    ingredient_coverage_score,
    pantry_utilization_score,
    process_safety_score,
    recipe_composite_score,
    should_promote_candidate,
    starter_recipe_dataset_items,
    timing_and_structure_score,
)


MAX_SAVED_OUTPUT_CHARS = 8000


def flagged_rows(rows: list[dict[str, Any]], threshold: float = 0.85) -> list[dict[str, Any]]:
    """Short list of rows below `threshold`, for the run log: request, score and allergen hits."""
    return [
        {
            "input_text": row.get("input_text"),
            "composite": row["scores"].get("composite"),
            "allergen_violations": row.get("allergen_violations") or [],
        }
        for row in rows
        if row["scores"].get("composite", 0.0) < threshold
    ]


def build_messages(system_prompt: str, input_text: str) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": system_prompt},
        {
            "role": "user",
            "content": (
                f"{input_text}\n\n"
                "Return ONLY a single valid JSON object with keys: "
                "name, description, ingredients (string[]), instructions (string[]), "
                "prepTime, cookTime, totalTime, servings, difficulty."
            ),
        },
    ]


def score_prediction(dataset_item: dict[str, Any], output: Any) -> dict[str, float]:
    return {
        "format_validity": format_validity_score(output),
        "allergen_safety": allergen_safety_score(output, dataset_item.get("hard_allergens")),
        "process_safety": process_safety_score(output),
        "ingredient_coverage": ingredient_coverage_score(output),
        "timing_and_structure": timing_and_structure_score(output),
        "pantry_utilization": pantry_utilization_score(output, dataset_item.get("pantry_ingredients")),
        "composite": recipe_composite_score(dataset_item, output),
    }


def summarize_scores(rows: list[dict[str, float]]) -> dict[str, float]:
    if not rows:
        return {}
    keys = rows[0].keys()
    return {k: round(sum(r[k] for r in rows) / len(rows), 4) for k in keys}


def split_train_val(items: list[dict[str, Any]], val_ratio: float = 0.3) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if len(items) < 4:
        return items, items
    val_count = max(2, int(round(len(items) * val_ratio)))
    return items[:-val_count], items[-val_count:]


class _DirectLiteLLMChat:
    """Thin litellm wrapper that avoids Opik's auto-tracing LiteLLMChatModel callback."""

    def __init__(self, *, model_name: str, temperature: float) -> None:
        import litellm

        self._completion = litellm.completion
        self._model_name = model_name
        self._temperature = temperature

    def generate_provider_response(self, *, messages: list[dict[str, str]]) -> Any:
        return self._completion(
            model=self._model_name,
            messages=messages,
            temperature=self._temperature,
        )


def _call_with_backoff(model: Any, messages: list[dict[str, str]], max_attempts: int = 5) -> str:
    """Call LiteLLM with exponential backoff on transient 429 / upstream overload errors."""
    delay = 3.0
    for attempt in range(1, max_attempts + 1):
        try:
            raw = model.generate_provider_response(messages=messages)
            return (
                raw.choices[0].message.content
                if hasattr(raw, "choices") and raw.choices
                else str(raw)
            )
        except Exception as exc:
            msg = str(exc).lower()
            retryable = any(token in msg for token in ("429", "rate", "overload", "timeout", "502", "503", "504"))
            if not retryable or attempt == max_attempts:
                raise
            print(f"[retry {attempt}/{max_attempts - 1}] Transient provider error; sleeping {delay:.1f}s...", file=sys.stderr)
            time.sleep(delay)
            delay = min(delay * 2.0, 30.0)
    return ""


def evaluate_prompt_over_rows(
    *,
    system_prompt: str,
    rows: list[dict[str, Any]],
    model_name: str,
    temperature: float,
    pace_seconds: float = 0.5,
    details: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, float], list[dict[str, Any]]]:
    """
    Run LiteLLM completions for each row and compute deterministic + safety metrics.

    When `details` is a list, one entry per row is appended with the model's output,
    its scores and any allergen words that failed the gate, so failures can be read.
    """
    model = _DirectLiteLLMChat(model_name=model_name, temperature=temperature)
    per_row: list[dict[str, float]] = []
    failures: list[dict[str, Any]] = []
    for idx, row in enumerate(rows):
        if idx > 0 and pace_seconds > 0:
            time.sleep(pace_seconds)
        messages = build_messages(system_prompt, str(row.get("input_text", "")))
        content = _call_with_backoff(model, messages)
        scores = score_prediction(row, content)
        per_row.append(scores)
        if details is not None:
            details.append(
                {
                    "slice": row.get("slice"),
                    "input_text": row.get("input_text"),
                    "hard_allergens": row.get("hard_allergens") or [],
                    "pantry_ingredients": row.get("pantry_ingredients") or [],
                    "scores": scores,
                    "allergen_violations": allergen_violations(content, row.get("hard_allergens")),
                    "output": content[:MAX_SAVED_OUTPUT_CHARS] if isinstance(content, str) else content,
                }
            )
        if scores["composite"] < 0.85:
            failures.append({"input_text": row.get("input_text"), "scores": scores})
    return summarize_scores(per_row), failures


def propose_candidate_prompt(
    *,
    current_prompt: str,
    failures: list[dict[str, Any]],
    reasoning_model: str,
) -> str:
    """Use a reasoning model to propose an improved system prompt addressing observed failures."""
    model = _DirectLiteLLMChat(model_name=reasoning_model, temperature=0.3)
    failure_digest = json.dumps(failures[:8], indent=2)
    messages = [
        {
            "role": "system",
            "content": (
                "You are a prompt engineer improving a culinary AI recipe-generation system prompt. "
                "Preserve the strict JSON output contract and allergen/food-safety guarantees. "
                "Return ONLY the full revised system prompt text with no markdown fences or commentary."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Current system prompt:\n---\n{current_prompt}\n---\n\n"
                f"Observed low-scoring evaluation cases:\n{failure_digest}\n\n"
                "Revise the system prompt to fix these failure modes (e.g. ingredient-to-step coverage, "
                "strict allergen avoidance, realistic timing, pantry utilization) while keeping it concise."
            ),
        },
    ]
    return _call_with_backoff(model, messages).strip()


def load_dataset_rows(dataset_name: str, workspace: str, project: str, local_json: str | None) -> list[dict[str, Any]]:
    if local_json:
        data = json.loads(Path(local_json).read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("eval_set"), list):
            return data["eval_set"]
        if isinstance(data, list):
            return data
        return starter_recipe_dataset_items()

    import opik

    client = opik.Opik(workspace=workspace, project_name=project)
    ds = client.get_or_create_dataset(name=dataset_name)
    rows = list(ds.get_items())
    if not rows:
        seeds = starter_recipe_dataset_items()
        ds.insert(seeds)
        rows = seeds
    return rows


def run_model_comparison(args: argparse.Namespace, system_prompt: str, rows: list[dict[str, Any]]) -> int:
    """Score --model and --compare-model on identical rows and prompt; never promotes anything."""
    summaries: dict[str, dict[str, float]] = {}
    failure_counts: dict[str, int] = {}
    details: dict[str, list[dict[str, Any]]] = {}
    for model_name in (args.model, args.compare_model):
        details[model_name] = []
        summary, failures = evaluate_prompt_over_rows(
            system_prompt=system_prompt,
            rows=rows,
            model_name=model_name,
            temperature=args.temperature,
            details=details[model_name],
        )
        summaries[model_name] = summary
        failure_counts[model_name] = len(failures)

    comparison = build_model_comparison(
        args.model,
        summaries[args.model],
        args.compare_model,
        summaries[args.compare_model],
        min_gain=args.min_gain,
    )
    report: dict[str, Any] = {
        "mode": "model_comparison",
        "dataset": args.dataset,
        "rows_total": len(rows),
        "rows_below_0_85": failure_counts,
        **comparison,
        "flagged_rows": {model: flagged_rows(rows_out) for model, rows_out in details.items()},
    }
    print(json.dumps(report, indent=2))
    if args.summary_out:
        report["rows"] = details
        Path(args.summary_out).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate and optimize Seasoned recipe-generation prompts with Opik.")
    parser.add_argument("--dataset", default=os.getenv("OPIK_RECIPE_DATASET", "recipe-gen-eval-v1"))
    parser.add_argument("--workspace", default=os.getenv("OPIK_WORKSPACE", "recipe-generation"))
    parser.add_argument("--project", default=os.getenv("OPIK_PROJECT_NAME", os.getenv("OPIK_PROJECT", "recipe-generation")))
    parser.add_argument("--model", default=os.getenv("OPIK_RECIPE_MODEL", "openrouter/meta-llama/llama-3.3-70b-instruct"))
    parser.add_argument("--reasoning-model", default=os.getenv("OPIK_META_REASONING_MODEL", ""))
    parser.add_argument(
        "--compare-model",
        default=os.getenv("OPIK_COMPARE_MODEL", ""),
        help="Evaluate this model against --model with the same prompt and rows, and report whether to upgrade",
    )
    parser.add_argument("--temperature", type=float, default=0.2)
    parser.add_argument("--dataset-json", help="Optional local harvested JSON file instead of querying Opik")
    parser.add_argument("--baseline-file", help="Path to baseline system prompt text")
    parser.add_argument("--candidate-file", help="Path to candidate system prompt text to compare against baseline")
    parser.add_argument("--meta-optimize", action="store_true", help="Synthesize a candidate prompt from train failures and test on held-out split")
    parser.add_argument("--min-gain", type=float, default=0.02, help="Minimum composite gain required for promotion")
    parser.add_argument("--gate-min-score", type=float, default=0.0, help="Fail with exit code 1 if evaluated score is below this floor")
    parser.add_argument("--write-candidate", help="Write winning candidate prompt text to this path")
    parser.add_argument("--push-prompt-to-opik", action="store_true", help="Push winning candidate prompt to Opik Prompt Library")
    parser.add_argument("--summary-out", help="Write JSON evaluation summary to this path")
    args = parser.parse_args()

    os.environ["OPIK_WORKSPACE"] = args.workspace
    os.environ["OPIK_PROJECT_NAME"] = args.project

    baseline_prompt = (
        Path(args.baseline_file).read_text(encoding="utf-8").strip()
        if args.baseline_file
        else BASELINE_SYSTEM_PROMPT
    )
    rows = load_dataset_rows(args.dataset, args.workspace, args.project, args.dataset_json)

    if args.compare_model:
        if args.meta_optimize or args.candidate_file:
            parser.error("--compare-model cannot be combined with --meta-optimize or --candidate-file")
        return run_model_comparison(args, baseline_prompt, rows)

    train_rows, val_rows = split_train_val(rows)

    baseline_details: list[dict[str, Any]] = []
    baseline_val_summary, train_failures = evaluate_prompt_over_rows(
        system_prompt=baseline_prompt,
        rows=val_rows if args.meta_optimize else rows,
        model_name=args.model,
        temperature=args.temperature,
        details=baseline_details,
    )
    report: dict[str, Any] = {
        "dataset": args.dataset,
        "rows_total": len(rows),
        "model": args.model,
        "baseline": baseline_val_summary,
        "promoted": False,
        "decision": "Baseline evaluation only",
        "flagged_rows": flagged_rows(baseline_details),
    }

    candidate_prompt: str | None = None
    if args.candidate_file:
        candidate_prompt = Path(args.candidate_file).read_text(encoding="utf-8").strip()
    elif args.meta_optimize:
        _, train_fail_rows = evaluate_prompt_over_rows(
            system_prompt=baseline_prompt,
            rows=train_rows,
            model_name=args.model,
            temperature=args.temperature,
        )
        candidate_prompt = propose_candidate_prompt(
            current_prompt=baseline_prompt,
            failures=train_fail_rows or train_failures,
            reasoning_model=args.reasoning_model or args.model,
        )

    if candidate_prompt:
        candidate_summary, _ = evaluate_prompt_over_rows(
            system_prompt=candidate_prompt,
            rows=val_rows if args.meta_optimize else rows,
            model_name=args.model,
            temperature=args.temperature,
        )
        promoted, decision = should_promote_candidate(
            baseline_val_summary,
            candidate_summary,
            min_gain=args.min_gain,
        )
        report["candidate"] = candidate_summary
        report["promoted"] = promoted
        report["decision"] = decision

        if promoted and args.write_candidate:
            Path(args.write_candidate).write_text(candidate_prompt + "\n", encoding="utf-8")
        if promoted and args.push_prompt_to_opik and os.getenv("OPIK_API_KEY"):
            import opik

            client = opik.Opik(workspace=args.workspace, project_name=args.project)
            client.create_prompt(
                name="recipe-generation-system",
                prompt=candidate_prompt,
                metadata={
                    "baseline_composite": baseline_val_summary.get("composite"),
                    "candidate_composite": candidate_summary.get("composite"),
                    "model": args.model,
                },
            )

    print(json.dumps(report, indent=2))
    if args.summary_out:
        report["baseline_rows"] = baseline_details
        Path(args.summary_out).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    active_summary = report.get("candidate") if report["promoted"] else baseline_val_summary
    if args.gate_min_score > 0:
        if (
            active_summary.get("allergen_safety", 0.0) < 1.0
            or active_summary.get("process_safety", 0.0) < 1.0
            or active_summary.get("composite", 0.0) < args.gate_min_score
        ):
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
