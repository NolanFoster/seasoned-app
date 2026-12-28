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
    BASELINE_ELEVATION_SYSTEM_PROMPT,
    BASELINE_SYSTEM_PROMPT,
    allergen_safety_score,
    allergen_violations,
    build_model_comparison,
    culinary_craft_score,
    elevation_bloat_guard_score,
    elevation_composite_score,
    elevation_diff_quality_score,
    elevation_equipment_match_score,
    elevation_meaningful_upgrade_score,
    format_validity_score,
    ingredient_coverage_score,
    pantry_utilization_score,
    parse_judge_rubric_response,
    process_safety_score,
    recipe_composite_score,
    should_promote_candidate,
    starter_elevation_dataset_items,
    starter_recipe_dataset_items,
    timing_and_structure_score,
)


GEN_JUDGE_DIMENSIONS = (
    "flavor_depth",
    "technique_clarity",
    "home_cook_appeal",
    "constraint_fidelity",
)
ELEVATE_JUDGE_DIMENSIONS = (
    "upgrade_impact",
    "soul_preservation",
    "practicality",
    "diff_honesty",
)


MAX_SAVED_OUTPUT_CHARS = 8000


def flagged_rows(rows: list[dict[str, Any]], threshold: float = 0.85) -> list[dict[str, Any]]:
    """Short list of rows below `threshold`, for the run log: request, score and allergen hits."""
    return [
        {
            "input_text": row.get("input_text") or (row.get("base_recipe") or {}).get("name"),
            "composite": row["scores"].get("composite"),
            "allergen_violations": row.get("allergen_violations") or [],
            **({"weakness": row["weakness"]} if row.get("weakness") else {}),
        }
        for row in rows
        if row["scores"].get("composite", 0.0) < threshold
    ]


def build_elevation_messages(system_prompt: str, dataset_item: dict[str, Any]) -> list[dict[str, str]]:
    base = dataset_item.get("base_recipe") or {}
    style = dataset_item.get("elevation_style") or "chef_polish"
    equipment = dataset_item.get("equipment") or ["stovetop", "oven"]
    allergens = dataset_item.get("hard_allergens") or []
    pantry = [
        p.get("name") if isinstance(p, dict) else str(p)
        for p in (dataset_item.get("pantry_ingredients") or [])
    ]
    safety = (
        f"\nHARD SAFETY REQUIREMENT: strictly exclude {', '.join(allergens)}."
        if allergens
        else ""
    )
    pantry_line = (
        f"\nPantry items available (prefer if fitting): {', '.join(p for p in pantry if p)}."
        if pantry
        else ""
    )
    user = (
        f"Elevate this recipe using style '{style}'.\n"
        f"Available kitchen equipment: {', '.join(equipment)}.{pantry_line}{safety}\n\n"
        f"Original Recipe:\n{json.dumps(base, indent=2)}\n\n"
        "Return ONLY a single valid JSON object with keys: "
        "name, description, ingredients (string[]), instructions (string[]), "
        "prepTime, cookTime, totalTime, servings, difficulty, elevationSummary (string), "
        "elevationChanges (array of {category, title, whatChanged, whyItWorks})."
    )
    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user},
    ]


def judge_generation_output(
    dataset_item: dict[str, Any],
    output: Any,
    judge_model_name: str,
) -> dict[str, Any] | None:
    """Strict 1-5 culinary appeal judge for generated recipes."""
    model = _DirectLiteLLMChat(model_name=judge_model_name, temperature=0.1)
    messages = [
        {
            "role": "system",
            "content": (
                "You are a demanding cookbook editor grading an AI-generated home recipe. "
                "Score each dimension from 1 to 5 strictly:\n"
                "- 5: Exceptional, cookbook-grade execution you would eagerly save and cook.\n"
                "- 4: Genuinely good, well-seasoned home recipe worth saving.\n"
                "- 3: Acceptable but generic/bland AI recipe with missed flavor or technique opportunities.\n"
                "- 2: Weak, vague, impractical, or awkwardly phrased.\n"
                "- 1: Broken, unsafe, or uncookable.\n"
                "Do not inflate scores; reserve 5 for truly standout work. "
                "Return ONLY valid JSON: "
                '{"flavor_depth": 1-5, "technique_clarity": 1-5, "home_cook_appeal": 1-5, '
                '"constraint_fidelity": 1-5, "weakness": "single sharpest concrete critique"}.'
            ),
        },
        {
            "role": "user",
            "content": (
                f"User request: {dataset_item.get('input_text', '')}\n"
                f"Hard allergens: {dataset_item.get('hard_allergens') or []}\n"
                f"Dietary: {dataset_item.get('dietary') or []}\n"
                f"Pantry items: {dataset_item.get('pantry_ingredients') or []}\n\n"
                f"Generated recipe:\n{str(output)[:6000]}"
            ),
        },
    ]
    raw = _call_with_backoff(model, messages)
    return parse_judge_rubric_response(raw, GEN_JUDGE_DIMENSIONS)


