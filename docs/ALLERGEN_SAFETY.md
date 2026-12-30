# Allergen safety

Seasoned treats allergy preferences as a safety constraint, not as a recipe
label. The shared `shared/allergen-graph.js` module detects the FDA major
allergen set (milk, eggs, fish, shellfish, tree nuts, peanuts, wheat, soy, and
sesame) using canonical IDs and explainable ingredient synonyms.

This covers *ingredient* risk. Risk from a *technique* — home canning,
fermentation, oil infusion, wild forage identification — is handled separately
by the food-process gates in `docs/FOOD_PROCESS_SAFETY.md`. When both fire,
allergens are reported as the primary failure and the process summary is
returned alongside.

## Request flow

1. Culinary profile and request overrides are normalized by
   `buildGenerationConstraints`.
2. The generation worker adds hard allergens to retrieval and model prompts.
   Similar recipes containing a blocked allergen are excluded before they can
   become model context.
3. Generated and elevated recipes are checked after the model response is
   normalized. The response includes `allergenSummary` and
   `allergenValidation: "PASSED"` only after the check succeeds.
4. The recommendation worker accepts the same `hardAllergens`/profile input.
   It only returns recipes with ingredient data that pass the shared checker;
   name-only fallbacks and unverified AI-only names are omitted when a hard
   allergen policy is active.

## Fail-closed behavior

A recipe containing a requested hard allergen is never returned. The generate
endpoint responds with HTTP `422` and a payload like:

```json
{
  "error": "Recipe failed allergen safety validation",
  "code": "ALLERGEN_SAFETY_BLOCK",
  "allergenSummary": {
    "checked": true,
    "safe": false,
    "contains": ["peanuts"],
    "blocked": ["peanuts"],
    "may_contain_uncertain": []
  }
}
```

Opaque terms such as broth, seasoning blends, natural flavors, chili oil or chili
crisp, store-bought wonton, gyoza or egg roll wrappers, and shared
facility statements are reported in `may_contain_uncertain`. When a user has
any hard allergen configured, uncertainty also fails closed so it cannot be
silently mistaken for an allergen-free result. Custom hard-allergen tags that
are outside the canonical graph are likewise marked unverified.

The summary also exposes `needs_review` and `review_reasons`. This is distinct
from a detected conflict: it means the abstract recipe could not be completely
verified (for example, it contains an opaque packaged-ingredient term or lacks
an ingredient list). Ingredient objects and recipe instructions are scanned as
well as plain ingredient strings so an additive mentioned only in a step cannot
silently bypass the graph. A `needs_review` result is never presented as a
positive safety clearance.

When a hard-allergen warning is active, the same notice is shown on the recipe
card and at cooking-mode entry. A recipe with an unresolved failed check cannot
be added to the meal planner. When the only open question is an opaque
ingredient, the cook can resolve it by confirming they checked the label for
their saved allergens. That confirmation lasts while the recipe is open and is
asked for again if the recipe or the saved allergens change. A detected
allergen, missing ingredient data, or an unmapped custom allergen cannot be
confirmed away. Clipped recipes are annotated for the current
profile and remain explicitly subject to label and cross-contact verification;
clipping does not turn a graph result into a medical or product-level guarantee.

Every summary is an audit aid, not a medical guarantee. The app should continue
to display a clear reminder that AI can miss allergens and cross-contact and
that users must verify packaging and preparation conditions with the
manufacturer or a qualified professional.

## Adding synonyms

Add a lowercase term to `ALLERGEN_TERMS` in `shared/allergen-graph.js`, then add
a focused test demonstrating the ingredient phrase and expected canonical ID.
Prefer specific phrases over broad terms to reduce false positives. Sauces that
are made from an allergen (hoisin, teriyaki, ponzu, pesto, dashi) are listed
under every allergen they contain, so a swap such as "soy sauce" to "hoisin"
is still caught.

### Text that says an allergen is absent

Before matching, each line is cleaned per allergen (`withoutExclusions`):

- `<allergen>-free <food>` and `free of <allergen>` ("soy-free sauce",
  "dairy-free cream", "almond-free"), using the allergen's own terms plus
  generic words such as "dairy" and "nut". The phrase stops at "and", "or",
  "with", "use", "add" and punctuation, so "dairy-free cheese and parmesan"
  still blocks. "Lactose-free milk" is still milk.
- `non-dairy <food>` for milk.
- Plant compounds for milk only: coconut, oat, soy, almond, cashew and similar
  milks, creams, yogurts and butters; nut and seed butters; butter beans;
  cream of tartar. "Almond milk" still blocks tree nuts.

Typographic hyphens (U+2010 to U+2015, U+2212) count as "-". Negations such as
"instead of" or "without" are deliberately not cleared: a misread there would
pass a real allergen. Packaged stand-ins such as "vegan mozzarella" still block,
because their labels need checking.

Generation prompts describe hard allergens with `describeHardAllergensForPrompt`:
plain names with hidden sources ("tree nuts (almonds, cashews, ...)"), and a
request to avoid the opaque ingredients above, which would fail closed.

## Validation checklist

- Run shared allergen graph tests.
- Run generation worker unit tests, including the 422 fail-closed path.
- Run recommendation filtering tests with both blocked and safe recipes.
- Verify a recipe with only opaque ingredient terms is not returned when a hard
  allergen profile is active.
- Keep the user-facing copy factual: allergen detection reduces risk but does
  not detect cross-contact or replace label verification.
