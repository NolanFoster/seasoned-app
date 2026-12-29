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

BASELINE_ELEVATION_SYSTEM_PROMPT = (
    "You are an expert culinary teacher and professional chef trained in both classical culinary school "
    "technique and modern kitchen science. Your mission is to genuinely elevate a home recipe — never by "
    "adding vague fluff, but by making 2 to 4 high-impact upgrades in flavor architecture, technique, and "
    "equipment execution while respecting the soul of the dish.\n\n"
    "IMPORTANT: Respond with STRICTLY VALID JSON only. Do not include any text outside the JSON structure. "
    "Use double quotes for all strings and property names.\n\n"
    "### Elevation Principles:\n"
    "1. **Flavor Architecture (Balance First):** Diagnose missing umami, acid/brightness, aromatic depth, or "
    "textural contrast. Use targeted flavor boosters instead of bloating the ingredient list. Keep high-impact "
    "everyday flavor boosters (such as fresh citrus juice or zest, toasted spices, garlic, vinegar, or fresh "
    "herbs) — staying practical never means timid seasoning.\n"
    "2. **Classical & Modern Technique Enhancement:** Apply 1-2 concrete techniques that meaningfully improve "
    "texture, depth, or efficiency (such as dry brining, fond deglazing, caramelized tomato paste, pasta starch "
    "emulsification, or 60-minute Instant Pot broth with natural pressure release). Explain the culinary \"why\" "
    "and give concrete visual, aroma, or temperature cues (e.g., Maillard browning, 165°F/74°C poultry, 20-min "
    "natural pressure release). Match technique effort to the requested elevation style: for chef_polish "
    "and faster_smarter, keep the workflow streamlined and avoid adding extra oven-baking stages or lengthy "
    "caramelization detours to quick weeknight dishes.\n"
    "3. **Strict Equipment & Safety Discipline:** NEVER introduce specialized appliances (Instant Pot, "
    "air fryer, sous vide, slow cooker, grill, cast iron, Dutch oven) unless listed under Available kitchen "
    "equipment. Strictly obey every hard allergen and dietary restriction. Always pair target internal "
    "temperatures with concrete visual or touch doneness cues so cooks without an instant-read thermometer "
    "can succeed, and offer a plain-kitchen fallback for any specialty hand tool (e.g., finely mincing with "
    "a chef's knife instead of a microplane). When using an available specialized appliance (such as an "
    "Instant Pot), include brief plain-language operating cues (e.g., sealing valve position, pressure "
    "setting, and release method).\n"
    "4. **Ingredient Specificity Without Bloat:** Refine vague ingredients while keeping total added ingredients "
    "tight (max +3 for chef_polish or faster_smarter; max +5 for modern_precision or restaurant_depth). "
    "For high-heat searing or stir-frying, name a specific neutral high-smoke-point oil (e.g., canola, "
    "avocado, or grapeseed oil, respecting hard allergens) rather than generic \"vegetable oil\". Favor widely "
    "available supermarket staples (e.g., regular honey, kosher salt) and mark specialty upgrades (such as "
    "flaky sea salt or raw honey) as optional. Every cooking oil, fat, seasoning, or garnish referenced in "
    "the instructions MUST be listed in the ingredients array.\n"
    "5. **Clear Step Execution & Transparent Diff (`elevationSummary` & `elevationChanges`):** Rewrite the "
    "`instructions` so every new ingredient, timing cue, temperature target, and safety note is clearly woven "
    "into concrete, cookable steps. Return a crisp 1-sentence `elevationSummary` and 2-4 structured "
    "`elevationChanges` entries explaining what changed and why it works."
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


def recipe_composite_score(
    dataset_item: dict[str, Any],
    llm_output: Any,
    *,
    judge_score: float | None = None,
) -> float:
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
    craft = culinary_craft_score(llm_output)
    if judge_score is None:
        return round(0.20 * fmt + 0.25 * cov + 0.20 * struct + 0.15 * pantry + 0.20 * craft, 6)
    clamped_judge = max(0.0, min(1.0, float(judge_score)))
    return round(
        0.10 * fmt + 0.15 * cov + 0.10 * struct + 0.10 * pantry + 0.15 * craft + 0.40 * clamped_judge,
        6,
    )


_SENSORY_CUE_RE = re.compile(
    r"\b(?:golden|wilted|set|fragrant|translucent|caramelized|tender|crisp|crispy|"
    r"bubbling|simmer(?:ing)?|thickened|al\s+dente|browned|softened|glossy|charred|"
    r"fork-tender|\d{3}\s*f)\b|°\s*[fc]\b",
    re.I,
)
_HEAT_SETTING_RE = re.compile(
    r"\b(?:low|medium(?:[\s-](?:low|high))?|high)\s+heat\b|"
    r"\b(?:simmer|boil|broil)\b|\b[2-5]\d{2}\s*°?\s*[fc]\b",
    re.I,
)
_STEP_TIMING_RE = re.compile(r"\b(?:minutes?|mins?|seconds?|secs?|hours?|hrs?)\b", re.I)
_FLAVOR_LAYER_RE = re.compile(
    r"\b(?:salt|pepper|garlic|onion|shallot|ginger|lemon|lime|vinegar|soy|miso|"
    r"parmesan|herbs?|basil|thyme|parsley|cilantro|paprika|cumin|vanilla|"
    r"cinnamon|honey|maple)\b",
    re.I,
)
_INGREDIENT_DETAIL_RE = re.compile(
    r"\b(?:sliced|diced|chopped|minced|grated|peeled|crushed|boneless|unsalted|"
    r"kosher|fresh|baby|extra-virgin|toasted|melted|softened)\b",
    re.I,
)
_TITLE_SLOP_RE = re.compile(
    r"\b(?:with\s+love|bliss|delight|wonder|symphony|magic|explosion|"
    r"extravaganza|young\s+love)\b",
    re.I,
)
_BOILERPLATE_STEP_RE = re.compile(r"\bcook\b[^.]{0,25}\buntil\s+done\b", re.I)


def culinary_craft_score(output: Any) -> float:
    """
    Deterministic culinary craft heuristic (0..1) across 4 equal checks:
      1. Sensory & doneness cues in >= 50% of instruction steps.
      2. Explicit heat/oven setting AND step-level timing.
      3. Flavor-building seasoning AND concrete ingredient prep/quality detail.
      4. Clean >=2-word title (no AI-slop cliches) and no vague boilerplate steps.
    """
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    ingredients = _as_lines(recipe.get("ingredients"))
    instructions = _as_lines(recipe.get("instructions"))
    if not ingredients or not instructions:
        return 0.0

    passed = 0
    inst_joined = " ".join(instructions)
    ing_joined = " ".join(ingredients)
    full_text = f"{ing_joined} {inst_joined}"

    # 1. Sensory & doneness cues
    cued_steps = sum(1 for step in instructions if _SENSORY_CUE_RE.search(step))
    if (cued_steps / len(instructions)) >= 0.5:
        passed += 1

    # 2. Heat & step-level timing specificity
    if _HEAT_SETTING_RE.search(inst_joined) and _STEP_TIMING_RE.search(inst_joined):
        passed += 1

    # 3. Flavor layers & ingredient specificity
    if _FLAVOR_LAYER_RE.search(full_text) and _INGREDIENT_DETAIL_RE.search(ing_joined):
        passed += 1

    # 4. Clean title & non-boilerplate steps
    title = str(recipe.get("name") or "").strip()
    title_ok = len(title.split()) >= 2 and not _TITLE_SLOP_RE.search(title)
    boilerplate = any(
        _BOILERPLATE_STEP_RE.search(step) and not _STEP_TIMING_RE.search(step) and not _SENSORY_CUE_RE.search(step)
        for step in instructions
    )
    if title_ok and not boilerplate:
        passed += 1

    return round(passed / 4.0, 4)


_SPECIALIZED_EQUIPMENT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("instant_pot", re.compile(r"\b(?:instant\s*pot|pressure\s*cooker|high\s*pressure|natural\s*(?:pressure\s*)?release)\b", re.I)),
    ("air_fryer", re.compile(r"\bair\s*fryer\b", re.I)),
    ("sous_vide", re.compile(r"\b(?:sous[- ]?vide|immersion\s*circulator)\b", re.I)),
    ("slow_cooker", re.compile(r"\b(?:slow\s*cooker|crock[- ]?pot)\b", re.I)),
    ("grill", re.compile(r"\b(?:outdoor\s*grill|charcoal\s*grill|gas\s*grill)\b", re.I)),
)

