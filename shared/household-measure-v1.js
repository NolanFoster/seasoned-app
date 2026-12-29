import { UnitConverter } from './nutrition-calculator.js';

export const HOUSEHOLD_MEASURE_GRAMS_FLAG = 'household_measure_grams_v1';
export const HOUSEHOLD_MEASURE_TABLE_VERSION = 'household-measure-grams-v1';

/**
 * Reviewed, food-specific portions copied from USDA FoodData Central SR Legacy
 * foodPortions. The FDC IDs are the exact provider food codes; no display-name
 * or substring lookup is used. This is a deliberately small static table: new
 * rows require a source portion for the exact food, form, and unit.
 */
export const HOUSEHOLD_MEASURE_ROWS = Object.freeze([
  Object.freeze({
    row_id: 'fdc-168936-cup',
    canonical_id: '168936',
    form: 'as_listed',
    unit: 'cup',
    grams_per_unit: 125,
    table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
    source: 'USDA FoodData Central SR Legacy, FDC 168936, 1 cup (foodPortions)',
  }),
  Object.freeze({
    row_id: 'fdc-169655-cup',
    canonical_id: '169655',
    form: 'as_listed',
    unit: 'cup',
    grams_per_unit: 200,
    table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
    source: 'USDA FoodData Central SR Legacy, FDC 169655, 1 cup (foodPortions)',
  }),
  Object.freeze({
    row_id: 'fdc-173410-tablespoon',
    canonical_id: '173410',
    form: 'as_listed',
    unit: 'tablespoon',
    grams_per_unit: 14.2,
    table_version: HOUSEHOLD_MEASURE_TABLE_VERSION,
    source:
      'USDA FoodData Central SR Legacy, FDC 173410, 1 tbsp (foodPortions)',
  }),
]);

const UNIT_ALIASES = Object.freeze({
  cups: 'cup',
  tbsp: 'tablespoon',
  tablespoons: 'tablespoon',
});
const UNBOUNDED_UNITS = new Set([
  'to taste',
  'pinch',
  'pinches',
  'dash',
  'dashes',
  'handful',
  'handfuls',
  'for frying',
  'for greasing',
  'as needed',
  'to coat',
  'a few',
  'some',
  'splash',
  'glug',
]);
const UNBOUNDED_TRAILING_PHRASE =
  /(?:^|[,;\s])(?:to taste|pinches?|dashes?|handfuls?|for frying|for greasing|as needed|to coat|a few|some|splashes?|glugs?)\s*[.!;,]*$/i;
const PARENTHETICAL_MASS_AT_START =
  /^\s*(\d+\s+\d+\/\d+|\d+(?:\.\d+)?|\d+\/\d+)\s*\(([^()]*)\)/;
const PARENTHETICAL_MASS_VALUE =
  /^(\d+\s+\d+\/\d+|\d+(?:\.\d+)?|\d+\/\d+)\s*(oz|ounces?|g|grams?|lb|pounds?)$/i;
