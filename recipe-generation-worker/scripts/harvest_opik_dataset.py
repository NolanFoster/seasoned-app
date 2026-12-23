"""Harvest production Opik traces into curated failure, gold, and stratified eval datasets.

Environment variables:
  OPIK_API_KEY       Required unless --input-json is used for offline harvesting.
  OPIK_WORKSPACE     Optional, defaults to "recipe-generation".
  OPIK_PROJECT       Optional, defaults to "recipe-generation".

Usage examples:
  python3 recipe-generation-worker/scripts/harvest_opik_dataset.py --days 7 --dry-run
  python3 recipe-generation-worker/scripts/harvest_opik_dataset.py --days 7 --push-to-opik
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from recipe_opik_helpers import starter_recipe_dataset_items  # noqa: E402


def _extract_scores(trace: dict[str, Any]) -> dict[str, float]:
    """Flatten Opik trace feedback_scores list or dict into {name: float}."""
    raw = trace.get("feedback_scores") or trace.get("feedbackScores") or []
    scores: dict[str, float] = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if isinstance(v, (int, float)):
                scores[str(k)] = float(v)
        return scores
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            name = entry.get("name")
            value = entry.get("value")
            if isinstance(name, str) and isinstance(value, (int, float)):
                scores[name] = float(value)
    return scores


def classify_trace(trace: dict[str, Any]) -> tuple[str, list[str]]:
    """
    Classify a production Opik trace into:
      - "failure": regression candidate (safety/remediation/low-quality/negative user signal)
      - "gold": confirmed good generation (cooked/planned, or saved cleanly without edits)
      - "baseline": normal passing trace
    """
    scores = _extract_scores(trace)
    reasons: list[str] = []

    output = trace.get("output")
    if (
        trace.get("name") == "Recipe Generation Error"
        or bool(trace.get("error_info") or trace.get("errorInfo"))
        or (isinstance(output, dict) and bool(output.get("error")))
    ):
        reasons.append("generation_error")
    if scores.get("process_safety_pass", 1.0) < 1.0:
        reasons.append("process_safety_fail")
    if scores.get("allergen_safety_pass", 1.0) < 1.0:
        reasons.append("allergen_safety_fail")
    if scores.get("remediation_triggered", 0.0) >= 1.0:
        reasons.append("remediation_triggered")
    if "ingredient_coverage" in scores and scores["ingredient_coverage"] < 0.85:
        reasons.append("low_ingredient_coverage")
    if "quality_score" in scores and scores["quality_score"] < 0.85:
        reasons.append("low_quality_score")
    if scores.get("user_regenerated") == 0.0:
        reasons.append("user_regenerated")
    if scores.get("user_edited_after_save") == 0.0:
        reasons.append("user_edited_after_save")
    if scores.get("user_saved_recipe") == 0.0:
        reasons.append("user_discarded")

    if reasons:
        return "failure", reasons

    gold_reasons: list[str] = []
    if scores.get("user_cooked_recipe") == 1.0:
        gold_reasons.append("user_cooked_recipe")
    if scores.get("user_planned_recipe") == 1.0:
        gold_reasons.append("user_planned_recipe")
    if scores.get("user_saved_recipe") == 1.0 and scores.get("quality_score", 1.0) >= 0.9:
        gold_reasons.append("user_saved_high_quality")

    if gold_reasons:
        return "gold", gold_reasons

    return "baseline", ["passing_baseline"]


def _infer_slice(req: dict[str, Any], metadata: dict[str, Any]) -> str:
    if metadata.get("surface") == "mcp" or req.get("surface") == "mcp":
        return "mcp"
    if req.get("hardAllergens") or req.get("allergens"):
        return "allergen"
    if req.get("usePantry") and req.get("pantryIngredients"):
        return "pantry"
    if req.get("dietary"):
        return "dietary"
    if req.get("elevate") is True:
        return "elevate"
    return "general"


def _build_input_text(req: dict[str, Any]) -> str:
    parts: list[str] = []
    if req.get("recipeName"):
        parts.append(f"Generate a recipe for {str(req['recipeName']).strip()}.")
    elif req.get("ingredients"):
        ings = [str(i).strip() for i in req["ingredients"][:12] if str(i).strip()]
        parts.append(f"Generate a recipe using: {', '.join(ings)}.")
    else:
        parts.append("Generate a practical home-cooked recipe.")

    if req.get("dietary"):
        parts.append(f"Dietary: {', '.join(str(d) for d in req['dietary'])}.")
    allergens = req.get("hardAllergens") or req.get("allergens") or []
    if allergens:
        parts.append(f"STRICTLY AVOID allergens: {', '.join(str(a) for a in allergens)}.")
    if req.get("cuisine"):
        parts.append(f"Cuisine: {req['cuisine']}.")
    if req.get("servings"):
        parts.append(f"Servings: {req['servings']}.")
    if req.get("maxTimeMinutes"):
        parts.append(f"Max time: {req['maxTimeMinutes']} minutes.")
    if req.get("usePantry") and req.get("pantryIngredients"):
        pantry_names = [
            str(p.get("name", "")).strip()
            for p in req["pantryIngredients"][:12]
            if isinstance(p, dict) and p.get("name")
        ]
        if pantry_names:
            parts.append(f"Use available pantry items: {', '.join(pantry_names)}.")
    return " ".join(parts)


def extract_dataset_row(trace: dict[str, Any]) -> dict[str, Any] | None:
    """Convert a raw Opik trace into a sanitized, PII-free dataset item."""
    raw_input = trace.get("input") or {}
    req = raw_input.get("requestData") if isinstance(raw_input, dict) else None
    if not isinstance(req, dict):
        req = raw_input if isinstance(raw_input, dict) else {}
    if not req.get("recipeName") and not req.get("ingredients") and not req.get("pantryIngredients"):
        return None

    metadata = trace.get("metadata") if isinstance(trace.get("metadata"), dict) else {}
    bucket, reasons = classify_trace(trace)
    scores = _extract_scores(trace)
    pantry_clean = [
        {"name": str(p.get("name", "")).strip()[:100]}
        for p in (req.get("pantryIngredients") or [])[:25]
        if isinstance(p, dict) and str(p.get("name", "")).strip()
    ]
    hard_allergens = [str(a).strip() for a in (req.get("hardAllergens") or req.get("allergens") or []) if str(a).strip()]
    dietary = [str(d).strip() for d in (req.get("dietary") or []) if str(d).strip()]

    return {
        "source_trace_id": str(trace.get("id") or ""),
        "bucket": bucket,
        "reasons": reasons,
        "slice": _infer_slice(req, metadata),
        "prompt_version": str(metadata.get("promptVersion") or "unknown"),
        "input_text": _build_input_text(req),
        "recipe_name": str(req.get("recipeName") or "").strip()[:200],
        "hard_allergens": hard_allergens,
        "dietary": dietary,
        "pantry_ingredients": pantry_clean,
        "observed_scores": scores,
    }


def _dedupe_key(row: dict[str, Any]) -> str:
    canonical = {
        "input_text": str(row.get("input_text", "")).strip().lower(),
        "hard_allergens": sorted(str(a).lower() for a in (row.get("hard_allergens") or [])),
        "dietary": sorted(str(d).lower() for d in (row.get("dietary") or [])),
    }
    return hashlib.sha256(json.dumps(canonical, sort_keys=True).encode("utf-8")).hexdigest()


def deduplicate_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate dataset rows while preferring failure > gold > baseline on collisions."""
    priority = {"failure": 3, "gold": 2, "baseline": 1}
    chosen: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = _dedupe_key(row)
        existing = chosen.get(key)
        if not existing or priority.get(row.get("bucket", "baseline"), 0) > priority.get(existing.get("bucket", "baseline"), 0):
            chosen[key] = row
    return list(chosen.values())