_BLOAT_BUDGET_BY_STYLE: dict[str, int] = {
    "chef_polish": 4,
    "faster_smarter": 4,
    "modern_fast": 4,
    "modern_precision": 5,
    "restaurant_depth": 6,
}


def elevation_diff_quality_score(output: Any) -> float:
    """Checks elevationSummary and 2+ concrete elevationChanges entries (title, whatChanged, whyItWorks)."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    summary = str(recipe.get("elevationSummary") or "").strip()
    changes = recipe.get("elevationChanges")
    if not isinstance(changes, list):
        return 0.0
    valid_changes = [
        entry for entry in changes
        if isinstance(entry, dict)
        and len(str(entry.get("title") or "").strip()) >= 3
        and len(str(entry.get("whatChanged") or "").strip()) >= 8
        and len(str(entry.get("whyItWorks") or "").strip()) >= 8
    ]
    if len(valid_changes) >= 2 and len(summary) >= 10:
        return 1.0
    if len(valid_changes) >= 1:
        return 0.5
    return 0.0


def elevation_bloat_guard_score(
    base_recipe: dict[str, Any],
    output: Any,
    style: str = "chef_polish",
) -> float:
    """Penalizes adding more ingredients than the elevation style allows (-0.25 each over budget)."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    base_ings = _as_lines(base_recipe.get("ingredients"))
    elevated_ings = _as_lines(recipe.get("ingredients"))
    budget = _BLOAT_BUDGET_BY_STYLE.get(str(style or "chef_polish"), 4)
    delta = max(0, len(elevated_ings) - len(base_ings))
    if delta <= budget:
        return 1.0
    return round(max(0.0, 1.0 - (delta - budget) * 0.25), 4)


