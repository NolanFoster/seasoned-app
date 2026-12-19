import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PANTRY_LOCATION,
  extractTrailingSize,
  inferPantryLocation,
  normalizePantryEntry,
  normalizePantryName,
  normalizePantryUnit,
} from '../../src/services/pantry-normalize';

describe('normalizePantryUnit', () => {
  it.each([
    ['Cans', 'can'], ['Box', 'box'], ['BOXES', 'box'], ['  Bottles ', 'bottle'], ['LBS.', 'lb'], ['Pounds', 'lb'],
    ['Ounces', 'oz'], ['Fluid Ounces', 'fl oz'], ['fl. oz', 'fl oz'], ['Liters', 'l'], ['Litres', 'l'], ['Cartons', 'carton'],
    ['pkg', 'package'], ['EA', 'piece'], ['ct', 'piece'], ['Tbsp', 'tbsp'], ['loaves', 'loaf'],
  ])('folds %j to %j', (input, expected) => {
    expect(normalizePantryUnit(input)).toBe(expected);
  });

  it('singularizes and lower-cases units it has no alias for', () => {
    expect(normalizePantryUnit('Sleeves')).toBe('sleeve');
    expect(normalizePantryUnit('Berries')).toBe('berry');
    expect(normalizePantryUnit('Glass')).toBe('glass');
  });

  it('treats blank and non-string input as no unit', () => {
    expect(normalizePantryUnit('')).toBeNull();
    expect(normalizePantryUnit('   ')).toBeNull();
    expect(normalizePantryUnit(undefined)).toBeNull();
    expect(normalizePantryUnit(3)).toBeNull();
  });

  it('caps the length at 40 characters', () => {
    expect(normalizePantryUnit('x'.repeat(80))).toHaveLength(40);
  });
});

describe('untrusted input never resolves to inherited object properties', () => {
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'])('treats %s as an ordinary word', (word) => {
    expect(normalizePantryUnit(word)).toBe(word.toLowerCase().slice(0, 40));
    expect(normalizePantryName(word)).toBe(word);
    expect(normalizePantryName(`${word.toUpperCase()} SOUP`)).toBe(`${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()} Soup`);
    expect(normalizePantryEntry({ name: word, unit: word })).toMatchObject({ name: word, unit: word.toLowerCase(), location: 'pantry' });
  });
});

describe('normalizePantryName', () => {
  it('collapses whitespace and strips receipt noise', () => {
    expect(normalizePantryName('  Whole   milk  ')).toBe('Whole milk');
    expect(normalizePantryName('** Rice -')).toBe('Rice');
    expect(normalizePantryName('4011 BANANAS')).toBe('Bananas');
    expect(normalizePantryName(42)).toBe('');
    expect(normalizePantryName('   ')).toBe('');
  });

  it('title-cases SHOUTING receipt names but leaves the casing people typed', () => {
    expect(normalizePantryName("TRADER JOE'S PEANUT BUTTER")).toBe("Trader Joe's Peanut Butter");
    expect(normalizePantryName('CREAM OF MUSHROOM SOUP')).toBe('Cream of Mushroom Soup');
    expect(normalizePantryName('rice')).toBe('rice');
    expect(normalizePantryName('El Pato chili')).toBe('El Pato chili');
    expect(normalizePantryName('BBQ SAUCE')).toBe('BBQ Sauce');
  });

  it('expands receipt abbreviations in any casing, matching the case of the original', () => {
    expect(normalizePantryName('ORG BBY SPNCH')).toBe('Organic Baby Spinach');
    expect(normalizePantryName('El Pato SCE Chili')).toBe('El Pato Sauce Chili');
    expect(normalizePantryName('org. frzn peas')).toBe('organic frozen peas');
  });

  it('does not guess at ambiguous abbreviations or truncated names', () => {
    expect(normalizePantryName('Snoqualmie Danish')).toBe('Snoqualmie Danish');
    expect(normalizePantryName('WHT BREAD')).toBe('Wht Bread');
  });

  it('caps the length at 200 characters', () => {
    expect(normalizePantryName('a'.repeat(300))).toHaveLength(200);
  });
});

describe('extractTrailingSize', () => {
  it('splits a trailing pack size off the name', () => {
    expect(extractTrailingSize('Baby Spinach 5OZ')).toEqual({ name: 'Baby Spinach', quantity: 5, unit: 'oz' });
    expect(extractTrailingSize('Pedialyte 1 L')).toEqual({ name: 'Pedialyte', quantity: 1, unit: 'l' });
    expect(extractTrailingSize('Soda 12 fl oz')).toEqual({ name: 'Soda', quantity: 12, unit: 'fl oz' });
    expect(extractTrailingSize('Bagels 6ct')).toEqual({ name: 'Bagels', quantity: 6, unit: 'piece' });
  });

  it('leaves names without a size, or that are only a size, alone', () => {
    expect(extractTrailingSize('Baby Spinach')).toBeNull();
    expect(extractTrailingSize('5oz')).toBeNull();
    expect(extractTrailingSize('Spinach 0 oz')).toBeNull();
  });
});