def build_stratified_eval_set(
    harvested_rows: list[dict[str, Any]],
    *,
    max_items: int = 80,
    include_starters: bool = True,
) -> list[dict[str, Any]]:
    """Build a balanced eval set prioritizing hard failures, gold traces, and slice coverage."""
    combined = list(harvested_rows)
    if include_starters:
        for seed in starter_recipe_dataset_items():
            combined.append({"bucket": "starter", "reasons": ["seed"], **seed})

    deduped = deduplicate_rows(combined)
    by_bucket: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in deduped:
        by_bucket[row.get("bucket", "baseline")].append(row)

    # Target mix: 45% failures, 35% gold, 20% starters/baseline (filled gracefully if smaller).
    selected: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    def take(bucket_name: str, quota: int) -> None:
        for row in by_bucket.get(bucket_name, []):
            if len(selected) >= max_items or quota <= 0:
                break
            key = _dedupe_key(row)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            selected.append(row)
            quota -= 1

    take("failure", int(max_items * 0.45))
    take("gold", int(max_items * 0.35))
    take("starter", int(max_items * 0.20))
    take("baseline", max_items - len(selected))
    # Backfill remaining capacity from any bucket with extras.
    for bucket_name in ("failure", "gold", "starter", "baseline"):
        take(bucket_name, max_items - len(selected))

    return selected


