import {
  inferPantryLocation,
  isAutoLocation,
  isValidExplicitLocation,
  normalizePantryName,
  normalizePantryUnit,
  resolvePantryLocation,
} from '../pantryNormalize.js'

describe('pantryNormalize', () => {
  test('normalizes names, expands receipt abbreviations, and title-cases all-caps input', () => {
    expect(normalizePantryName('  ORG BBY SPNCH  ')).toBe('Organic Baby Spinach')
    expect(normalizePantryName('EL PATO SCE CHILI')).toBe('El Pato Sauce Chili')
    expect(normalizePantryName('El Pato SCE Chili')).toBe('El Pato Sauce Chili')
    expect(normalizePantryName('CREAM OF MUSHROOM')).toBe('Cream of Mushroom')
    expect(normalizePantryName('BBQ SCE')).toBe('BBQ Sauce')
    expect(normalizePantryName('Pedialyte Advanced')).toBe('Pedialyte Advanced')
    expect(normalizePantryName('Snoqualmie Danish')).toBe('Snoqualmie Danish')
    expect(normalizePantryName('toString constructor')).toBe('toString constructor')
    expect(normalizePantryName('   ')).toBe('')
    expect(normalizePantryName(null)).toBe('')
  })

  test('canonicalizes unit spellings and casing', () => {
    expect(normalizePantryUnit('Cans')).toBe('can')
    expect(normalizePantryUnit('Box')).toBe('box')
    expect(normalizePantryUnit('FL. OZ.')).toBe('fl oz')
    expect(normalizePantryUnit('Fluid Ounces')).toBe('fl oz')
    expect(normalizePantryUnit('CustomUnit')).toBe('customunit')
    expect(normalizePantryUnit('constructor')).toBe('constructor')
    expect(normalizePantryUnit('')).toBeNull()
    expect(normalizePantryUnit(undefined)).toBeNull()
  })

  test('detects auto vs explicit locations and infers default locations from names', () => {
    expect(isAutoLocation(undefined)).toBe(true)
    expect(isAutoLocation(null)).toBe(true)
    expect(isAutoLocation('')).toBe(true)
    expect(isAutoLocation('Auto')).toBe(true)
    expect(isAutoLocation(123)).toBe(false)
    expect(isAutoLocation('fridge')).toBe(false)

    expect(isValidExplicitLocation('Fridge')).toBe(true)
    expect(isValidExplicitLocation('counter')).toBe(false)

    expect(inferPantryLocation('Vanilla Ice Cream')).toBe('freezer')
    expect(inferPantryLocation('Peanut Butter')).toBe('pantry')
    expect(inferPantryLocation('Pedialyte Advanced')).toBe('pantry')
    expect(inferPantryLocation('Organic Baby Spinach')).toBe('fridge')
    expect(inferPantryLocation('')).toBe('pantry')

    expect(resolvePantryLocation('auto', 'Vanilla Ice Cream')).toBe('freezer')
    expect(resolvePantryLocation('fridge', 'Vanilla Ice Cream')).toBe('fridge')
  })
})