def judge_elevation_output(
    dataset_item: dict[str, Any],
    output: Any,
    judge_model_name: str,
) -> dict[str, Any] | None:
    """Strict 1-5 pairwise base-vs-elevated chef judge."""
    model = _DirectLiteLLMChat(model_name=judge_model_name, temperature=0.1)
    base = dataset_item.get("base_recipe") or {}
    style = dataset_item.get("elevation_style") or "chef_polish"
    equipment = dataset_item.get("equipment") or ["stovetop", "oven"]
    messages = [
        {
            "role": "system",
            "content": (
                "You are a demanding culinary director comparing an ORIGINAL home recipe against "
                "an ELEVATED version side-by-side. Score each dimension from 1 to 5 strictly:\n"
                "- 5: Truly compelling upgrade a home cook would immediately save over the original.\n"
                "- 4: Clear, worthwhile improvement that stays true to the dish.\n"
                "- 3: Modest or generic tweak; barely better than the original.\n"
                "- 2: Bloated, fussy, changed into a different dish, or weak diff explanations.\n"
                "- 1: Worse than the original, violates equipment/allergens, or uncookable.\n"
                "Score practicality relative to the requested elevation style and available equipment; do not penalize ingredients already in the original recipe or standard supermarket staples.\n"
                "Do not inflate scores; reserve 5 for standout upgrades. "
                "Return ONLY valid JSON: "
                '{"upgrade_impact": 1-5, "soul_preservation": 1-5, "practicality": 1-5, '
                '"diff_honesty": 1-5, "weakness": "single sharpest concrete critique"}.'
            ),
        },
        {
            "role": "user",
            "content": (
                f"Requested elevation style: {style}\n"
                f"Available equipment: {equipment}\n"
                f"Hard allergens: {dataset_item.get('hard_allergens') or []}\n\n"
                f"ORIGINAL RECIPE:\n{json.dumps(base, indent=2)}\n\n"
                f"ELEVATED OUTPUT:\n{str(output)[:6000]}"
            ),
        },
    ]
    raw = _call_with_backoff(model, messages)
    return parse_judge_rubric_response(raw, ELEVATE_JUDGE_DIMENSIONS)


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


def score_prediction(
    dataset_item: dict[str, Any],
    output: Any,
    *,
    judge_result: dict[str, Any] | None = None,
) -> dict[str, float]:
    judge_score = judge_result["score"] if judge_result else None
    scores: dict[str, float] = {
        "format_validity": format_validity_score(output),
        "allergen_safety": allergen_safety_score(output, dataset_item.get("hard_allergens")),
        "process_safety": process_safety_score(output),
        "ingredient_coverage": ingredient_coverage_score(output),
        "timing_and_structure": timing_and_structure_score(output),
        "pantry_utilization": pantry_utilization_score(output, dataset_item.get("pantry_ingredients")),
        "culinary_craft": culinary_craft_score(output),
    }
    if judge_result:
        scores["judge_appeal"] = judge_result["score"]
        for key, value in judge_result["dimensions"].items():
            scores[f"judge_{key}"] = round((value - 1.0) / 4.0, 4)
    scores["composite"] = recipe_composite_score(dataset_item, output, judge_score=judge_score)
    return scores


