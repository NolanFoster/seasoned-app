import { describe, expect, it } from 'vitest';
import { buildRecipeShareUrl, normalizeRecipeViewBaseUrl } from '../src/share';

describe('recipe share URL helpers', () => {
  it('normalizes trailing slashes and rejects non-http bases', () => {
    expect(normalizeRecipeViewBaseUrl('https://recipe.seasonedapp.com/')).toBe('https://recipe.seasonedapp.com');
    expect(normalizeRecipeViewBaseUrl(' https://recipe.example.test ')).toBe('https://recipe.example.test');
    expect(normalizeRecipeViewBaseUrl('ftp://example.com')).toBeNull();
    expect(normalizeRecipeViewBaseUrl('not a url')).toBeNull();
    expect(normalizeRecipeViewBaseUrl('')).toBeNull();
    expect(normalizeRecipeViewBaseUrl(undefined)).toBeNull();
  });

  it('builds /recipe/:id paths and encodes the id', () => {
    expect(buildRecipeShareUrl('https://recipe.seasonedapp.com', 'abc123')).toBe(
      'https://recipe.seasonedapp.com/recipe/abc123',
    );
    expect(buildRecipeShareUrl('https://recipe.example.test/', 'a/b')).toBe(
      'https://recipe.example.test/recipe/a%2Fb',
    );
    expect(buildRecipeShareUrl(undefined, 'abc')).toBeNull();
    expect(buildRecipeShareUrl('https://recipe.example.test', '  ')).toBeNull();
  });
});
