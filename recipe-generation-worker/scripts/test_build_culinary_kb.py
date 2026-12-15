import tempfile
import unittest
from pathlib import Path

from build_culinary_kb import (
    clean_compound_name,
    clean_ingredient_name,
    detect_allergens,
    extract_food_science_rows,
    generate_seed_sql_files,
    is_self_derivative,
)


class BuildCulinaryKbTests(unittest.TestCase):
    def test_detect_allergens_covers_major_food_allergens(self):
        self.assertEqual(detect_allergens("parmesan cheese"), ["milk"])
        self.assertEqual(detect_allergens("toasted almonds"), ["tree_nuts"])
        self.assertEqual(detect_allergens("anchovy paste"), ["fish"])
        self.assertEqual(detect_allergens("white miso"), ["soy"])
        self.assertEqual(detect_allergens("tahini"), ["sesame"])
        self.assertEqual(detect_allergens("crushed peanuts"), ["peanuts"])
        self.assertEqual(detect_allergens("panko breadcrumbs"), ["wheat"])
        self.assertEqual(detect_allergens("poached egg yolk"), ["eggs"])
        self.assertEqual(detect_allergens("scallop"), ["shellfish"])
        self.assertEqual(detect_allergens("oyster mushroom"), [])
        self.assertEqual(detect_allergens("water chestnut"), [])
        self.assertEqual(detect_allergens("soy sauce"), ["wheat", "soy"])
        self.assertEqual(detect_allergens("teriyaki sauce"), ["wheat", "soy"])
        self.assertEqual(detect_allergens("hoisin sauce"), ["wheat", "soy", "sesame"])
        self.assertEqual(detect_allergens("pesto"), ["milk", "tree_nuts"])
        self.assertEqual(detect_allergens("fresh thyme"), [])

    def test_clean_ingredient_and_compound_names(self):
        self.assertEqual(clean_ingredient_name("apple_cider_vinegar"), "apple cider vinegar")
        self.assertIsNone(clean_ingredient_name("2%_milk"))
        self.assertIsNone(clean_ingredient_name("canned_tomatoes"))
        self.assertIsNone(clean_ingredient_name("salt"))
        self.assertIsNone(clean_ingredient_name("one_two_three_four"))

        self.assertEqual(clean_compound_name("3,4-Dihydroxybenzoic_Acid"), "3,4-Dihydroxybenzoic Acid")
        self.assertIsNone(clean_compound_name("CID_644104"))

    def test_self_derivative_filter(self):
        self.assertTrue(is_self_derivative("duck", "duck stock"))
        self.assertTrue(is_self_derivative("fennel", "fennel seed"))
        self.assertTrue(is_self_derivative("chocolate", "cocoa powder"))
        self.assertFalse(is_self_derivative("strawberry", "rhubarb"))
        self.assertFalse(is_self_derivative("lamb", "coriander"))

    def test_extract_food_science_rows_and_generate_sql(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nodes_csv = root / "nodes.csv"
            edges_csv = root / "edges.csv"
            out_dir = root / "sql"

            nodes_csv.write_text(
                "node_id,name,id,node_type,is_hub\n"
                "1,strawberry,,ingredient,hub\n"
                "2,rhubarb,,ingredient,hub\n"
                "3,black_pepper,,ingredient,hub\n"
                "4,mascarpone,,ingredient,hub\n"
                "5,strawberry_jam,,ingredient,hub\n"
                "10,benzaldehyde,,compound,\n"
                "11,CID_12345,,compound,\n",
                encoding="utf-8",
            )
            edges_csv.write_text(
                "id_1,id_2,score,edge_type\n"
                "1,2,0.34,ingr-ingr\n"
                "1,3,0.21,ingr-ingr\n"
                "1,4,0.29,ingr-ingr\n"
                "1,5,0.45,ingr-ingr\n"
                "1,10,1.0,ingr-fcomp\n"
                "2,10,1.0,ingr-fcomp\n"
                "1,11,1.0,ingr-fcomp\n"
                "2,11,1.0,ingr-fcomp\n",
                encoding="utf-8",
            )

            rows = extract_food_science_rows(nodes_csv, edges_csv, min_pmi=0.16, max_per_anchor=5)
            strawberry_rows = [r for r in rows if r["anchor_norm"] == "strawberry"]
            paired_names = [r["paired_item"] for r in strawberry_rows]

            self.assertIn("rhubarb", paired_names)
            self.assertIn("mascarpone", paired_names)
            # Self-derivative excluded
            self.assertNotIn("strawberry jam", paired_names)

            rhubarb_row = next(r for r in strawberry_rows if r["paired_item"] == "rhubarb")
            self.assertEqual(rhubarb_row["shared_compounds"], 1)
            self.assertEqual(rhubarb_row["top_compounds"], "benzaldehyde")

            mascarpone_row = next(r for r in strawberry_rows if r["paired_item"] == "mascarpone")
            self.assertEqual(mascarpone_row["allergens"], ["milk"])

            summary = generate_seed_sql_files(
                affinities=[{"id": "strawberry", "aliases": ["strawberry"], "roles": {"acid": [{"item": "balsamic", "note": "brightens", "allergens": []}]}, "cuisineBridges": {}}],
                techniques=[{"id": "t1", "name": "Tech", "category": "modern", "appliesTo": ["roast_bake"], "requiredEquipment": [], "timeImpact": "same", "skillLevel": "beginner", "whenToUse": "when", "parameters": "params", "whyItWorks": "why", "safetyNotes": "safe"}],
                food_science_rows=rows,
                output_dir=out_dir,
            )
            self.assertEqual(summary["curated_anchors"], 1)
            self.assertEqual(summary["culinary_techniques"], 1)
            self.assertEqual(summary["food_science_rows"], len(rows))
            sql_contents = (out_dir / "seed_01_food_science.sql").read_text(encoding="utf-8")
            self.assertNotIn("BEGIN TRANSACTION", sql_contents)
            self.assertIn("INSERT OR REPLACE INTO food_science_pairings", sql_contents)


if __name__ == "__main__":
    unittest.main()
