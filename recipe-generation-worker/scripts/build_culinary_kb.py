#!/usr/bin/env python3
"""
Build chunked Cloudflare D1 seed SQL files from Seasoned's curated culinary
knowledge modules and the open Apache-2.0 FlavorGraph food-science dataset.

Usage:
  python3 scripts/build_culinary_kb.py \
    --input-dir /path/to/flavorgraph_csvs \
    --output-dir /path/to/output_sql
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import subprocess
import urllib.request
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

FLAVORGRAPH_NODES_URL = (
    "https://raw.githubusercontent.com/lamypark/FlavorGraph/master/input/nodes_191120.csv"
)
FLAVORGRAPH_EDGES_URL = (
    "https://raw.githubusercontent.com/lamypark/FlavorGraph/master/input/edges_191120.csv"
)

NOISY_TOKEN_RE = re.compile(
    r"(?:\d|%|brand|mix|packet|canned|frozen|jar|bottle|instant|prepared|"
    r"condensed|cooking_spray|shortening|margarine|liquid_glucose|glucose|"
    r"biscuit|cracker|burrito|pizza_crust|tortilla|breakfast_cereal|"
    r"cake_mix|pie_crust|pudding|gelatin_dessert|jello|soda|cool_whip|"
    r"ketchup_packet|bouillon_cube)"
)

GENERIC_STOP_EXACT = frozenset({
    "water", "ice", "salt", "kosher_salt", "sea_salt", "table_salt",
    "sugar", "white_sugar", "granulated_sugar", "oil", "vegetable_oil",
    "canola_oil", "cooking_oil", "flour", "all_purpose_flour", "wheat_flour",
    "baking_powder", "baking_soda", "pepper", "black_pepper", "garlic", "onion",
    "butter", "olive_oil", "egg", "eggs", "milk",
})

ALLERGEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("milk", re.compile(
        r"\b(?:milk|dairy|buttermilk|butter|ghee|yogurt|yoghurt|cheese|cream|creme|"
        r"crème|whey|casein|lactose|curd|ricotta|mascarpone|parmesan|parmigiano|"
        r"pecorino|mozzarella|cheddar|brie|feta|cotija|burrata|tzatziki|kefir|"
        r"paneer|labneh|queso|sour_cream|half_and_half|ice_cream|custard|pesto|"
        r"hollandaise)\b",
        re.IGNORECASE,
    )),
    ("eggs", re.compile(
        r"\b(?:egg|eggs|egg_yolk|egg_white|albumin|ovalbumin|mayonnaise|"
        r"aioli|meringue|custard|hollandaise)\b",
        re.IGNORECASE,
    )),
    ("fish", re.compile(
        r"\b(?:anchov(?:y|ies)|salmon|tuna|cod|trout|halibut|bass|haddock|"
        r"pollock|sardine|sardines|mackerel|herring|tilapia|bluefish|snapper|"
        r"fish|caviar|roe|bonito|katsuobushi|dashi|worcestershire|"
        r"worcestershire_sauce|fish_sauce|nam_pla)\b",
        re.IGNORECASE,
    )),
    ("shellfish", re.compile(
        r"\b(?:shellfish|shrimp|prawn|prawns|crab|lobster|scallop|scallops|"
        r"clam|clams|mussel|mussels|oysters?(?!\s+mushrooms?)(?!_mushrooms?)|"
        r"crawfish|crayfish|langoustine|abalone|squid|calamari|octopus)\b",
        re.IGNORECASE,
    )),
    ("tree_nuts", re.compile(
        r"\b(?:almond|almonds|walnut|walnuts|pecan|pecans|hazelnut|hazelnuts|"
        r"pistachio|pistachios|cashew|cashews|pine_nut|pine_nuts|macadamia|"
        r"brazil_nut|(?<!water\s)(?<!water_)chestnuts?|marzipan|praline|"
        r"nougat|frangipane|gianduja|pesto|filbert|hickory_nut|nut_butter)\b",
        re.IGNORECASE,
    )),
    ("peanuts", re.compile(
        r"\b(?:peanut|peanuts|peanut_butter|peanut_oil|groundnut|groundnuts|"
        r"arachis|satay)\b",
        re.IGNORECASE,
    )),
    # Align hidden sauce sources with shared/allergen-graph.js
    # (soy sauce / teriyaki / hoisin contain wheat & soy; hoisin also sesame).
    ("wheat", re.compile(
        r"\b(?:wheat|gluten|flour|bread|breadcrumb|breadcrumbs|panko|"
        r"pangrattato|pasta|semolina|spaghetti|penne|rigatoni|noodle|noodles|"
        r"udon|ramen|soba|orzo|couscous|barley|farro|bulgur|spelt|malt|"
        r"farina|ravioli|gnocchi|seitan|crouton|croutons|cracker|bagel|"
        r"biscuit|flour_tortilla|phyllo|puff_pastry|soy_sauce|soy\s+sauce|"
        r"teriyaki|teriyaki_sauce|teriyaki\s+sauce|hoisin|hoisin_sauce|"
        r"hoisin\s+sauce|wonton|wontons|wonton_skin|wonton\s+skin|gyoza|"
        r"dumpling_wrapper|potsticker|egg_roll)\b",
        re.IGNORECASE,
    )),
    ("soy", re.compile(
        r"\b(?:soy|soya|soybean|soybeans|soy_sauce|soy\s+sauce|tamari|miso|"
        r"tofu|tempeh|edamame|lecithin|hoisin|hoisin_sauce|hoisin\s+sauce|"
        r"teriyaki|teriyaki_sauce|teriyaki\s+sauce|ponzu|shoyu|natto|yuba)\b",
        re.IGNORECASE,
    )),
    ("sesame", re.compile(
        r"\b(?:sesame|sesame_oil|sesame_seed|sesame_seeds|tahini|zaatar|"
        r"za'atar|gomasio|gomashio|benne|hoisin|hoisin_sauce|hoisin\s+sauce|"
        r"furikake)\b",
        re.IGNORECASE,
    )),
)


def detect_allergens(item_name: str) -> list[str]:
    """Return deterministically detected allergen tags for an ingredient string."""
    normalized = item_name.strip().lower().replace("_", " ")
    # Re-introduce underscores on space boundaries so patterns with \_ or \b both match
    spaced_and_under = f"{normalized} {item_name.strip().lower()}"
    found: list[str] = []
    for allergen, pattern in ALLERGEN_PATTERNS:
        if pattern.search(spaced_and_under):
            found.append(allergen)
    return found


def clean_ingredient_name(raw: str) -> str | None:
    """Normalize a FlavorGraph ingredient name, returning None if too noisy or too generic."""
    if not isinstance(raw, str):
        return None
    slug = raw.strip().lower()
    if not slug:
        return None
    if NOISY_TOKEN_RE.search(slug):
        return None
    if slug in GENERIC_STOP_EXACT:
        return None
    parts = [p for p in slug.split("_") if p and p.isalpha()]
    if not (1 <= len(parts) <= 3):
        return None
    # Skip overly short single-char artifacts
    if any(len(p) < 2 for p in parts):
        return None
    return " ".join(parts)


def clean_compound_name(raw: str) -> str | None:
    """Format readable volatile compound names, excluding synthetic CID_ identifiers."""
    if not isinstance(raw, str):
        return None
    name = raw.strip()
    if not name or name.upper().startswith("CID_"):
        return None
    cleaned = name.replace("_", " ").strip()
    if len(cleaned) < 3 or len(cleaned) > 60:
        return None
    return cleaned


def is_self_derivative(a: str, b: str) -> bool:
    """
    Detect trivial self-derivative pairs such as:
      - 'duck' <-> 'duck stock' / 'duck fat'
      - 'fennel' <-> 'fennel leaf' / 'fennel seed'
      - 'mango' <-> 'mango nectar'
      - 'chocolate' <-> 'cocoa powder' / 'cocoa butter'
    """
    norm_a = a.strip().lower()
    norm_b = b.strip().lower()
    if norm_a == norm_b:
        return True
    if norm_a in norm_b or norm_b in norm_a:
        return True

    words_a = [w for w in norm_a.split() if len(w) >= 3]
    words_b = [w for w in norm_b.split() if len(w) >= 3]
    for wa in words_a:
        for wb in words_b:
            if wa == wb:
                return True
            if len(wa) >= 5 and len(wb) >= 5 and (wa.startswith(wb[:5]) or wb.startswith(wa[:5])):
                return True

    # Special culinary derivative cluster: cocoa <-> chocolate
    cocoa_a = "chocolate" in norm_a or "cocoa" in norm_a
    cocoa_b = "chocolate" in norm_b or "cocoa" in norm_b
    if cocoa_a and cocoa_b:
        return True

    return False


def sql_str(value: Any) -> str:
    """Safely single-quote a string for SQLite/D1."""
    if value is None:
        return "NULL"
    text = str(value).replace("'", "''")
    return f"'{text}'"


def load_curated_js_modules(worker_dir: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Export FLAVOR_AFFINITIES and TECHNIQUE_PLAYBOOK cleanly via Node ESM."""
    script = (
        "import { FLAVOR_AFFINITIES } from './src/culinary-knowledge/flavor-affinities.js';"
        "import { TECHNIQUE_PLAYBOOK } from './src/culinary-knowledge/technique-playbook.js';"
        "console.log(JSON.stringify({ affinities: FLAVOR_AFFINITIES, techniques: TECHNIQUE_PLAYBOOK }));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(worker_dir),
        check=True,
        capture_output=True,
        text=True,
    )
    payload = json.loads(proc.stdout)
    return payload["affinities"], payload["techniques"]


