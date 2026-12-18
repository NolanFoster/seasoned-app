# Household measure grams v1

`shared/household-measure-v1.js` is a deterministic resolver for nutrition weights. A household measure becomes grams only through an exact `(canonical_id, form, unit)` row in the authored subset. The current canonical ID is the exact FoodData Central food code returned by the selected grounding candidate; ingredient names and density substrings are never used as row keys.

The subset is intentionally small and versioned as `household-measure-grams-v1`:

| FDC food code | FoodData Central record                                           | Unit       | Grams per unit | Portion source                                                                       |
| ------------- | ----------------------------------------------------------------- | ---------- | -------------: | ------------------------------------------------------------------------------------ |
| `168936`      | Wheat flour, white, all-purpose, enriched, unbleached (SR Legacy) | US cup     |            125 | [FDC 168936](https://fdc.nal.usda.gov/food-details/168936/nutrients), `foodPortions` |
| `169655`      | Sugars, granulated (SR Legacy)                                    | US cup     |            200 | [FDC 169655](https://fdc.nal.usda.gov/food-details/169655/nutrients), `foodPortions` |
| `173410`      | Butter, salted (SR Legacy)                                        | tablespoon |           14.2 | [FDC 173410](https://fdc.nal.usda.gov/food-details/173410/nutrients), `foodPortions` |

The table is bundled with the application. It does not fetch FDC portion data at request time, interpolate between rows, or infer a row from a display name. Foods and forms not present in the table abstain. A stated mass unit (`g`, `kg`, `oz`, `lb`, and supported aliases) bypasses the table and stays on the direct mass-conversion path.

## Resolver and rollout

`resolveMeasureGrams({ canonicalId, form, quantity, unit, rawLine, grams, weightGrams, modelGrams })` returns either grams with `measure_basis: 'mass'` or `'tabled'`, or `measure_basis: 'measure_unlocked'` with no grams. The tabled result includes its row ID, source, and `table_version`. `measureAllowsRetention(basis)` is true only for `mass` and `tabled`, so downstream cooked-micronutrient retention must not run on an unlocked or legacy-only measure.

The `household_measure_grams_v1` rollout flag is **off by default**. The recipe-save worker accepts `HOUSEHOLD_MEASURE_GRAMS_V1` or `household_measure_grams_v1`:

- `off` (default): preserve the existing nutrition output.
- `shadow`: resolve and log each measure decision, canonical ID, matched row, and legacy grams, but preserve the existing visible grams and nutrition output.
- `on` (or `true` / `1`): use only the exact mass or tabled result; an unlocked line contributes no nutrients and remains in the ingredient coverage denominator with reason `measure_unlocked`.

The shadow logger is injected by the worker and is best-effort; a logging failure never changes nutrition calculation. The display does not switch to table-resolved values unless the flag is explicitly enabled. All rows must remain part of the versioned fixture pack before rollout changes.

## Unbounded lines and model weights

The resolver refuses unbounded or unknown measures such as `to taste`, `pinch`, `dash`, `handful`, `for frying`, `for greasing`, `as needed`, `to coat`, `a few`, `some`, `splash`, `glug`, and the parser's generic `unit` when no exact authored row applies. A number attached to these measures does not make it a mass.

A leading count with an explicit parenthetical mass uses the mass inside the parentheses, not the count of packages. For example, `1 (14 ounce) can diced tomatoes` resolves to `14 × 28.3495 = 396.893 g`; malformed parenthetical mass syntax abstains. A plain `1 can` has no implied can size. Model-provided `grams`, `weightGrams`, `modelGrams`, or a trailing gram note cannot create a lock: if a table or mass lock exists and any note differs by more than 0.5 g, the line abstains; a matching note is ignored as a source.

## Fixture expectations

- A table hit is exact by food code, form, and unit and returns the row's version.
- A non-mass unit without an exact row never receives water density, substring density, or a generic count weight.
- `2 carrots`, `salt to taste`, `1 pinch salt`, and `1 can` remain uncertain; no zero or invented grams are stored.
- Parenthetical mass uses the package's stated mass once, not the leading package count.
- A model gram mismatch abstains rather than averaging with the table.
- Unlocked ingredients remain in `coverage_pct`'s denominator and do not reach composition gap-fill.
- `measureAllowsRetention('measure_unlocked')` and `measureAllowsRetention(undefined)` are false.

The USDA portion records describe food-specific household weights; the static subset is not a claim of direct measurement for every prepared portion. Nutrition remains an estimate, and the output is not medical advice.
