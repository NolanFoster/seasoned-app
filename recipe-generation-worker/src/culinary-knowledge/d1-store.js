/**
 * Cloudflare D1 loader for Seasoned's expanded Culinary Knowledge Base
 * (`culinary-kb-db` via `env.CULINARY_KB_DB`).
 *
 * All lookups fail gracefully and return empty/fallback values when D1 is
 * unbound, empty, or temporarily unreachable so recipe elevation keeps working
 * cleanly with bundled culinary knowledge.
 */

const MAX_CANDIDATE_TERMS = 30;

const UNIT_AND_PREP_WORDS = new Set([
  'cup', 'cups', 'tbsp', 'tablespoon', 'tablespoons', 'tsp', 'teaspoon', 'teaspoons',
  'oz', 'ounce', 'ounces', 'lb', 'lbs', 'pound', 'pounds', 'g', 'gram', 'grams',
  'kg', 'ml', 'liter', 'liters', 'pinch', 'dash', 'clove', 'cloves', 'can', 'cans',
  'bunch', 'sprig', 'sprigs', 'head', 'stalk', 'stalks', 'slice', 'slices', 'piece', 'pieces',
  'fresh', 'dried', 'ground', 'chopped', 'diced', 'minced', 'sliced', 'shredded', 'grated',
  'crushed', 'peeled', 'seeded', 'trimmed', 'quartered', 'halved', 'whole', 'large', 'medium',
  'small', 'thin', 'thick', 'boneless', 'skinless', 'organic', 'raw', 'cooked', 'warm', 'cold',
  'hot', 'softened', 'melted', 'unsalted', 'salted', 'kosher', 'extra', 'virgin', 'packed',
  'finely', 'roughly', 'freshly', 'optional', 'taste', 'for', 'the', 'and', 'with', 'into',
  'water', 'salt', 'pepper', 'sugar', 'oil', 'flour', 'simple', 'easy', 'homemade', 'classic',
  'roasted', 'baked', 'seared', 'pan', 'grilled', 'braised', 'steamed', 'boiled', 'fried'
]);

const IRREGULAR_SINGULARS = Object.freeze({
  strawberries: 'strawberry',
  blueberries: 'blueberry',
  raspberries: 'raspberry',
  blackberries: 'blackberry',
  cherries: 'cherry',
  tomatoes: 'tomato',
  potatoes: 'potato',
  peaches: 'peach',
  radishes: 'radish',
  anchovies: 'anchovy',
  leaves: 'leaf',
  halves: 'half'
});

function singularizeWord(word) {
  if (IRREGULAR_SINGULARS[word]) return IRREGULAR_SINGULARS[word];
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('es') && !/(?:ses|ches|shes|xes|zes)$/.test(word)) {
    return word.slice(0, -1);
  }
  if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Extract up to 30 normalized 1-gram and 2-gram candidate ingredient terms from
 * a recipe title and ingredient lines for a single fast D1 `IN (...)` query.
 * Emits both exact and singularized forms so singular and plural FlavorGraph
 * anchors (`strawberry`, `oats`, `asparagus`, `green beans`) all match.
 */
export function extractCandidateAnchorTerms(recipe) {
  const lines = [
    typeof recipe?.name === 'string' ? recipe.name : '',
    ...(Array.isArray(recipe?.ingredients) ? recipe.ingredients : [])
  ];

  const terms = [];
  const seen = new Set();

  const addTerm = (term) => {
    if (terms.length >= MAX_CANDIDATE_TERMS) return;
    const clean = term.trim();
    if (!clean || clean.length < 3 || seen.has(clean)) return;
    seen.add(clean);
    terms.push(clean);
  };

  for (const rawLine of lines) {
    if (typeof rawLine !== 'string') continue;
    const stripped = rawLine
      .toLowerCase()
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[^a-z\s-]/g, ' ')
      .replace(/-/g, ' ');

    const tokens = stripped
      .split(/\s+/)
      .map((t) => {
        const exact = t.trim();
        return { exact, singular: singularizeWord(exact) };
      })
      .filter(
        ({ exact, singular }) =>
          exact.length >= 3 &&
          !UNIT_AND_PREP_WORDS.has(exact) &&
          !UNIT_AND_PREP_WORDS.has(singular)
      );

    for (let i = 0; i < tokens.length; i += 1) {
      const curr = tokens[i];
      addTerm(curr.exact);
      if (curr.singular !== curr.exact) {
        addTerm(curr.singular);
      }
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1];
        const exactBigram = `${curr.exact} ${next.exact}`;
        const singularBigram = `${curr.singular} ${next.singular}`;
        addTerm(exactBigram);
        if (singularBigram !== exactBigram) {
          addTerm(singularBigram);
        }
      }
      if (terms.length >= MAX_CANDIDATE_TERMS) return terms;
    }
  }

  return terms.slice(0, MAX_CANDIDATE_TERMS);
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Load matching open food-science pairings (FlavorGraph Apache-2.0) from D1.
 * Returns normalized records grouped/ordered by combined_score DESC.
 */