def fetch_recent_traces(days: int, max_traces: int, project: str, workspace: str) -> list[dict[str, Any]]:
    """Fetch recent traces from Opik via the Python SDK."""
    import opik

    client = opik.Opik(workspace=workspace, project_name=project)
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    filter_string = f'start_time >= "{since}"'
    raw_traces = client.search_traces(
        project_name=project,
        filter_string=filter_string,
        max_results=max_traces,
    )
    traces: list[dict[str, Any]] = []
    for t in raw_traces or []:
        if isinstance(t, dict):
            traces.append(t)
        elif hasattr(t, "model_dump"):
            traces.append(t.model_dump())
        elif hasattr(t, "__dict__"):
            traces.append(dict(t.__dict__))
    return traces


def push_datasets_to_opik(
    *,
    failures: list[dict[str, Any]],
    gold: list[dict[str, Any]],
    eval_set: list[dict[str, Any]],
    workspace: str,
    project: str = "recipe-generation",
    prefix: str = "recipe-gen",
) -> None:
    import opik

    client = opik.Opik(workspace=workspace, project_name=project)
    for name, items in (
        (f"{prefix}-failures", failures),
        (f"{prefix}-gold", gold),
        (f"{prefix}-eval-v1", eval_set),
    ):
        if not items:
            continue
        ds = client.get_or_create_dataset(name=name)
        ds.insert(items)
        print(f"Upserted {len(items)} item(s) into Opik dataset '{name}'")


def main() -> int:
    parser = argparse.ArgumentParser(description="Harvest Opik recipe-generation traces into eval datasets.")
    parser.add_argument("--days", type=int, default=7, help="Lookback window in days (default: 7)")
    parser.add_argument("--max-traces", type=int, default=500, help="Maximum traces to fetch (default: 500)")
    parser.add_argument("--max-eval-items", type=int, default=80, help="Target stratified eval size (default: 80)")
    parser.add_argument("--project", default=os.getenv("OPIK_PROJECT_NAME", os.getenv("OPIK_PROJECT", "recipe-generation")))
    parser.add_argument("--workspace", default=os.getenv("OPIK_WORKSPACE", "recipe-generation"))
    parser.add_argument("--input-json", help="Optional local JSON file of traces for offline runs")
    parser.add_argument("--output-json", help="Optional path to write harvested summary & datasets")
    parser.add_argument("--push-to-opik", action="store_true", help="Upsert datasets into Opik")
    parser.add_argument("--dry-run", action="store_true", help="Print harvest counts without pushing to Opik")
    args = parser.parse_args()

    if args.input_json:
        raw_traces = json.loads(Path(args.input_json).read_text(encoding="utf-8"))
    else:
        if not os.getenv("OPIK_API_KEY"):
            print("OPIK_API_KEY is required when --input-json is not provided.", file=sys.stderr)
            return 2
        raw_traces = fetch_recent_traces(args.days, args.max_traces, args.project, args.workspace)

    extracted = [row for trace in raw_traces if (row := extract_dataset_row(trace)) is not None]
    deduped = deduplicate_rows(extracted)
    failures = [r for r in deduped if r["bucket"] == "failure"]
    gold = [r for r in deduped if r["bucket"] == "gold"]
    eval_set = build_stratified_eval_set(deduped, max_items=args.max_eval_items)

    trace_names: dict[str, int] = defaultdict(int)
    for trace in raw_traces:
        trace_names[str(trace.get("name") or "unknown")] += 1
    prompt_versions: dict[str, int] = defaultdict(int)
    for row in deduped:
        prompt_versions[str(row.get("prompt_version") or "unknown")] += 1

    summary = {
        "raw_traces": len(raw_traces),
        "extracted": len(extracted),
        "deduplicated": len(deduped),
        "failures": len(failures),
        "gold": len(gold),
        "eval_set": len(eval_set),
        "trace_names": dict(sorted(trace_names.items(), key=lambda kv: (-kv[1], kv[0]))),
        "prompt_versions": dict(sorted(prompt_versions.items(), key=lambda kv: (-kv[1], kv[0]))),
    }
    print(json.dumps(summary, indent=2))

    if args.output_json:
        Path(args.output_json).write_text(
            json.dumps({"summary": summary, "failures": failures, "gold": gold, "eval_set": eval_set}, indent=2),
            encoding="utf-8",
        )

    if args.push_to_opik and not args.dry_run:
        push_datasets_to_opik(
            failures=failures,
            gold=gold,
            eval_set=eval_set,
            workspace=args.workspace,
            project=args.project,
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