describe('inferPantryLocation', () => {
  it.each([
    ['Vanilla Ice Cream', 'freezer'], ['Snoqualmie Danish', 'freezer'], ['Frozen Peas', 'freezer'], ['Strawberry Sorbet', 'freezer'],
    ['Pedialyte Advanced', 'pantry'], ['El Pato Sauce Chili', 'pantry'], ['Gatorade', 'pantry'], ['Peanut Butter', 'pantry'],
    ['Coconut milk', 'pantry'], ['Ice cream cones', 'pantry'], ['Canned tomatoes', 'pantry'], ['Cream of Mushroom Soup', 'pantry'],
    ['Milk Chocolate Ice Cream', 'freezer'], ['Green beans', 'fridge'], ['Canned green beans', 'pantry'], ['Black beans', 'pantry'],
    ['Fresh pasta', 'fridge'], ['Pasta', 'pantry'],
    ['Whole milk', 'fridge'], ['Eggs', 'fridge'], ['Cheddar cheese', 'fridge'], ['Chicken breast', 'fridge'], ['Baby spinach', 'fridge'],
  ])('%s -> %s', (name, expected) => {
    expect(inferPantryLocation(name)).toBe(expected);
  });

  it('returns null when the name gives no hint', () => {
    expect(inferPantryLocation('Mystery item')).toBeNull();
    expect(inferPantryLocation('')).toBeNull();
    expect(inferPantryLocation(undefined)).toBeNull();
  });
});

describe('normalizePantryEntry', () => {
  it('normalizes the receipt examples from the bug report', () => {
    expect(normalizePantryEntry({ name: 'Snoqualmie Vanilla Ice Cream', unit: 'Box', location: undefined })).toEqual({
      name: 'Snoqualmie Vanilla Ice Cream', quantity: null, unit: 'box', location: 'freezer',
    });
    expect(normalizePantryEntry({ name: 'Pedialyte Advanced', quantity: 2, unit: 'Bottles' })).toEqual({
      name: 'Pedialyte Advanced', quantity: 2, unit: 'bottle', location: 'pantry',
    });
    expect(normalizePantryEntry({ name: 'ORG BBY SPNCH 5OZ' })).toEqual({
      name: 'Organic Baby Spinach', quantity: 5, unit: 'oz', location: 'fridge',
    });
  });

  it('keeps a location the caller chose, unless the source is a model scan', () => {
    const input = { name: 'Vanilla Ice Cream', location: 'fridge' };
    expect(normalizePantryEntry(input).location).toBe('fridge');
    expect(normalizePantryEntry(input, { source: 'manual' }).location).toBe('fridge');
    expect(normalizePantryEntry(input, { source: 'scan' }).location).toBe('freezer');
  });

  it('keeps fresh pasta in the fridge even when a model scan guessed pantry', () => {
    expect(normalizePantryEntry({ name: 'Fresh pasta', location: 'pantry' }, { source: 'scan' }).location).toBe('fridge');
  });

  it('falls back to the model location, then the default, when the name gives no hint', () => {
    expect(normalizePantryEntry({ name: 'Dinner rolls', location: 'freezer' }, { source: 'scan' }).location).toBe('freezer');
    expect(normalizePantryEntry({ name: 'Dinner rolls', location: 'shed' }, { source: 'scan' }).location).toBe(DEFAULT_PANTRY_LOCATION);
    expect(normalizePantryEntry({ name: 'Dinner rolls' }).location).toBe(DEFAULT_PANTRY_LOCATION);
  });

  it('only takes a size from the name when neither quantity nor unit was given', () => {
    expect(normalizePantryEntry({ name: 'Pedialyte 1L', quantity: 2 })).toMatchObject({ name: 'Pedialyte 1L', quantity: 2, unit: null });
    expect(normalizePantryEntry({ name: 'Pedialyte 1L', unit: 'bottle' })).toMatchObject({ name: 'Pedialyte 1L', quantity: null, unit: 'bottle' });
  });

  it('ignores a non-finite quantity', () => {
    expect(normalizePantryEntry({ name: 'Rice', quantity: Number.NaN }).quantity).toBeNull();
  });

  it('is idempotent', () => {
    const inputs = [
      { name: 'ORG BBY SPNCH 5OZ' }, { name: 'El Pato SCE Chili', unit: 'Cans', quantity: 2 }, { name: "TRADER JOE'S PEANUT BUTTER" },
      { name: '4011 BANANAS' }, { name: 'Pedialyte 1L' }, { name: 'rice', unit: 'LBS.' }, { name: 'Vanilla ice cream', location: 'fridge' },
    ];
    for (const input of inputs) {
      for (const source of ['manual', 'scan'] as const) {
        const once = normalizePantryEntry(input, { source });
        expect(normalizePantryEntry(once, { source })).toEqual(once);
      }
    }
  });
});