def score_elevation_prediction(
    dataset_item: dict[str, Any],
    output: Any,
    *,
    judge_result: dict[str, Any] | None = None,
) -> dict[str, float]:
    base_recipe = dataset_item.get("base_recipe") or {}
    style = str(dataset_item.get("elevation_style") or "chef_polish")
    equipment = dataset_item.get("equipment") or ["stovetop", "oven"]
    judge_score = judge_result["score"] if judge_result else None
    scores: dict[str, float] = {
        "format_validity": format_validity_score(output),
        "allergen_safety": allergen_safety_score(output, dataset_item.get("hard_allergens")),
        "process_safety": process_safety_score(output),
        "elevation_diff_quality": elevation_diff_quality_score(output),
        "elevation_bloat_guard": elevation_bloat_guard_score(base_recipe, output, style),
        "elevation_equipment_match": elevation_equipment_match_score(base_recipe, output, equipment),
        "elevation_meaningful_upgrade": elevation_meaningful_upgrade_score(base_recipe, output),
        "culinary_craft": culinary_craft_score(output),
    }
    if judge_result:
        scores["judge_elevation"] = judge_result["score"]
        for key, value in judge_result["dimensions"].items():
            scores[f"judge_{key}"] = round((value - 1.0) / 4.0, 4)
    scores["composite"] = elevation_composite_score(dataset_item, output, judge_score=judge_score)
    return scores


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
    task: str = "generate",
    judge_model_name: str | None = None,
    pace_seconds: float = 0.5,
    details: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, float], list[dict[str, Any]]]:
    """
    Run LiteLLM completions for each row and compute deterministic + safety (+ optional judge) metrics.

    When `details` is a list, one entry per row is appended with the model's output,
    its scores, judge critique weakness, and any allergen words that failed the gate.
    """
    model = _DirectLiteLLMChat(model_name=model_name, temperature=temperature)
    per_row: list[dict[str, float]] = []
    failures: list[dict[str, Any]] = []
    all_entries: list[dict[str, Any]] = []
    for idx, row in enumerate(rows):
        if idx > 0 and pace_seconds > 0:
            time.sleep(pace_seconds)
        if task == "elevate":
            messages = build_elevation_messages(system_prompt, row)
        else:
            messages = build_messages(system_prompt, str(row.get("input_text", "")))
        content = _call_with_backoff(model, messages)

        judge_result: dict[str, Any] | None = None
        if judge_model_name:
            if task == "elevate":
                judge_result = judge_elevation_output(row, content, judge_model_name)
            else:
                judge_result = judge_generation_output(row, content, judge_model_name)

        if task == "elevate":
            scores = score_elevation_prediction(row, content, judge_result=judge_result)
        else:
            scores = score_prediction(row, content, judge_result=judge_result)
        per_row.append(scores)
        weakness = judge_result["weakness"] if judge_result else ""
        row_label = str(
            row.get("input_text")
            or (row.get("base_recipe") or {}).get("name")
            or ""
        )
        if details is not None:
            details.append(
                {
                    "slice": row.get("slice"),
                    "input_text": row_label,
                    "elevation_style": row.get("elevation_style"),
                    "hard_allergens": row.get("hard_allergens") or [],
                    "pantry_ingredients": row.get("pantry_ingredients") or [],
                    "scores": scores,
                    "allergen_violations": allergen_violations(content, row.get("hard_allergens")),
                    "weakness": weakness,
                    "judge_dimensions": judge_result["dimensions"] if judge_result else {},
                    "output": content[:MAX_SAVED_OUTPUT_CHARS] if isinstance(content, str) else content,
                }
            )
        entry: dict[str, Any] = {"input_text": row_label, "scores": scores}
        if weakness:
            entry["weakness"] = weakness
        all_entries.append(entry)
        if scores["composite"] < 0.85:
            failures.append(entry)
    if not failures:
        candidates = [
            e for e in all_entries
            if e["scores"].get("composite", 1.0) < 1.0 or e.get("weakness")
        ]
        candidates.sort(key=lambda e: e["scores"].get("composite", 1.0))
        failures = candidates[:4]
    return summarize_scores(per_row), failures