def download_if_missing(input_dir: Path) -> tuple[Path, Path]:
    """Ensure FlavorGraph nodes.csv and edges.csv exist in input_dir."""
    input_dir.mkdir(parents=True, exist_ok=True)
    nodes_path = input_dir / "nodes.csv"
    edges_path = input_dir / "edges.csv"
    if not nodes_path.exists():
        urllib.request.urlretrieve(FLAVORGRAPH_NODES_URL, nodes_path)
    if not edges_path.exists():
        urllib.request.urlretrieve(FLAVORGRAPH_EDGES_URL, edges_path)
    return nodes_path, edges_path


def extract_food_science_rows(
    nodes_path: Path,
    edges_path: Path,
    *,
    min_pmi: float = 0.16,
    max_per_anchor: int = 10,
    max_anchors: int = 600,
) -> list[dict[str, Any]]:
    """
    Parse FlavorGraph CSVs into clean, deduplicated, allergen-tagged pairing rows
    combining ingredient co-occurrence PMI with shared volatile compound overlap.
    """
    ingredients: dict[str, str] = {}
    hub_ids: set[str] = set()
    compounds: dict[str, str] = {}

    with nodes_path.open("r", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            nid = row["node_id"]
            if row["node_type"] == "ingredient":
                cleaned = clean_ingredient_name(row["name"])
                if cleaned:
                    ingredients[nid] = cleaned
                    if row.get("is_hub") == "hub":
                        hub_ids.add(nid)
            elif row["node_type"] == "compound":
                comp = clean_compound_name(row["name"])
                if comp:
                    compounds[nid] = comp

    ing_compounds: dict[str, set[str]] = defaultdict(set)
    raw_edges: list[tuple[str, str, float]] = []

    with edges_path.open("r", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            etype = row.get("edge_type", "")
            a = row.get("id_1", "")
            b = row.get("id_2", "")
            if etype == "ingr-fcomp":
                if a in ingredients and b in compounds:
                    ing_compounds[a].add(b)
                elif b in ingredients and a in compounds:
                    ing_compounds[b].add(a)
            elif etype == "ingr-ingr":
                try:
                    pmi = float(row.get("score", 0.0))
                except ValueError:
                    continue
                if a not in ingredients or b not in ingredients:
                    continue
                if pmi < min_pmi:
                    continue
                # Prioritize edges involving at least one FlavorGraph culinary hub
                if a not in hub_ids and b not in hub_ids:
                    continue
                raw_edges.append((a, b, pmi))

    by_anchor: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)

    for a, b, pmi in raw_edges:
        name_a = ingredients[a]
        name_b = ingredients[b]
        if is_self_derivative(name_a, name_b):
            continue

        shared_ids = ing_compounds.get(a, set()) & ing_compounds.get(b, set())
        shared_names = sorted(compounds[cid] for cid in shared_ids if cid in compounds)[:3]
        shared_count = len(shared_ids)
        combined = round(pmi * 0.65 + min(shared_count / 30.0, 1.0) * 0.35, 4)
        top_comp_str = ", ".join(shared_names)

        for src_id, src_name, dst_name in ((a, name_a, name_b), (b, name_b, name_a)):
            # Only create anchor buckets for hubs or well-connected nodes
            if src_id not in hub_ids and pmi < 0.22:
                continue
            existing = by_anchor[src_name].get(dst_name)
            if not existing or combined > existing["combined_score"]:
                by_anchor[src_name][dst_name] = {
                    "anchor_norm": src_name,
                    "paired_norm": dst_name,
                    "paired_item": dst_name,
                    "pmi_score": round(pmi, 4),
                    "shared_compounds": shared_count,
                    "top_compounds": top_comp_str,
                    "combined_score": combined,
                    "allergens": detect_allergens(dst_name),
                }

    # Rank anchors: hubs first, then highest max combined_score
    hub_names = {ingredients[hid] for hid in hub_ids if hid in ingredients}

    def anchor_rank_key(item: tuple[str, dict[str, dict[str, Any]]]) -> tuple[int, float, int]:
        anchor, paired_map = item
        is_hub = 1 if anchor in hub_names else 0
        max_score = max((v["combined_score"] for v in paired_map.values()), default=0.0)
        return (is_hub, max_score, len(paired_map))

    selected_anchors = sorted(
        ((k, v) for k, v in by_anchor.items() if len(v) >= 2),
        key=anchor_rank_key,
        reverse=True,
    )[:max_anchors]

    rows: list[dict[str, Any]] = []
    for _anchor, paired_map in selected_anchors:
        top_pairings = sorted(
            paired_map.values(),
            key=lambda r: (r["combined_score"], r["shared_compounds"], r["pmi_score"]),
            reverse=True,
        )[:max_per_anchor]
        rows.extend(top_pairings)

    return rows


def generate_seed_sql_files(
    affinities: list[dict[str, Any]],
    techniques: list[dict[str, Any]],
    food_science_rows: list[dict[str, Any]],
    output_dir: Path,
    *,
    batch_size: int = 250,
) -> dict[str, Any]:
    """Write idempotent D1 seed SQL files (without BEGIN/COMMIT for wrangler --remote)."""
    output_dir.mkdir(parents=True, exist_ok=True)
    for old_file in output_dir.glob("seed_*.sql"):
        old_file.unlink()

    curated_lines: list[str] = [
        "DELETE FROM curated_flavor_pairings;",
        "DELETE FROM curated_flavor_anchors;",
        "DELETE FROM culinary_techniques;",
    ]

    curated_pairing_count = 0
    for anchor in affinities:
        curated_lines.append(
            "INSERT OR REPLACE INTO curated_flavor_anchors (id, aliases_json, cuisine_bridges_json) VALUES ("
            f"{sql_str(anchor['id'])}, "
            f"{sql_str(json.dumps(anchor.get('aliases', []), separators=(',', ':')))}, "
            f"{sql_str(json.dumps(anchor.get('cuisineBridges', {}), separators=(',', ':')))}"
            ");"
        )
        for role, entries in (anchor.get("roles") or {}).items():
            for entry in entries:
                curated_pairing_count += 1
                curated_lines.append(
                    "INSERT INTO curated_flavor_pairings (anchor_id, role, item, note, allergens_json) VALUES ("
                    f"{sql_str(anchor['id'])}, "
                    f"{sql_str(role)}, "
                    f"{sql_str(entry['item'])}, "
                    f"{sql_str(entry['note'])}, "
                    f"{sql_str(json.dumps(entry.get('allergens', []), separators=(',', ':')))}"
                    ");"
                )

    for tech in techniques:
        curated_lines.append(
            "INSERT OR REPLACE INTO culinary_techniques "
            "(id, name, category, applies_to_json, required_equipment_json, time_impact, "
            "skill_level, when_to_use, parameters, why_it_works, safety_notes) VALUES ("
            f"{sql_str(tech['id'])}, "
            f"{sql_str(tech['name'])}, "
            f"{sql_str(tech['category'])}, "
            f"{sql_str(json.dumps(tech.get('appliesTo', []), separators=(',', ':')))}, "
            f"{sql_str(json.dumps(tech.get('requiredEquipment', []), separators=(',', ':')))}, "
            f"{sql_str(tech['timeImpact'])}, "
            f"{sql_str(tech['skillLevel'])}, "
            f"{sql_str(tech['whenToUse'])}, "
            f"{sql_str(tech['parameters'])}, "
            f"{sql_str(tech['whyItWorks'])}, "
            f"{sql_str(tech['safetyNotes'])}"
            ");"
        )

    distinct_anchors = len({row["anchor_norm"] for row in food_science_rows})
    built_at = datetime.now(timezone.utc).isoformat()
    meta = {
        "curated_version": "v2",
        "curated_anchors": len(affinities),
        "curated_pairings": curated_pairing_count,
        "culinary_techniques": len(techniques),
        "food_science_anchors": distinct_anchors,
        "food_science_rows": len(food_science_rows),
        "flavorgraph_source": "lamypark/FlavorGraph (Apache-2.0)",
        "built_at": built_at,
    }
    for key, value in meta.items():
        curated_lines.append(
            f"INSERT OR REPLACE INTO kb_metadata (key, value) VALUES ({sql_str(key)}, {sql_str(value)});"
        )

    curated_file = output_dir / "seed_00_curated.sql"
    curated_file.write_text("\n".join(curated_lines) + "\n", encoding="utf-8")

    # Chunk food-science rows into multi-row INSERT statements (< ~500 statements per file)
    chunk_files: list[Path] = []
    values_per_stmt = 25
    stmts_per_file = max(1, batch_size // values_per_stmt)

    # First file clears stale food_science rows cleanly before re-inserting
    all_stmts: list[str] = ["DELETE FROM food_science_pairings;"]
    for i in range(0, len(food_science_rows), values_per_stmt):
        batch = food_science_rows[i : i + values_per_stmt]
        tuple_sqls = []
        for row in batch:
            tuple_sqls.append(
                "("
                f"{sql_str(row['anchor_norm'])}, "
                f"{sql_str(row['paired_norm'])}, "
                f"{sql_str(row['paired_item'])}, "
                f"{row['pmi_score']}, "
                f"{row['shared_compounds']}, "
                f"{sql_str(row['top_compounds'])}, "
                f"{row['combined_score']}, "
                f"{sql_str(json.dumps(row['allergens'], separators=(',', ':')))}, "
                "'flavorgraph_apache2'"
                ")"
            )
        all_stmts.append(
            "INSERT OR REPLACE INTO food_science_pairings "
            "(anchor_norm, paired_norm, paired_item, pmi_score, shared_compounds, "
            "top_compounds, combined_score, allergens_json, source) VALUES\n  "
            + ",\n  ".join(tuple_sqls)
            + ";"
        )

    for file_idx, start in enumerate(range(0, len(all_stmts), stmts_per_file), start=1):
        chunk = all_stmts[start : start + stmts_per_file]
        chunk_path = output_dir / f"seed_{file_idx:02d}_food_science.sql"
        chunk_path.write_text("\n".join(chunk) + "\n", encoding="utf-8")
        chunk_files.append(chunk_path)

    return {
        **meta,
        "files": [str(curated_file), *[str(p) for p in chunk_files]],
    }


def main(argv: list[str] | None = None) -> int:
    worker_dir = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description="Build D1 seed SQL files for Seasoned culinary KB.")
    parser.add_argument(
        "--input-dir",
        type=Path,
        default=worker_dir / ".cache" / "flavorgraph",
        help="Directory holding FlavorGraph nodes.csv and edges.csv (auto-downloaded if missing).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=worker_dir / ".cache" / "culinary-kb-sql",
        help="Directory where chunked seed SQL files will be written.",
    )
    parser.add_argument("--min-pmi", type=float, default=0.16)
    parser.add_argument("--max-per-anchor", type=int, default=10)
    parser.add_argument("--max-anchors", type=int, default=600)
    args = parser.parse_args(argv)

    nodes_path, edges_path = download_if_missing(args.input_dir)
    affinities, techniques = load_curated_js_modules(worker_dir)
    food_science_rows = extract_food_science_rows(
        nodes_path,
        edges_path,
        min_pmi=args.min_pmi,
        max_per_anchor=args.max_per_anchor,
        max_anchors=args.max_anchors,
    )
    summary = generate_seed_sql_files(affinities, techniques, food_science_rows, args.output_dir)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
