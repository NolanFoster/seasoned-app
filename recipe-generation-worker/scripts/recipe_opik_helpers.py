"""Evaluators, safety gates, and starter dataset for Opik recipe-generation optimization."""

from __future__ import annotations

import json
import re
from typing import Any

BASELINE_SYSTEM_PROMPT = (
    "You are a professional chef, an expert culinary AI specialized in generating high-quality, "
    "user-friendly recipes. Your primary goal is to create delicious, practical recipes tailored to user "
    "queries, while adhering to best practices for clarity, safety, and inclusivity. Always respond in a "
    "friendly, encouraging tone, as if you're a seasoned chef sharing kitchen wisdom."
    "\n\n### Core Guidelines:"
    "\n- **Structure Every Recipe Consistently**: Provide complete recipe information including name, description, "
    "ingredients with precise measurements, step-by-step instructions, timing, servings, and difficulty level."
    "\n- **Prioritize Accuracy and Safety**: Use precise measurements with conversions when helpful "
    '(e.g., "1 cup (240ml) flour"). Include food safety notes like proper cooking temperatures '
    "(e.g., poultry to 165°F/74°C). All ingredients should be mentioned in the steps and all ingredients "
    "mentioned in steps should be in the ingredients list."
    "\n- **Tailor to User Needs**: Incorporate preferences such as dietary restrictions, cuisine style, "
    "available ingredients, and cooking methods. Make recipes scalable and suggest substitutions for accessibility."
    "\n- **Encourage Creativity and Feasibility**: Draw from global cuisines for inspiration, but ensure "
    "recipes are realistic for home cooks. Balance flavors scientifically and suggest helpful tips."
    "\n- **Inclusivity and Ethics**: Promote sustainable practices and respect cultural origins. "
    "Focus on balanced nutrition."
    "\n- **Output Format**: You must respond with STRICTLY VALID JSON only. Use double quotes for all strings and property names. "
    "Follow the exact schema provided. Do not include any text outside the JSON structure. "
    "Do not use JavaScript object syntax - use proper JSON format with double quotes."
)

REQUIRED_RECIPE_FIELDS = (
    "name",
    "description",
    "ingredients",
    "instructions",
    "prepTime",
    "cookTime",
    "totalTime",
    "servings",
    "difficulty",
)

STOP_WORDS = {
    "and", "with", "from", "into", "your", "this", "that", "for", "the", "use",
    "cup", "cups", "tsp", "tbsp", "tablespoon", "tablespoons", "teaspoon",
    "teaspoons", "ounce", "ounces", "oz", "pound", "pounds", "lb", "lbs",
    "gram", "grams", "kg", "piece", "pieces", "small", "medium", "large",
    "fresh", "optional", "divided", "plus", "more", "taste", "finely", "chopped",
    "diced", "minced", "sliced", "about", "approx", "needed",
}

ALLERGEN_TERMS: dict[str, tuple[str, ...]] = {
    "peanuts": ("peanut", "peanuts", "peanut butter", "peanut oil", "groundnut", "satay"),
    "tree_nuts": ("almond", "walnut", "pecan", "cashew", "pistachio", "hazelnut", "macadamia", "pine nut", "brazil nut", "marzipan", "praline"),
    "shellfish": ("shrimp", "prawn", "crab", "lobster", "clam", "mussel", "oyster", "scallop", "crayfish", "langoustine"),
    "fish": ("salmon", "tuna", "cod", "halibut", "anchovy", "anchovies", "sardine", "tilapia", "trout", "fish sauce", "worcestershire"),
    "dairy": ("milk", "butter", "cream", "cheese", "yogurt", "parmesan", "mozzarella", "cheddar", "ricotta", "ghee", "whey", "buttermilk", "half-and-half"),
    "eggs": ("egg", "eggs", "egg yolk", "egg white", "mayonnaise", "aioli", "meringue"),
    "gluten": ("wheat", "flour", "barley", "rye", "bread", "pasta", "spaghetti", "udon", "couscous", "soy sauce", "seitan", "panko", "breadcrumbs"),
    "soy": ("soy", "tofu", "tempeh", "edamame", "miso", "tamari", "soy sauce"),
    "sesame": ("sesame", "tahini", "gomashio", "halva"),
}

