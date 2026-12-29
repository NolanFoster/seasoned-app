-- Server-assigned revision counters for the meal plan and grocery list.
--
-- Whole-document saves resolve conflicts by the client's clock, which is
-- enough for one person on one device but not when a second writer (another
-- tab, or an agent) edits the same document. The revision increments on every
-- write, so PATCH /me/meal-plan and PATCH /me/grocery-list can apply edits
-- with compare-and-swap, and a client can send expectedRevision to refuse to
-- overwrite a version it has not seen.
--
-- Apply this BEFORE deploying the worker version that reads these columns.
-- ALTER TABLE ... ADD COLUMN is not idempotent: run it once per database.
ALTER TABLE meal_plans ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE grocery_lists ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