const MODEL_GRAM_SUFFIX =
  /(?:\(|[,;—–]\s*|\s)(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*\)?\s*[.!;,]*$/i;

function normalizedText(value) {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim().toLocaleLowerCase('en-US')
    : '';
}

function normalizedUnit(value) {
  const unit = normalizedText(value);
  return UNIT_ALIASES[unit] || unit;
}

function normalizedForm(value) {
  if (value === undefined || value === null || value === '') return 'as_listed';
  if (typeof value !== 'string') return '';
  return normalizedText(value).replace(/[\s-]+/g, '_');
}

function finitePositiveNumber(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function parseMeasureNumber(value) {
  const text = normalizedText(value);
  if (!text) return null;
  if (/^\d+\s+\d+\/\d+$/.test(text)) {
    const [whole, fraction] = text.split(/\s+/);
    const [numerator, denominator] = fraction.split('/').map(Number);
    return denominator > 0 ? Number(whole) + numerator / denominator : null;
  }
  if (/^\d+\/\d+$/.test(text)) {
    const [numerator, denominator] = text.split('/').map(Number);
    return denominator > 0 ? numerator / denominator : null;
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function getModelGramNotes({ modelGrams, weightGrams, grams, rawLine }) {
  const notes = [];
  for (const [field, value] of [
    ['modelGrams', modelGrams],
    ['weightGrams', weightGrams],
    ['grams', grams],
  ]) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      notes.push({ grams: finitePositiveNumber(value), field });
    }
  }
  const suffix = String(rawLine || '').match(MODEL_GRAM_SUFFIX);
  if (suffix)
    notes.push({ grams: finitePositiveNumber(suffix[1]), field: 'raw_suffix' });
  return notes;
}

function unlocked(rowId = null, reason = 'measure_unlocked') {
  return {
    grams: null,
    measure_basis: 'measure_unlocked',
    reason,
    row_id: rowId,
  };
}

function checkModelGramNotes(measure, notes) {
  if (
    notes.some(
      (note) =>
        note.grams === null || Math.abs(note.grams - measure.grams) > 0.5,
    )
  ) {
    return unlocked(measure.row_id);
  }
  return measure;
}

/**
 * Resolve grams only from an explicit mass unit or an exact authored food,
 * form, and household-measure row. Unknown or unsupported measures abstain.
 *
 * `canonicalId` is an exact composition-record identifier (currently the USDA
 * FDC food code selected by the provider), never an ingredient display string.
 */
export function resolveMeasureGrams({
  canonicalId,
  form = 'as_listed',
  quantity,
  unit,
  rawLine = '',
  grams,
  weightGrams,
  modelGrams,
  rows = HOUSEHOLD_MEASURE_ROWS,
} = {}) {
  const normalizedQuantity = finitePositiveNumber(quantity);
  const normalizedMeasureUnit = normalizedUnit(unit);
  const notes = getModelGramNotes({ modelGrams, weightGrams, grams, rawLine });

  const parenthetical = String(rawLine || '').match(
    PARENTHETICAL_MASS_AT_START,
  );
  if (parenthetical) {
    const valueMatch = parenthetical[2].trim().match(PARENTHETICAL_MASS_VALUE);
    const innerQuantity = valueMatch ? parseMeasureNumber(valueMatch[1]) : null;
    const innerUnit = valueMatch ? normalizedUnit(valueMatch[2]) : '';
    const factor = UnitConverter.weightToGrams[innerUnit];
    if (innerQuantity && Number.isFinite(factor) && factor > 0) {
      return checkModelGramNotes(
        {
          grams: innerQuantity * factor,
          measure_basis: 'mass',
          row_id: null,
          table_version: null,
          source: 'parenthetical_mass',
        },
        notes,
      );
    }
    return unlocked();
  }

  if (!normalizedQuantity || !normalizedMeasureUnit) return unlocked();

  const massFactor = UnitConverter.weightToGrams[normalizedMeasureUnit];
  if (Number.isFinite(massFactor) && massFactor > 0) {
    return checkModelGramNotes(
      {
        grams: normalizedQuantity * massFactor,
        measure_basis: 'mass',
        row_id: null,
        table_version: null,
        source: 'stated_mass',
      },
      notes,
    );
  }

  const exactCanonicalId = normalizedText(canonicalId);
  const exactForm = normalizedForm(form);
  const row = Array.isArray(rows)
    ? rows.find(
        (candidate) =>
          candidate &&
          normalizedText(candidate.canonical_id) === exactCanonicalId &&
          normalizedForm(candidate.form) === exactForm &&
          normalizedUnit(candidate.unit) === normalizedMeasureUnit &&
          finitePositiveNumber(candidate.grams_per_unit),
      )
    : null;

  if (row) {
    return checkModelGramNotes(
      {
        grams: normalizedQuantity * Number(row.grams_per_unit),
        measure_basis: 'tabled',
        row_id: row.row_id || null,
        table_version: row.table_version || null,
        source: row.source || null,
      },
      notes,
    );
  }

  if (
    UNBOUNDED_UNITS.has(normalizedMeasureUnit) ||
    UNBOUNDED_TRAILING_PHRASE.test(String(rawLine || '').trim())
  ) {
    return unlocked();
  }
  return unlocked();
}

/** Retention factors may only be applied to mass-grounded or tabled measures. */
export function measureAllowsRetention(basis) {
  return basis === 'mass' || basis === 'tabled';
}

/** Read the opt-in flag without accidentally enabling the table. */
export function getHouseholdMeasureGramsMode(envOrValue) {
  const value =
    envOrValue && typeof envOrValue === 'object'
      ? (envOrValue.HOUSEHOLD_MEASURE_GRAMS_V1 ??
        envOrValue[HOUSEHOLD_MEASURE_GRAMS_FLAG])
      : envOrValue;
  const normalized = String(value ?? '')
    .trim()
    .toLocaleLowerCase('en-US');
  if (normalized === 'shadow') return 'shadow';
  if (['1', 'true', 'on', 'enabled'].includes(normalized)) return 'on';
  return 'off';
}