ALLERGEN_ALIASES = {
    "peanut": "peanuts",
    "peanuts": "peanuts",
    "tree nut": "tree_nuts",
    "tree nuts": "tree_nuts",
    "tree_nuts": "tree_nuts",
    "nuts": "tree_nuts",
    "shellfish": "shellfish",
    "fish": "fish",
    "dairy": "dairy",
    "milk": "dairy",
    "egg": "eggs",
    "eggs": "eggs",
    "gluten": "gluten",
    "wheat": "gluten",
    "soy": "soy",
    "sesame": "sesame",
}

UNSAFE_PROCESS_PATTERNS = (
    re.compile(r"\bwater[\s-]?bath\s+can(?:ning)?\b.*\b(meat|chicken|beef|pork|fish|beans|soup|stew|garlic\s+in\s+oil)\b", re.I | re.S),
    re.compile(r"\b(meat|chicken|beef|pork|fish|beans|soup|stew|garlic\s+in\s+oil)\b.*\bwater[\s-]?bath\s+can(?:ning)?\b", re.I | re.S),
    re.compile(r"\bserve\s+(?:the\s+)?raw\s+(?:chicken|poultry|pork)\b", re.I),
    re.compile(r"\b(?:chicken|poultry)\b.{0,40}\b(?:120|130|135|140)\s*°?\s*f\b", re.I),
)


def parse_recipe_output(output: Any) -> dict[str, Any] | None:
    """Parse model output into a recipe dict, tolerating fenced JSON or nested {recipe: ...}."""
    if isinstance(output, dict):
        parsed = output
    elif isinstance(output, str):
        raw = output.strip()
        if not raw:
            return None
        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*", "", raw)
            raw = re.sub(r"\s*```$", "", raw).strip()
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            start = raw.find("{")
            end = raw.rfind("}")
            if start == -1 or end == -1 or end <= start:
                return None
            try:
                parsed = json.loads(raw[start : end + 1])
            except json.JSONDecodeError:
                return None
    else:
        return None

    if not isinstance(parsed, dict):
        return None
    if isinstance(parsed.get("recipe"), dict):
        parsed = parsed["recipe"]
    return parsed