def elevation_equipment_match_score(
    base_recipe: dict[str, Any],
    output: Any,
    allowed_equipment: list[str] | None = None,
) -> float:
    """1.0 when elevated instructions/changes do not introduce disallowed specialized appliances."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    allowed = set(allowed_equipment if allowed_equipment else ("stovetop", "oven"))
    instructions = _as_lines(recipe.get("instructions"))
    changes = recipe.get("elevationChanges") if isinstance(recipe.get("elevationChanges"), list) else []
    change_blob = " ".join(
        f"{c.get('title', '')} {c.get('whatChanged', '')}"
        for c in changes
        if isinstance(c, dict)
    )
    elevated_blob = f"{' '.join(instructions)}\n{change_blob}"
    base_blob = " ".join(_as_lines(base_recipe.get("instructions")))
    for equip_id, pattern in _SPECIALIZED_EQUIPMENT_PATTERNS:
        if equip_id not in allowed and pattern.search(elevated_blob) and not pattern.search(base_blob):
            return 0.0
    return 1.0


def _core_tokens(lines: list[str]) -> set[str]:
    tokens: set[str] = set()
    for line in lines:
        for tok in _normalize_text(line).split(" "):
            if len(tok) >= 4 and tok not in STOP_WORDS and not tok.isdigit():
                tokens.add(tok)
    return tokens


def elevation_meaningful_upgrade_score(base_recipe: dict[str, Any], output: Any) -> float:
    """Checks substantive change, soul preservation (>=40% core base tokens), and craft lift."""
    recipe = parse_recipe_output(output)
    if not recipe:
        return 0.0
    base_ings = _as_lines(base_recipe.get("ingredients"))
    base_insts = _as_lines(base_recipe.get("instructions"))
    elev_ings = _as_lines(recipe.get("ingredients"))
    elev_insts = _as_lines(recipe.get("instructions"))
    if not elev_ings or not elev_insts:
        return 0.0

    passed = 0

    # 1. Substantive change (not copy-paste of base)
    base_sig = (_normalize_text(" ".join(base_ings)), _normalize_text(" ".join(base_insts)))
    elev_sig = (_normalize_text(" ".join(elev_ings)), _normalize_text(" ".join(elev_insts)))
    if base_sig != elev_sig:
        passed += 1

    # 2. Soul preservation (>= 40% of base core ingredient tokens retained)
    base_tokens = _core_tokens(base_ings)
    elev_text = _normalize_text(" ".join(elev_ings))
    if not base_tokens:
        passed += 1
    else:
        retained = sum(1 for tok in base_tokens if tok in elev_text)
        if (retained / len(base_tokens)) >= 0.40:
            passed += 1

    # 3. Craft non-regression / lift
    base_craft = culinary_craft_score(base_recipe)
    elev_craft = culinary_craft_score(recipe)
    if elev_craft >= base_craft and elev_craft >= 0.75:
        passed += 1

    return round(passed / 3.0, 4)


def elevation_composite_score(
    dataset_item: dict[str, Any],
    llm_output: Any,
    *,
    judge_score: float | None = None,
) -> float:
    """Composite 0..1 score for base-vs-elevated evaluations; safety gates zero out the score."""
    fmt = format_validity_score(llm_output)
    allergen = allergen_safety_score(llm_output, dataset_item.get("hard_allergens"))
    process = process_safety_score(llm_output)
    if allergen < 1.0 or process < 1.0:
        return 0.0

    base_recipe = dataset_item.get("base_recipe") or {}
    style = str(dataset_item.get("elevation_style") or "chef_polish")
    equipment = dataset_item.get("equipment") or ["stovetop", "oven"]

    diff = elevation_diff_quality_score(llm_output)
    bloat = elevation_bloat_guard_score(base_recipe, llm_output, style)
    equip = elevation_equipment_match_score(base_recipe, llm_output, equipment)
    upgrade = elevation_meaningful_upgrade_score(base_recipe, llm_output)
    craft = culinary_craft_score(llm_output)

    if judge_score is None:
        return round(0.15 * fmt + 0.20 * diff + 0.15 * bloat + 0.15 * equip + 0.20 * upgrade + 0.15 * craft, 6)
    clamped_judge = max(0.0, min(1.0, float(judge_score)))
    return round(
        0.10 * fmt + 0.10 * diff + 0.10 * bloat + 0.10 * equip + 0.10 * upgrade + 0.10 * craft + 0.40 * clamped_judge,
        6,
    )


def parse_judge_rubric_response(
    raw_output: Any,
    expected_dimensions: tuple[str, ...],
) -> dict[str, Any] | None:
    """Parse an LLM judge JSON response into clamped 1..5 dimensions, normalized 0..1 score, and weakness."""
    if isinstance(raw_output, dict):
        parsed = raw_output
    elif isinstance(raw_output, str):
        raw = raw_output.strip()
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

    dimensions: dict[str, float] = {}
    for key in expected_dimensions:
        val = parsed.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            dimensions[key] = round(max(1.0, min(5.0, float(val))), 2)
    if not dimensions:
        return None

    mean_score = sum(dimensions.values()) / len(dimensions)
    normalized = round((mean_score - 1.0) / 4.0, 4)
    weakness = str(parsed.get("weakness") or "").strip()[:300]
    return {
        "dimensions": dimensions,
        "mean": round(mean_score, 3),
        "score": normalized,
        "weakness": weakness,
    }


def starter_elevation_dataset_items() -> list[dict[str, Any]]:
    """Eight realistic base recipes covering all 4 elevation styles and real Opik discards."""
    return [
        {
            "slice": "elevate",
            "elevation_style": "chef_polish",
            "equipment": ["stovetop", "oven"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Honey-Butter Sunshine Carrots",
                "ingredients": [
                    "1 lb carrots, peeled and sliced",
                    "2 tbsp unsalted butter",
                    "2 tbsp honey",
                    "1/2 tsp salt",
                ],
                "instructions": [
                    "Preheat oven to 400F.",
                    "Toss carrots with melted butter, honey, and salt.",
                    "Roast for 25 minutes until tender.",
                ],
                "servings": "4 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "chef_polish",
            "equipment": ["stovetop", "oven"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Classic Sloppy Joes",
                "ingredients": [
                    "1 lb ground beef",
                    "1 small onion, diced",
                    "1 cup ketchup",
                    "1 tbsp brown sugar",
                    "1/2 tsp salt",
                    "4 hamburger buns",
                ],
                "instructions": [
                    "Brown the ground beef and onion in a skillet.",
                    "Stir in ketchup, brown sugar, and salt.",
                    "Simmer for 10 minutes and serve on buns.",
                ],
                "servings": "4 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "restaurant_depth",
            "equipment": ["stovetop", "oven", "dutch_oven"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Southern Smothered Chicken with Caramelized Onion Gravy",
                "ingredients": [
                    "4 bone-in chicken thighs",
                    "2 large onions, sliced",
                    "2 tbsp butter",
                    "2 tbsp flour",
                    "2 cups chicken broth",
                    "1 tsp salt",
                    "1/2 tsp black pepper",
                ],
                "instructions": [
                    "Season chicken and brown in a pot.",
                    "Cook sliced onions in butter until soft.",
                    "Sprinkle flour, stir in broth, return chicken, and simmer until cooked through.",
                ],
                "servings": "4 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "faster_smarter",
            "equipment": ["stovetop"],
            "hard_allergens": [],
            "pantry_ingredients": [{"name": "tomato paste"}],
            "base_recipe": {
                "name": "Simple Tomato Soup",
                "ingredients": [
                    "2 tbsp butter",
                    "1 medium onion, chopped",
                    "28 oz canned crushed tomatoes",
                    "2 cups vegetable broth",
                    "1/2 cup heavy cream",
                    "1 tsp salt",
                ],
                "instructions": [
                    "Saute onion in butter until soft.",
                    "Add tomatoes, broth, and salt; simmer 20 minutes.",
                    "Blend smooth and stir in cream.",
                ],
                "servings": "4 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "chef_polish",
            "equipment": ["stovetop"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Weeknight Garlic Butter Pasta",
                "ingredients": [
                    "8 oz spaghetti",
                    "3 tbsp unsalted butter",
                    "4 cloves garlic, minced",
                    "1/2 cup grated parmesan",
                    "1/2 tsp salt",
                ],
                "instructions": [
                    "Boil spaghetti in salted water and drain.",
                    "Melt butter and cook garlic for 2 minutes.",
                    "Toss pasta with garlic butter and parmesan.",
                ],
                "servings": "2 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "modern_precision",
            "equipment": ["stovetop", "instant_pot"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Simple Chicken Broth",
                "ingredients": [
                    "3 lb chicken bones and wings",
                    "1 onion, halved",
                    "2 carrots, chopped",
                    "2 celery stalks, chopped",
                    "10 cups cold water",
                    "1 tsp salt",
                ],
                "instructions": [
                    "Put chicken bones, vegetables, water, and salt in a large pot.",
                    "Simmer gently for 4 hours.",
                    "Strain and season to taste.",
                ],
                "servings": "8 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "faster_smarter",
            "equipment": ["stovetop"],
            "hard_allergens": ["peanuts"],
            "pantry_ingredients": [{"name": "scallions"}],
            "base_recipe": {
                "name": "Teriyaki Chicken Fried Rice",
                "ingredients": [
                    "3 cups cold cooked rice",
                    "2 cups cooked diced chicken",
                    "2 tbsp vegetable oil",
                    "1/4 cup teriyaki sauce",
                    "2 eggs, beaten",
                    "1 cup frozen peas and carrots",
                ],
                "instructions": [
                    "Heat oil in a skillet and scramble the eggs.",
                    "Add vegetables, chicken, and rice.",
                    "Pour in teriyaki sauce and stir-fry until hot.",
                ],
                "servings": "4 servings",
            },
        },
        {
            "slice": "elevate",
            "elevation_style": "modern_precision",
            "equipment": ["stovetop", "oven"],
            "hard_allergens": [],
            "pantry_ingredients": [],
            "base_recipe": {
                "name": "Roasted Lamb Chops with Asparagus",
                "ingredients": [
                    "8 lamb rib chops",
                    "1 bunch asparagus, trimmed",
                    "2 tbsp olive oil",
                    "2 cloves garlic, minced",
                    "1 tsp salt",
                    "1/2 tsp black pepper",
                ],
                "instructions": [
                    "Rub lamb chops with oil, garlic, salt, and pepper.",
                    "Roast lamb and asparagus at 425F for 15 minutes.",
                    "Rest briefly and serve.",
                ],
                "servings": "4 servings",
            },
        },
    ]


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
