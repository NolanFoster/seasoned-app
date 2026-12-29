-- Seasoned Culinary Knowledge Base (D1)
-- Stores both the chef-curated Flavor Affinity & Technique packs AND
-- Apache-2.0 FlavorGraph open food-science compound/PMI pairings.

CREATE TABLE IF NOT EXISTS kb_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS curated_flavor_anchors (
  id TEXT PRIMARY KEY,
  aliases_json TEXT NOT NULL,
  cuisine_bridges_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS curated_flavor_pairings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anchor_id TEXT NOT NULL REFERENCES curated_flavor_anchors(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  item TEXT NOT NULL,
  note TEXT NOT NULL,
  allergens_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_curated_pairings_anchor
  ON curated_flavor_pairings (anchor_id);

CREATE TABLE IF NOT EXISTS food_science_pairings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anchor_norm TEXT NOT NULL,
  paired_norm TEXT NOT NULL,
  paired_item TEXT NOT NULL,
  pmi_score REAL NOT NULL DEFAULT 0,
  shared_compounds INTEGER NOT NULL DEFAULT 0,
  top_compounds TEXT NOT NULL DEFAULT '',
  combined_score REAL NOT NULL DEFAULT 0,
  allergens_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'flavorgraph_apache2',
  UNIQUE(anchor_norm, paired_norm)
);

CREATE INDEX IF NOT EXISTS idx_food_science_anchor_score
  ON food_science_pairings (anchor_norm, combined_score DESC);

CREATE TABLE IF NOT EXISTS culinary_techniques (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  applies_to_json TEXT NOT NULL,
  required_equipment_json TEXT NOT NULL,
  time_impact TEXT NOT NULL,
  skill_level TEXT NOT NULL,
  when_to_use TEXT NOT NULL,
  parameters TEXT NOT NULL,
  why_it_works TEXT NOT NULL,
  safety_notes TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
