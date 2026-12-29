import { describe, expect, it } from 'vitest';
import {
  addDaysToIsoDate,
  defaultPantryExpiry,
  defaultShelfLifeDays,
  resolvePantryExpiry,
} from '../../../shared/pantry-expiry.js';

describe('defaultShelfLifeDays', () => {
  it.each([
    ['Whole milk', 'fridge', 7],
    ['Whole milk', 'freezer', 90],
    ['Greek yogurt', 'fridge', 14],
    ['Cheddar cheese', 'fridge', 42],
    ['Cream cheese', 'fridge', 14], // not "cream"
    ['Heavy cream', 'fridge', 10],
    ['Butter', 'fridge', 60],
    ['Eggs', 'fridge', 28],
    ['Chicken breast', 'fridge', 2],
    ['Chicken breast', 'freezer', 180],
    ['Ground beef', 'fridge', 2],
    ['Ribeye steak', 'fridge', 4],
    ['Salmon fillet', 'fridge', 2],
    ['Bacon', 'fridge', 7],
    ['Baby spinach', 'fridge', 5],
    ['Strawberries', 'fridge', 5],
    ['Carrots', 'fridge', 28],
    ['Bananas', 'pantry', 5],
    ['Avocados', 'pantry', 4],
    ['Potatoes', 'pantry', 30],
    ['Yellow onions', 'pantry', 30],
    ['Sourdough bread', 'pantry', 5],
    ['Sourdough bread', 'freezer', 90],
    ['Vanilla ice cream', 'freezer', 90],
    ['Leftover chili', 'fridge', 4],
    ['Strawberry jam', 'fridge', 180],
    ['Ketchup', 'fridge', 180],
    ['Butter lettuce', 'fridge', 5], // not "butter"
    ['Smoked salmon', 'fridge', 10], // not raw fish
    ['Salmon fillet', 'fridge', 2],
    ['Green beans', 'fridge', 7], // not a dry staple
    ['Oat milk', 'fridge', 7], // not oats
  ])('%s in the %s lasts %i days', (name, location, days) => {
    expect(defaultShelfLifeDays(name, location)).toBe(days);
  });

  it.each([
    ['Basmati rice', 'pantry'],
    ['Spaghetti', 'pantry'],
    ['Canned tuna', 'pantry'],
    ['Canned black beans', 'pantry'],
    ['Peanut butter', 'pantry'],
    ['Coconut milk', 'pantry'],
    ['Black pepper', 'pantry'],
    ['Garlic powder', 'pantry'],
    ['Potato chips', 'pantry'],
    ['Pancake mix', 'pantry'],
    ['Chicken broth', 'pantry'],
    ['Pedialyte Advanced', 'other'],
    ['Cake mix', 'pantry'],
    ['', 'fridge'],
  ])('shelf-stable or unknown %s in the %s gets no default', (name, location) => {
    expect(defaultShelfLifeDays(name, location)).toBeNull();
  });

  it.each(['fridge', 'freezer', 'pantry', 'other'])('dry staples and dried goods get no default in the %s', (location) => {
    for (const name of ['Basmati rice', 'Spaghetti', 'All-purpose flour', 'Dried oregano', 'Garlic powder', 'Taco seasoning', 'Pancake mix', 'Potato chips', 'Olive oil', 'Coffee beans', 'Rolled oats']) {
      expect(defaultShelfLifeDays(name, location)).toBeNull();
    }
  });

  it('falls back to a generic guess for unrecognised food in the fridge or freezer only', () => {
    expect(defaultShelfLifeDays('Mystery item', 'fridge')).toBe(7);
    expect(defaultShelfLifeDays('Mystery item', 'freezer')).toBe(180);
    expect(defaultShelfLifeDays('Mystery item', 'pantry')).toBeNull();
    expect(defaultShelfLifeDays('Mystery item', 'other')).toBeNull();
  });

  it('treats "other" like the pantry and tolerates odd input', () => {
    expect(defaultShelfLifeDays('Bananas', 'other')).toBe(5);
    expect(defaultShelfLifeDays('Bananas', 'garage')).toBe(5);
    expect(defaultShelfLifeDays(undefined, 'fridge')).toBeNull();
    expect(defaultShelfLifeDays(42, 'fridge')).toBeNull();
  });

  it('matches regardless of case, accents and receipt-style spacing', () => {
    expect(defaultShelfLifeDays('  WHOLE   MILK ', 'fridge')).toBe(7);
    expect(defaultShelfLifeDays('Crème fraîche', 'fridge')).toBe(21);
  });
});

describe('dates', () => {
  it('adds calendar days across month, year and leap boundaries', () => {
    expect(addDaysToIsoDate('2026-12-30', 5)).toBe('2027-01-04');
    expect(addDaysToIsoDate('2028-02-27', 2)).toBe('2028-02-29');
    expect(addDaysToIsoDate('2027-02-27', 2)).toBe('2027-03-01');
    expect(addDaysToIsoDate('not-a-date', 2)).toBeNull();
    expect(addDaysToIsoDate('2026-02-30', 2)).toBeNull();
  });

  it('computes the estimate from the supplied local date, not the clock', () => {
    expect(defaultPantryExpiry({ name: 'Milk', location: 'fridge', today: '2026-06-10' })).toBe('2026-06-17');
    expect(defaultPantryExpiry({ name: 'Rice', location: 'pantry', today: '2026-06-10' })).toBeNull();
  });

  it('resolvePantryExpiry keeps an explicit date and flags estimates', () => {
    const today = '2026-06-10';
    expect(resolvePantryExpiry({ explicit: '2026-07-01', name: 'Milk', location: 'fridge', today }))
      .toEqual({ expires_on: '2026-07-01', estimated: false });
    expect(resolvePantryExpiry({ explicit: null, name: 'Milk', location: 'fridge', today }))
      .toEqual({ expires_on: '2026-06-17', estimated: true });
    expect(resolvePantryExpiry({ explicit: '  ', name: 'Rice', location: 'pantry', today }))
      .toEqual({ expires_on: null, estimated: false });
  });
});