export async function loadFoodSciencePairingsFromD1(db, candidateTerms, { limit = 60 } = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const terms = Array.isArray(candidateTerms)
    ? candidateTerms.filter((t) => typeof t === 'string' && t.trim().length > 0).slice(0, MAX_CANDIDATE_TERMS)
    : [];
  if (terms.length === 0) return [];

  const placeholders = terms.map(() => '?').join(', ');
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 60));
  const sql = `SELECT anchor_norm, paired_item, pmi_score, shared_compounds, top_compounds, combined_score, allergens_json FROM food_science_pairings WHERE anchor_norm IN (${placeholders}) ORDER BY combined_score DESC LIMIT ?`;

  try {
    const stmt = db.prepare(sql);
    const bound = stmt.bind(...terms, safeLimit);
    const res = await bound.all();
    const rows = Array.isArray(res?.results) ? res.results : [];
    return rows
      .filter((row) => row && typeof row.anchor_norm === 'string' && typeof row.paired_item === 'string')
      .map((row) => ({
        anchor: row.anchor_norm,
        pairedItem: row.paired_item,
        pmiScore: Number(row.pmi_score) || 0,
        sharedCompounds: Number(row.shared_compounds) || 0,
        topCompounds: typeof row.top_compounds === 'string' ? row.top_compounds : '',
        combinedScore: Number(row.combined_score) || 0,
        allergens: safeJsonParse(row.allergens_json, [])
      }));
  } catch (error) {
    console.warn('D1 food_science_pairings lookup failed, continuing with curated pack:', error?.message || error);
    return [];
  }
}

/**
 * Optionally load curated anchors & technique cards from D1, returning `null`
 * when D1 is unavailable or unseeded so callers fall back to bundled modules.
 */
export async function loadCuratedKnowledgeFromD1(db) {
  if (!db || typeof db.prepare !== 'function') return null;

  try {
    const [anchorsRes, pairingsRes, techRes] = await Promise.all([
      db.prepare('SELECT id, aliases_json, cuisine_bridges_json FROM curated_flavor_anchors').all(),
      db.prepare('SELECT anchor_id, role, item, note, allergens_json FROM curated_flavor_pairings').all(),
      db.prepare('SELECT id, name, category, applies_to_json, required_equipment_json, time_impact, skill_level, when_to_use, parameters, why_it_works, safety_notes FROM culinary_techniques').all()
    ]);

    const anchors = Array.isArray(anchorsRes?.results) ? anchorsRes.results : [];
    const pairings = Array.isArray(pairingsRes?.results) ? pairingsRes.results : [];
    const techniques = Array.isArray(techRes?.results) ? techRes.results : [];

    if (anchors.length === 0 || techniques.length === 0) return null;

    const pairingsByAnchor = new Map();
    for (const row of pairings) {
      if (!row?.anchor_id || !row?.role || !row?.item) continue;
      if (!pairingsByAnchor.has(row.anchor_id)) pairingsByAnchor.set(row.anchor_id, {});
      const roleMap = pairingsByAnchor.get(row.anchor_id);
      if (!roleMap[row.role]) roleMap[row.role] = [];
      roleMap[row.role].push({
        item: row.item,
        note: row.note || '',
        allergens: safeJsonParse(row.allergens_json, [])
      });
    }

    const curatedAffinities = anchors.map((row) => ({
      id: row.id,
      aliases: safeJsonParse(row.aliases_json, []),
      roles: pairingsByAnchor.get(row.id) || {},
      cuisineBridges: safeJsonParse(row.cuisine_bridges_json, {})
    }));

    const techniquePlaybook = techniques.map((row) => ({
      id: row.id,
      name: row.name,
      category: row.category,
      appliesTo: safeJsonParse(row.applies_to_json, []),
      requiredEquipment: safeJsonParse(row.required_equipment_json, []),
      timeImpact: row.time_impact,
      skillLevel: row.skill_level,
      whenToUse: row.when_to_use,
      parameters: row.parameters,
      whyItWorks: row.why_it_works,
      safetyNotes: row.safety_notes
    }));

    return { curatedAffinities, techniquePlaybook };
  } catch (error) {
    console.warn('D1 curated KB lookup failed, falling back to bundled pack:', error?.message || error);
    return null;
  }
}