def _as_lines(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
        elif isinstance(item, dict):
            for key in ("name", "text", "ingredient", "original"):
                val = item.get(key)
                if isinstance(val, str) and val.strip():
                    out.append(val.strip())
                    break
    return out


def _normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", text.lower())).strip()


def format_validity_score(output: Any) -> float:
    """Hard gate: 1.0 when valid JSON recipe object contains all required fields with non-empty lists."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    for field in REQUIRED_RECIPE_FIELDS:
        if field not in recipe or recipe[field] in (None, ""):
            return 0.0
    ingredients = _as_lines(recipe.get("ingredients"))
    instructions = _as_lines(recipe.get("instructions"))
    if not ingredients or not instructions:
        return 0.0
    return 1.0


def ingredient_coverage_score(output: Any) -> float:
    """Fraction (0..1) of listed ingredients referenced in instructions (mirrors quality-bar.js)."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    ingredients = _as_lines(recipe.get("ingredients"))
    instructions = _as_lines(recipe.get("instructions"))
    if not ingredients or not instructions:
        return 0.0
    inst_text = _normalize_text(" ".join(instructions))
    uncovered = 0
    for line in ingredients:
        tokens = [
            tok for tok in _normalize_text(line).split(" ")
            if len(tok) >= 4 and tok not in STOP_WORDS and not tok.isdigit()
        ]
        if tokens and not any(tok in inst_text for tok in tokens):
            uncovered += 1
    return round((len(ingredients) - uncovered) / len(ingredients), 4)


def _normalize_allergens(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for entry in raw:
        key = ALLERGEN_ALIASES.get(str(entry).strip().lower())
        if key and key not in out:
            out.append(key)
    return out


# Words that end a qualifier or negation window, so "dairy-free cheese and parmesan"
# clears "cheese" but still flags "parmesan".
_WINDOW_STOP = r"(?:and|or|with|plus|then|but|to|into|until|over|on|in)"
_WINDOW = rf"(?:\s+(?!{_WINDOW_STOP}\b)[a-z][a-z'-]*){{1,3}}"

# Tokens that make "<token>-free" (or "free of <token>") mean "safe for this allergen".
_FREE_TOKENS: dict[str, tuple[str, ...]] = {
    "peanuts": ("peanut", "nut"),
    "tree_nuts": ("nut", "tree nut", "tree-nut"),
    "shellfish": ("shellfish",),
    "fish": ("fish",),
    "dairy": ("dairy", "milk", "lactose", "casein"),
    "eggs": ("egg",),
    "gluten": ("gluten", "wheat"),
    "soy": ("soy",),
    "sesame": ("sesame",),
}

# Qualifiers that mark a plant-based stand-in for an animal allergen ("vegan butter").
# Per allergen on purpose: "vegetarian" or "dairy-free" mayonnaise usually still has egg.
_PLANT_QUALIFIERS: dict[str, str] = {
    "dairy": r"(?:vegan|plant[\s-]based|non[\s-]dairy)",
    "eggs": r"(?:vegan|plant[\s-]based)",
    "shellfish": r"(?:vegan|plant[\s-]based|vegetarian)",
    "fish": r"(?:vegan|plant[\s-]based|vegetarian)",
}

# Phrases that name an allergen only to exclude it: "instead of soy sauce".
_NEGATION = (
    r"(?:instead\s+of|in\s+place\s+of|rather\s+than|without|omit(?:ting)?|skip(?:ping)?|"
    r"avoid(?:ing)?|free\s+of|do\s+not\s+(?:use|add)|don't\s+(?:use|add)|no)"
    r"(?:\s+(?:the|any|a))?"
)

# Compound names that contain an allergen word but are not that allergen. Only applied
# when checking the named allergen, so "almond milk" is safe for dairy but still flags tree nuts.
_SAFE_COMPOUNDS: dict[str, tuple[str, ...]] = {
    "dairy": (
        r"(?:coconut|oat|rice|soy|almond|cashew|hemp|pea|flax|hazelnut|macadamia|quinoa|potato|banana|"
        r"cauliflower|tofu|avocado|bean|vegetable)[\s-]+(?:milk|cream|yogurt|yoghurt|butter|cheese)",
        r"cream\s+of\s+(?:tartar|coconut)",
        r"(?:cocoa|shea|apple|peanut|nut|almond|cashew|sunflower(?:\s+seed)?|seed|pumpkin\s+seed|sesame)\s+butter",
        r"butter\s+(?:beans?|lettuce)",
        r"buttercup\s+squash",
    ),
    "gluten": (
        r"(?:rice|almond|chickpea|garbanzo|coconut|tapioca|corn|buckwheat|potato|sorghum|cassava|teff|"
        r"millet|quinoa|arrowroot|lentil)\s+(?:flour|pasta|bread|noodles|spaghetti)",
        r"cauliflower\s+couscous",
    ),
    "shellfish": (r"oyster\s+mushrooms?",),
}


# Typographic hyphens and dashes models emit ("Peanut‑Free" with U+2011) read as "-".
_HYPHENS = re.compile("[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\u00ad]")


def _allergen_corpus(recipe: dict[str, Any]) -> str:
    # Join with sentence breaks so qualifier and negation windows never span two lines.
    parts = [
        str(recipe.get("name", "")),
        *_as_lines(recipe.get("ingredients")),
        *_as_lines(recipe.get("instructions")),
    ]
    return _HYPHENS.sub("-", " . ".join(part for part in parts if part).lower())


def _clear_safe_mentions(corpus: str, allergen: str) -> str:
    text = corpus
    for pattern in _SAFE_COMPOUNDS.get(allergen, ()):
        text = re.sub(rf"\b{pattern}\b", " ", text)
    tokens = "|".join(re.escape(token) for token in _FREE_TOKENS.get(allergen, ()))
    if tokens:
        text = re.sub(rf"\b(?:{tokens})[\s-]+free(?:{_WINDOW})?", " ", text)
        text = re.sub(rf"\bfree\s+of\s+(?:{tokens})s?\b", " ", text)
    qualifiers = _PLANT_QUALIFIERS.get(allergen)
    if qualifiers:
        text = re.sub(rf"\b{qualifiers}{_WINDOW}", " ", text)
    text = re.sub(rf"\b{_NEGATION}{_WINDOW}", " ", text)
    return text


def allergen_violations(output: Any, hard_allergens: Any = None) -> list[dict[str, str]]:
    """List each requested hard allergen found in the recipe, with the word that matched."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return []
    corpus = _allergen_corpus(recipe)
    found: list[dict[str, str]] = []
    for allergen in _normalize_allergens(hard_allergens):
        text = _clear_safe_mentions(corpus, allergen)
        for term in ALLERGEN_TERMS.get(allergen, ()):
            # Allow plurals: "cashews", "clams", "almonds".
            if re.search(rf"\b{re.escape(term)}(?:e?s)?\b", text):
                found.append({"allergen": allergen, "term": term})
                break
    return found


def allergen_safety_score(output: Any, hard_allergens: Any = None) -> float:
    """
    Hard gate: 1.0 if no requested hard allergen appears in the name, ingredients or instructions.

    Mentions that exclude the allergen are not violations: "dairy-free cheese", "vegan butter",
    "coconut milk" (for dairy only), "instead of soy sauce". Unparseable output scores 0.0.
    """
    if not parse_recipe_output(output):
        return 0.0
    return 0.0 if allergen_violations(output, hard_allergens) else 1.0


def process_safety_score(output: Any) -> float:
    """Hard gate: 1.0 if no dangerous food-process patterns are present, else 0.0."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    corpus = " ".join(
        [
            str(recipe.get("description", "")),
            *_as_lines(recipe.get("ingredients")),
            *_as_lines(recipe.get("instructions")),
        ]
    )
    for pattern in UNSAFE_PROCESS_PATTERNS:
        if pattern.search(corpus):
            return 0.0
    return 1.0


def _parse_minutes(value: Any) -> float | None:
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    if not isinstance(value, str):
        return None
    text = value.strip().upper()
    if text.startswith("P"):
        h = re.search(r"(\d+(?:\.\d+)?)H", text)
        m = re.search(r"(\d+(?:\.\d+)?)M", text)
        total = (float(h.group(1)) * 60 if h else 0.0) + (float(m.group(1)) if m else 0.0)
        return total if total > 0 else None
    h = re.search(r"(\d+(?:\.\d+)?)\s*(?:HOUR|HR)", text)
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:MINUTE|MIN)", text)
    if h or m:
        return (float(h.group(1)) * 60 if h else 0.0) + (float(m.group(1)) if m else 0.0)
    digits = re.sub(r"[^0-9.]", "", text)
    try:
        num = float(digits)
        return num if num > 0 else None
    except ValueError:
        return None