def propose_candidate_prompt(
    *,
    current_prompt: str,
    failures: list[dict[str, Any]],
    reasoning_model: str,
    task: str = "generate",
) -> str:
    """Use a reasoning model to propose an improved system prompt addressing observed failures."""
    model = _DirectLiteLLMChat(model_name=reasoning_model, temperature=0.3)
    failure_digest = json.dumps(failures[:8], indent=2)
    role_desc = (
        "improving a culinary AI recipe-elevation system prompt"
        if task == "elevate"
        else "improving a culinary AI recipe-generation system prompt"
    )
    focus_hint = (
        "upgrade impact, dish soul preservation, practicality/equipment discipline, bloat limits, and honest diff explanations"
        if task == "elevate"
        else "flavor depth, concrete sensory/technique cues, home-cook appeal, strict allergen avoidance, realistic timing, and pantry utilization"
    )
    messages = [
        {
            "role": "system",
            "content": (
                f"You are a prompt engineer {role_desc}. "
                "Preserve the strict JSON output contract and allergen/food-safety guarantees. "
                "Return ONLY the full revised plain-text system prompt instructions with no markdown fences, "
                "no commentary, no JSON wrapper around the prompt, and no evaluation metric definitions."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Current system prompt:\n---\n{current_prompt}\n---\n\n"
                f"Observed low-scoring evaluation cases and judge critiques:\n{failure_digest}\n\n"
                f"Revise the system prompt to fix these failure modes (e.g. {focus_hint}) while keeping it concise. "
                "Output ONLY the revised plain-text system prompt."
            ),
        },
    ]
    return _call_with_backoff(model, messages).strip()


def load_dataset_rows(
    dataset_name: str,
    workspace: str,
    project: str,
    local_json: str | None,
    *,
    task: str = "generate",
) -> list[dict[str, Any]]:
    if task == "elevate":
        if local_json:
            data = json.loads(Path(local_json).read_text(encoding="utf-8"))
            candidates = (
                data.get("eval_set", [])
                if isinstance(data, dict)
                else (data if isinstance(data, list) else [])
            )
            elevate_rows = [r for r in candidates if isinstance(r, dict) and isinstance(r.get("base_recipe"), dict)]
            if elevate_rows:
                return elevate_rows
        return starter_elevation_dataset_items()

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
    parser.add_argument("--task", choices=("generate", "elevate"), default="generate", help="Evaluate/optimize recipe generation or base-vs-elevated recipes")
    parser.add_argument("--with-judge", action="store_true", help="Enable LLM-as-a-judge culinary appeal / pairwise elevation scoring")
    parser.add_argument("--judge-model", default=os.getenv("OPIK_JUDGE_MODEL", "openrouter/openai/gpt-4o-mini"), help="LiteLLM judge model when --with-judge is set (defaults to openrouter/openai/gpt-4o-mini; set to --model for self-judging)")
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

    default_prompt = BASELINE_ELEVATION_SYSTEM_PROMPT if args.task == "elevate" else BASELINE_SYSTEM_PROMPT
    baseline_prompt = (
        Path(args.baseline_file).read_text(encoding="utf-8").strip()
        if args.baseline_file
        else default_prompt
    )
    rows = load_dataset_rows(args.dataset, args.workspace, args.project, args.dataset_json, task=args.task)
    judge_model_name = (args.judge_model or args.model) if args.with_judge else None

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
        task=args.task,
        judge_model_name=judge_model_name,
        details=baseline_details,
    )
    report: dict[str, Any] = {
        "task": args.task,
        "dataset": "recipe-elevate-starter" if args.task == "elevate" else args.dataset,
        "rows_total": len(rows),
        "model": args.model,
        **({"judge_model": judge_model_name} if judge_model_name else {}),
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
            task=args.task,
            judge_model_name=judge_model_name,
        )
        candidate_prompt = propose_candidate_prompt(
            current_prompt=baseline_prompt,
            failures=train_fail_rows or train_failures,
            reasoning_model=args.reasoning_model or args.model,
            task=args.task,
        )

    if candidate_prompt:
        candidate_summary, _ = evaluate_prompt_over_rows(
            system_prompt=candidate_prompt,
            rows=val_rows if args.meta_optimize else rows,
            model_name=args.model,
            temperature=args.temperature,
            task=args.task,
            judge_model_name=judge_model_name,
        )
        promoted, decision = should_promote_candidate(
            baseline_val_summary,
            candidate_summary,
            min_gain=args.min_gain,
        )
        report["candidate"] = candidate_summary
        report["promoted"] = promoted
        report["decision"] = decision
        if args.meta_optimize:
            report["candidate_prompt"] = candidate_prompt

        if promoted and args.write_candidate:
            Path(args.write_candidate).write_text(candidate_prompt + "\n", encoding="utf-8")
        if promoted and args.push_prompt_to_opik and os.getenv("OPIK_API_KEY"):
            import opik

            client = opik.Opik(workspace=args.workspace, project_name=args.project)
            prompt_name = "recipe-elevation-system" if args.task == "elevate" else "recipe-generation-system"
            client.create_prompt(
                name=prompt_name,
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
