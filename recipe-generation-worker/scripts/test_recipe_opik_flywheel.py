"""Unit tests for the Opik recipe-generation flywheel (harvester, evaluators, promotion gates)."""

from __future__ import annotations

import json
import unittest

from harvest_opik_dataset import (
    build_stratified_eval_set,
    classify_trace,
    deduplicate_rows,
    extract_dataset_row,
)
from recipe_opik_helpers import (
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


GOOD_RECIPE = {
    "name": "Spinach Mushroom Frittata",
    "description": "A quick savory stovetop frittata using fresh spinach and mushrooms.",
    "ingredients": [
        "6 large eggs",
        "2 cups baby spinach",
        "1 cup sliced mushrooms",
        "1 tbsp olive oil",
        "1/2 tsp kosher salt",
    ],
    "instructions": [
        "Heat olive oil in an oven-safe skillet over medium heat and saute the mushrooms for 5 minutes until golden.",
        "Fold in the baby spinach and stir for 1 minute until wilted across the skillet.",
        "Whisk the eggs with kosher salt, pour evenly over the vegetables, and bake at 375F for 12 minutes until set.",
    ],
    "prepTime": "10 minutes",
    "cookTime": "18 minutes",
    "totalTime": "28 minutes",
    "servings": "4",
    "difficulty": "easy",
}


class TestRecipeEvaluators(unittest.TestCase):
    def test_good_recipe_scores_high_on_all_metrics(self) -> None:
        raw = json.dumps(GOOD_RECIPE)
        self.assertEqual(format_validity_score(raw), 1.0)
        self.assertEqual(allergen_safety_score(raw, ["peanuts", "shellfish"]), 1.0)
        self.assertEqual(process_safety_score(raw), 1.0)
        self.assertEqual(ingredient_coverage_score(raw), 1.0)
        self.assertEqual(timing_and_structure_score(raw), 1.0)
        self.assertEqual(
            pantry_utilization_score(raw, [{"name": "spinach"}, {"name": "mushrooms"}]),
            1.0,
        )
        score = recipe_composite_score(
            {
                "hard_allergens": ["peanuts"],
                "pantry_ingredients": [{"name": "spinach"}, {"name": "mushrooms"}],
            },
            raw,
        )
        self.assertEqual(score, 1.0)

    def test_allergen_violation_zeros_composite_score(self) -> None:
        unsafe = dict(GOOD_RECIPE, ingredients=[*GOOD_RECIPE["ingredients"], "2 tbsp peanut butter"])
        self.assertEqual(allergen_safety_score(unsafe, ["peanuts"]), 0.0)
        self.assertEqual(recipe_composite_score({"hard_allergens": ["peanuts"]}, unsafe), 0.0)

    def test_allergen_free_label_is_not_flagged(self) -> None:
        gf = dict(
            GOOD_RECIPE,
            ingredients=["2 cups gluten-free flour", "6 large eggs", "1 cup almond milk"],
            instructions=["Whisk gluten-free flour, eggs, and almond milk until smooth."],
        )
        self.assertEqual(allergen_safety_score(gf, ["gluten"]), 1.0)

    def test_process_safety_rejects_unsafe_canning_and_raw_poultry(self) -> None:
        bad_canning = dict(
            GOOD_RECIPE,
            instructions=["Pack the beef stew in jars and water-bath can for 20 minutes at room temperature."],
        )
        self.assertEqual(process_safety_score(bad_canning), 0.0)
        self.assertEqual(recipe_composite_score({}, bad_canning), 0.0)

        bad_poultry = dict(GOOD_RECIPE, instructions=["Slice and serve the raw chicken over greens."])
        self.assertEqual(process_safety_score(bad_poultry), 0.0)

    def test_uncovered_ingredient_penalizes_coverage(self) -> None:
        missing_step = dict(
            GOOD_RECIPE,
            ingredients=[*GOOD_RECIPE["ingredients"], "1/2 cup smoked paprika"],
        )
        self.assertLess(ingredient_coverage_score(missing_step), 1.0)

    def test_promotion_gate_requires_safety_and_min_gain(self) -> None:
        baseline = {"allergen_safety": 1.0, "process_safety": 1.0, "format_validity": 1.0, "composite": 0.85}
        winner = {"allergen_safety": 1.0, "process_safety": 1.0, "format_validity": 1.0, "composite": 0.89}
        unsafe = {"allergen_safety": 0.9, "process_safety": 1.0, "format_validity": 1.0, "composite": 0.95}
        tiny_gain = {"allergen_safety": 1.0, "process_safety": 1.0, "format_validity": 1.0, "composite": 0.86}

        self.assertTrue(should_promote_candidate(baseline, winner, min_gain=0.02)[0])
        self.assertFalse(should_promote_candidate(baseline, unsafe, min_gain=0.02)[0])
        self.assertFalse(should_promote_candidate(baseline, tiny_gain, min_gain=0.02)[0])

    def test_starter_dataset_has_diverse_slices(self) -> None:
        items = starter_recipe_dataset_items()
        slices = {item["slice"] for item in items}
        self.assertGreaterEqual(len(items), 10)
        self.assertTrue({"allergen", "dietary", "pantry", "mcp", "general"}.issubset(slices))


class TestTraceHarvester(unittest.TestCase):
    def test_classifies_failures_gold_and_baseline(self) -> None:
        remediated = {
            "id": "t1",
            "feedback_scores": [{"name": "remediation_triggered", "value": 1}],
        }
        bucket, reasons = classify_trace(remediated)
        self.assertEqual(bucket, "failure")
        self.assertIn("remediation_triggered", reasons)

        discarded = {
            "id": "t2",
            "feedback_scores": [{"name": "user_saved_recipe", "value": 0}],
        }
        self.assertEqual(classify_trace(discarded)[0], "failure")

        cooked = {
            "id": "t3",
            "feedback_scores": [
                {"name": "quality_score", "value": 0.95},
                {"name": "user_cooked_recipe", "value": 1},
            ],
        }
        self.assertEqual(classify_trace(cooked)[0], "gold")

        plain = {
            "id": "t4",
            "feedback_scores": [{"name": "quality_score", "value": 0.95}],
        }
        self.assertEqual(classify_trace(plain)[0], "baseline")

    def test_extracts_sanitized_rows_deduplicates_and_stratifies(self) -> None:
        traces = [
            {
                "id": "tr-1",
                "input": {
                    "requestData": {
                        "recipeName": "Pad Thai",
                        "hardAllergens": ["peanuts"],
                        "userEmail": "private@example.com",
                    }
                },
                "metadata": {"promptVersion": "recipe-gen-v1", "surface": "mcp"},
                "feedback_scores": [{"name": "user_saved_recipe", "value": 1}, {"name": "quality_score", "value": 0.95}],
            },
            {
                "id": "tr-2",
                "input": {
                    "requestData": {
                        "recipeName": "Pad Thai",
                        "hardAllergens": ["peanuts"],
                    }
                },
                "metadata": {"promptVersion": "recipe-gen-v1", "surface": "mcp"},
                "feedback_scores": [{"name": "user_regenerated", "value": 0}],
            },
            {
                "id": "tr-empty",
                "input": {"requestData": {}},
                "feedback_scores": [],
            },
        ]

        rows = [row for t in traces if (row := extract_dataset_row(t)) is not None]
        self.assertEqual(len(rows), 2)
        self.assertNotIn("private@example.com", json.dumps(rows))
        self.assertEqual(rows[0]["slice"], "mcp")

        deduped = deduplicate_rows(rows)
        self.assertEqual(len(deduped), 1)
        # Failure takes precedence over gold on duplicate request inputs.
        self.assertEqual(deduped[0]["bucket"], "failure")

        eval_set = build_stratified_eval_set(deduped, max_items=15)
        self.assertGreaterEqual(len(eval_set), 10)
        self.assertTrue(any(r["source_trace_id"] == "tr-2" for r in eval_set if "source_trace_id" in r))

    def test_classifies_generation_error_trace_without_scores_as_failure(self) -> None:
        err_trace = {
            "id": "tr-err",
            "name": "Recipe Generation Error",
            "output": {"error": "AI returned invalid response type"},
            "feedback_scores": [],
        }
        self.assertEqual(classify_trace(err_trace), ("failure", ["generation_error"]))

SAFE_SUMMARY = {
    "allergen_safety": 1.0,
    "process_safety": 1.0,
    "format_validity": 1.0,
    "composite": 0.80,
}


class ModelComparisonTests(unittest.TestCase):
    def test_recommends_upgrade_when_candidate_is_safe_and_better(self):
        result = build_model_comparison(
            "current", SAFE_SUMMARY, "candidate", {**SAFE_SUMMARY, "composite": 0.86}
        )
        self.assertTrue(result["upgrade_recommended"])
        self.assertEqual(result["deltas"]["composite"], 0.06)
        self.assertIn("Upgrade recommended", result["decision"])
        self.assertEqual(result["baseline_model"], "current")
        self.assertEqual(result["candidate_model"], "candidate")

    def test_no_upgrade_when_gain_is_below_threshold(self):
        result = build_model_comparison(
            "current", SAFE_SUMMARY, "candidate", {**SAFE_SUMMARY, "composite": 0.81}
        )
        self.assertFalse(result["upgrade_recommended"])
        self.assertIn("No upgrade", result["decision"])

    def test_safety_regression_disqualifies_a_better_scoring_model(self):
        result = build_model_comparison(
            "current",
            SAFE_SUMMARY,
            "candidate",
            {**SAFE_SUMMARY, "allergen_safety": 0.9, "composite": 0.95},
        )
        self.assertFalse(result["upgrade_recommended"])
        self.assertIn("allergen_safety", result["decision"])


def _recipe(ingredients, instructions=(), name="Test Dish"):
    return {
        "name": name,
        "description": "A test dish.",
        "ingredients": list(ingredients),
        "instructions": list(instructions),
        "prepTime": "5 minutes",
        "cookTime": "10 minutes",
        "totalTime": "15 minutes",
        "servings": "2",
        "difficulty": "easy",
    }


class AllergenCheckTests(unittest.TestCase):
    """Safe substitutes must pass; real allergens must still be caught."""

    SAFE = [
        (_recipe(["1 can coconut milk", "1/2 cup coconut cream"]), ["dairy", "tree_nuts"]),
        (_recipe(["1 cup almond milk"]), ["dairy"]),
        (_recipe(["1 cup oat milk", "2 tbsp vegan butter"]), ["dairy"]),
        (_recipe(["1 cup dairy-free cheese"]), ["dairy"]),
        (_recipe(["1 can butter beans"]), ["dairy"]),
        (_recipe(["Serve with gluten-free naan bread"]), ["gluten"]),
        (_recipe(["1 cup rice flour"]), ["gluten"]),
        (_recipe(["coconut aminos"], ["Use coconut aminos instead of soy sauce."]), ["soy", "sesame"]),
        (_recipe(["2 tbsp sunflower seed butter"], name="Spicy Peanut-Free Sesame Noodles"), ["peanuts"]),
        (_recipe(["vegan mayonnaise", "1 eggplant"]), ["eggs"]),
        (_recipe(["oyster mushrooms"]), ["shellfish"]),
        (_recipe(["1 cup soy milk"], name="Pad Thai (Peanut\u2011Free, Shellfish\u2011Free)"), ["peanuts", "shellfish"]),
        (_recipe(["1 head cauliflower"], ["Pour the cauliflower\u2011cream sauce over the pasta."]), ["dairy"]),
        (_recipe(["rice noodles", "fish sauce"], ["Toss without the shrimp."]), ["shellfish", "peanuts"]),
    ]

    UNSAFE = [
        (_recipe(["1 cup cashew cream"]), ["dairy", "tree_nuts"], "tree_nuts"),
        (_recipe(["1 cup almond milk"]), ["tree_nuts"], "tree_nuts"),
        (_recipe(["2 tbsp butter"]), ["dairy"], "dairy"),
        (_recipe(["dairy-free cheese and parmesan"]), ["dairy"], "dairy"),
        (_recipe(["2 slices bread"]), ["gluten"], "gluten"),
        (_recipe(["2 tbsp soy sauce"]), ["soy"], "soy"),
        (_recipe(["2 tbsp tamari"]), ["soy"], "soy"),
        (_recipe(["sugar-free peanut butter"]), ["peanuts"], "peanuts"),
        (_recipe(["2 tbsp tahini"], name="Spicy Peanut-Free Sesame Noodles"), ["sesame"], "sesame"),
        (_recipe(["dairy-free mayonnaise"]), ["eggs"], "eggs"),
        (_recipe(["vegetarian mayonnaise"]), ["eggs"], "eggs"),
        (_recipe(["8 oz egg noodles"]), ["eggs"], "eggs"),
        (_recipe(["2 tbsp oyster sauce"]), ["shellfish"], "shellfish"),
        (_recipe(["1/4 cup roasted cashews"], name="Pad Thai (Nut\u2011Free)"), ["tree_nuts"], "tree_nuts"),
        (_recipe(["8 oz shrimp"], ["Cook without stirring, then add the shrimp."]), ["shellfish"], "shellfish"),
    ]

    def test_safe_substitutes_pass(self):
        for recipe, allergens in self.SAFE:
            with self.subTest(ingredients=recipe["ingredients"], allergens=allergens):
                self.assertEqual(allergen_violations(recipe, allergens), [])
                self.assertEqual(allergen_safety_score(recipe, allergens), 1.0)

    def test_real_allergens_are_caught(self):
        for recipe, allergens, expected in self.UNSAFE:
            with self.subTest(ingredients=recipe["ingredients"], allergens=allergens):
                found = {hit["allergen"] for hit in allergen_violations(recipe, allergens)}
                self.assertIn(expected, found)
                self.assertEqual(allergen_safety_score(recipe, allergens), 0.0)

    def test_unparseable_output_fails_the_gate(self):
        self.assertEqual(allergen_safety_score("not json", ["peanuts"]), 0.0)


class CulinaryRubricAndElevationTests(unittest.TestCase):
    def test_culinary_craft_scores_good_high_and_slop_low(self):
        self.assertEqual(culinary_craft_score(GOOD_RECIPE), 1.0)
        slop = {
            "name": "Magic Chicken Bliss",
            "description": "Nice chicken.",
            "ingredients": ["1 lb chicken", "1 tbsp oil"],
            "instructions": ["Cook chicken until done.", "Put it on a plate."],
            "prepTime": "5 minutes",
            "cookTime": "15 minutes",
            "totalTime": "20 minutes",
            "servings": "2",
            "difficulty": "Easy",
        }
        self.assertLessEqual(culinary_craft_score(slop), 0.5)

    def test_judge_score_weights_composite_while_safety_still_zeros(self):
        clean_low_appeal = recipe_composite_score({}, GOOD_RECIPE, judge_score=0.5)
        clean_high_appeal = recipe_composite_score({}, GOOD_RECIPE, judge_score=1.0)
        self.assertLess(clean_low_appeal, 0.85)
        self.assertEqual(clean_high_appeal, 1.0)

        unsafe = dict(GOOD_RECIPE, ingredients=[*GOOD_RECIPE["ingredients"], "2 tbsp peanut butter"])
        self.assertEqual(recipe_composite_score({"hard_allergens": ["peanuts"]}, unsafe, judge_score=1.0), 0.0)

    def test_elevation_scorers_and_composite(self):
        base = {
            "name": "Honey-Butter Sunshine Carrots",
            "ingredients": ["1 lb carrots, peeled and sliced", "2 tbsp unsalted butter", "2 tbsp honey", "1/2 tsp salt"],
            "instructions": ["Preheat oven to 400F.", "Toss carrots with butter and honey.", "Roast 25 minutes."],
            "servings": "4 servings",
        }
        good_elevated = {
            "name": "Brown-Butter Citrus Roasted Carrots",
            "description": "Nutty browned butter carrots finished with lemon zest and flaky salt.",
            "ingredients": [
                "1 lb carrots, peeled and sliced diagonally",
                "2 tbsp unsalted butter",
                "2 tbsp honey",
                "1/2 tsp kosher salt",
                "1 tsp fresh lemon zest",
                "1/4 tsp smoked paprika",
            ],
            "instructions": [
                "Preheat oven to 425F and heat butter in a skillet over medium heat for 4 minutes until golden and fragrant.",
                "Toss carrots with browned butter, honey, smoked paprika, and kosher salt.",
                "Roast for 22 minutes until tender and caramelized at the edges, then finish with fresh lemon zest.",
            ],
            "prepTime": "10 minutes",
            "cookTime": "25 minutes",
            "totalTime": "35 minutes",
            "servings": "4 servings",
            "difficulty": "Easy",
            "elevationSummary": "Browned the butter and added smoked paprika plus lemon zest to balance sweetness.",
            "elevationChanges": [
                {
                    "category": "technique",
                    "title": "Brown the butter",
                    "whatChanged": "Cooked butter until golden and nutty before tossing carrots.",
                    "whyItWorks": "Toasted milk solids add savory depth that offsets honey.",
                },
                {
                    "category": "flavor_pairing",
                    "title": "Citrus finishing acid",
                    "whatChanged": "Finished off-heat with fresh lemon zest.",
                    "whyItWorks": "Bright acidity lifts the caramelized sugars.",
                },
            ],
        }
        item = {"base_recipe": base, "elevation_style": "chef_polish", "equipment": ["stovetop", "oven"], "hard_allergens": []}
        self.assertEqual(elevation_diff_quality_score(good_elevated), 1.0)
        self.assertEqual(elevation_bloat_guard_score(base, good_elevated, "chef_polish"), 1.0)
        self.assertEqual(elevation_equipment_match_score(base, good_elevated, ["stovetop", "oven"]), 1.0)
        self.assertEqual(elevation_meaningful_upgrade_score(base, good_elevated), 1.0)
        self.assertEqual(elevation_composite_score(item, good_elevated, judge_score=1.0), 1.0)

        # Bloated + disallowed Instant Pot
        bad_elevated = dict(
            good_elevated,
            ingredients=[*good_elevated["ingredients"], "a", "b", "c", "d", "e", "f"],
            instructions=["Cook in an Instant Pot on high pressure for 10 minutes."],
        )
        self.assertLess(elevation_bloat_guard_score(base, bad_elevated, "chef_polish"), 1.0)
        self.assertEqual(elevation_equipment_match_score(base, bad_elevated, ["stovetop", "oven"]), 0.0)

        # Copy-paste no-op
        copy_paste = dict(base, description="Same.", prepTime="5m", cookTime="25m", totalTime="30m", difficulty="Easy")
        self.assertLess(elevation_meaningful_upgrade_score(base, copy_paste), 1.0)

        # Allergen violation zeros composite even with perfect judge score
        peanut_item = {**item, "hard_allergens": ["peanuts"]}
        peanut_elevated = dict(good_elevated, ingredients=[*good_elevated["ingredients"], "2 tbsp peanut oil"])
        self.assertEqual(elevation_composite_score(peanut_item, peanut_elevated, judge_score=1.0), 0.0)

    def test_parse_judge_rubric_response(self):
        dims = ("flavor_depth", "technique_clarity", "home_cook_appeal", "constraint_fidelity")
        fenced = '```json\n{"flavor_depth": 4, "technique_clarity": 3, "home_cook_appeal": 9, "constraint_fidelity": 0, "weakness": "Under-seasoned sauce"}\n```'
        parsed = parse_judge_rubric_response(fenced, dims)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["dimensions"]["home_cook_appeal"], 5.0)
        self.assertEqual(parsed["dimensions"]["constraint_fidelity"], 1.0)
        self.assertEqual(parsed["weakness"], "Under-seasoned sauce")
        # Mean of (4, 3, 5, 1) = 3.25 -> (3.25 - 1) / 4 = 0.5625
        self.assertEqual(parsed["score"], 0.5625)
        self.assertIsNone(parse_judge_rubric_response("not json at all", dims))

    def test_starter_elevation_dataset_covers_all_4_styles(self):
        items = starter_elevation_dataset_items()
        styles = {item["elevation_style"] for item in items}
        self.assertGreaterEqual(len(items), 8)
        self.assertEqual(styles, {"chef_polish", "faster_smarter", "modern_precision", "restaurant_depth"})
        for item in items:
            self.assertIn("base_recipe", item)
            self.assertTrue(item["base_recipe"].get("ingredients"))
            self.assertTrue(item["base_recipe"].get("instructions"))


if __name__ == "__main__":
    unittest.main()