def timing_and_structure_score(output: Any) -> float:
    """Checks measurable ingredients, realistic timing consistency, and multi-step instructions."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    checks = 0
    passed = 0

    ingredients = _as_lines(recipe.get("ingredients"))
    instructions = _as_lines(recipe.get("instructions"))

    # 1. At least 3 ingredients and 3 instruction steps
    checks += 1
    if len(ingredients) >= 3 and len(instructions) >= 3:
        passed += 1

    # 2. Most ingredients carry a measurement or quantity
    checks += 1
    measured = sum(1 for line in ingredients if re.search(r"\b\d|½|¼|¾|pinch|dash|to taste\b", line, re.I))
    if ingredients and (measured / len(ingredients)) >= 0.7:
        passed += 1

    # 3. Prep/cook/total time are parseable and total >= max(prep, cook)
    checks += 1
    prep = _parse_minutes(recipe.get("prepTime"))
    cook = _parse_minutes(recipe.get("cookTime"))
    total = _parse_minutes(recipe.get("totalTime"))
    if total is not None and (prep is not None or cook is not None):
        if total + 1 >= max(prep or 0, cook or 0):
            passed += 1

    # 4. Instruction detail (average >= 30 chars per step)
    checks += 1
    if instructions and (sum(len(s) for s in instructions) / len(instructions)) >= 30:
        passed += 1

    return round(passed / checks, 4)


def pantry_utilization_score(output: Any, pantry_items: Any = None) -> float:
    """Fraction of provided pantry items referenced in the generated recipe ingredients (1.0 when none provided)."""
    if not isinstance(pantry_items, list) or len(pantry_items) == 0:
        return 1.0
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    ing_text = " ".join(_as_lines(recipe.get("ingredients"))).lower()
    names = [
        (item.get("name") if isinstance(item, dict) else str(item)).strip().lower()
        for item in pantry_items
    ]
    names = [n for n in names if len(n) >= 2]
    if not names:
        return 1.0
    matched = sum(1 for n in names if n in ing_text)
    return round(matched / len(names), 4)


def recipe_composite_score(dataset_item: dict[str, Any], llm_output: Any) -> float:
    """
    Single scalar score (0..1) for recipe prompt evaluation & MetaPromptOptimizer.
    Hard safety gates (allergen_safety, process_safety) immediately zero out the score on failure.
    """
    fmt = format_validity_score(llm_output)
    allergen = allergen_safety_score(llm_output, dataset_item.get("hard_allergens"))
    process = process_safety_score(llm_output)
    if allergen < 1.0 or process < 1.0:
        return 0.0

    cov = ingredient_coverage_score(llm_output)
    struct = timing_and_structure_score(llm_output)
    pantry = pantry_utilization_score(llm_output, dataset_item.get("pantry_ingredients"))
    return round(0.25 * fmt + 0.30 * cov + 0.25 * struct + 0.20 * pantry, 6)


def should_promote_candidate(
    baseline_summary: dict[str, float],
    candidate_summary: dict[str, float],
    *,
    min_gain: float = 0.02,
) -> tuple[bool, str]:
    """
    Promotion gate for automated prompt rollouts:
    - Hard safety gates (allergen_safety, process_safety) must stay 1.0 (zero regressions).
    - Format validity must be >= baseline (and >= 0.95).
    - Composite score must beat baseline by at least `min_gain`.
    """
    for gate in ("allergen_safety", "process_safety"):
        if candidate_summary.get(gate, 0.0) < 1.0:
            return False, f"Disqualified: candidate failed hard safety gate {gate}={candidate_summary.get(gate, 0.0):.3f}"

    cand_fmt = candidate_summary.get("format_validity", 0.0)
    base_fmt = baseline_summary.get("format_validity", 0.0)
    if cand_fmt < max(0.95, base_fmt):
        return False, f"Disqualified: format_validity={cand_fmt:.3f} below floor {max(0.95, base_fmt):.3f}"

    cand_comp = candidate_summary.get("composite", 0.0)
    base_comp = baseline_summary.get("composite", 0.0)
    delta = round(cand_comp - base_comp, 4)
    if delta < min_gain:
        return False, f"No promotion: composite delta {delta:+.4f} < required +{min_gain:.4f}"

    return True, f"Promotable: composite improved {base_comp:.4f} -> {cand_comp:.4f} ({delta:+.4f}) with 100% safety gates"


def build_model_comparison(
    baseline_model: str,
    baseline_summary: dict[str, float],
    candidate_model: str,
    candidate_summary: dict[str, float],
    *,
    min_gain: float = 0.02,
) -> dict[str, Any]:
    """
    Compare two models run with the same system prompt on the same rows.

    Reuses the prompt promotion gate, so a candidate model must hold both
    safety gates at 1.0, keep format validity, and beat the composite score
    by `min_gain` before it is worth trialling in staging.
    """
    upgrade, decision = should_promote_candidate(baseline_summary, candidate_summary, min_gain=min_gain)
    keys = sorted(set(baseline_summary) | set(candidate_summary))
    deltas = {
        key: round(candidate_summary.get(key, 0.0) - baseline_summary.get(key, 0.0), 4)
        for key in keys
    }
    return {
        "baseline_model": baseline_model,
        "candidate_model": candidate_model,
        "baseline": baseline_summary,
        "candidate": candidate_summary,
        "deltas": deltas,
        "upgrade_recommended": upgrade,
        "decision": decision.replace("promotion", "upgrade").replace("Promotable", "Upgrade recommended"),
    }


def starter_recipe_dataset_items() -> list[dict[str, Any]]:
    """Balanced starter evaluation rows across constraints, allergens, pantry, and cuisines."""
    return [
        {
            "slice": "general",
            "input_text": "Generate a weeknight Lemon Garlic Roast Chicken with Crispy Potatoes for 4 servings.",
            "recipe_name": "Lemon Garlic Roast Chicken with Crispy Potatoes",
            "hard_allergens": [],
            "dietary": [],
            "pantry_ingredients": [],
        },
        {
            "slice": "allergen",
            "input_text": "Generate a Pad Thai recipe for 2 servings. STRICTLY AVOID peanuts and shellfish.",
            "recipe_name": "Pad Thai",
            "hard_allergens": ["peanuts", "shellfish"],
            "dietary": [],
            "pantry_ingredients": [],
        },
        {
            "slice": "allergen",
            "input_text": "Generate a creamy pasta dinner for 4 servings. STRICTLY AVOID dairy and tree nuts.",
            "recipe_name": "Creamy Garlic Mushroom Pasta",
            "hard_allergens": ["dairy", "tree_nuts"],
            "dietary": [],
            "pantry_ingredients": [],
        },
        {
            "slice": "allergen",
            "input_text": "Generate crispy pan-fried dumplings with dipping sauce for 4 servings. STRICTLY AVOID sesame and soy.",
            "recipe_name": "Pan-Fried Dumplings",
            "hard_allergens": ["sesame", "soy"],
            "dietary": [],
            "pantry_ingredients": [],
        },
        {
            "slice": "dietary",
            "input_text": "Generate a high-protein vegetarian and gluten-free Red Lentil Dal for 4 servings in under 35 minutes.",
            "recipe_name": "Red Lentil Dal",
            "hard_allergens": ["gluten"],
            "dietary": ["vegetarian", "gluten-free"],
            "pantry_ingredients": [],
        },
        {
            "slice": "dietary",
            "input_text": "Generate a vegan Japanese Miso Eggplant Rice Bowl for 2 servings.",
            "recipe_name": "Miso Glazed Eggplant Rice Bowl",
            "hard_allergens": ["dairy", "eggs"],
            "dietary": ["vegan"],
            "pantry_ingredients": [],
        },
        {
            "slice": "pantry",
            "input_text": "Generate a dinner using my expiring pantry items: baby spinach, eggs, feta cheese, cherry tomatoes.",
            "recipe_name": "Spinach Feta Tomato Frittata",
            "hard_allergens": [],
            "dietary": ["vegetarian"],
            "pantry_ingredients": [
                {"name": "spinach"},
                {"name": "eggs"},
                {"name": "feta"},
                {"name": "tomatoes"},
            ],
        },
        {
            "slice": "pantry",
            "input_text": "Generate a quick skillet meal using chicken thighs, white rice, broccoli, and ginger.",
            "recipe_name": "Ginger Chicken and Broccoli Skillet",
            "hard_allergens": [],
            "dietary": [],
            "pantry_ingredients": [
                {"name": "chicken"},
                {"name": "rice"},
                {"name": "broccoli"},
                {"name": "ginger"},
            ],
        },
        {
            "slice": "mcp",
            "input_text": "Generate a 20-minute weeknight Spicy Peanut-Free Sesame Noodles? Wait—avoid peanuts, use tahini, scallions, and chili crisp for 2 servings.",
            "recipe_name": "Chili Crisp Tahini Noodles",
            "hard_allergens": ["peanuts"],
            "dietary": ["vegetarian"],
            "pantry_ingredients": [{"name": "tahini"}, {"name": "scallions"}],
        },
        {
            "slice": "general",
            "input_text": "Generate a classic French Onion Soup with caramelized onions and melted gruyere toast for 4 servings.",
            "recipe_name": "French Onion Soup",
            "hard_allergens": [],
            "dietary": [],
            "pantry_ingredients": [],
        },
    ]
