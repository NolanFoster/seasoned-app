import { describe, it, expect, vi } from 'vitest';
import {
  ACTIVE_PROMPT_KV_KEY,
  DEFAULT_PROMPT_VERSION,
  DEFAULT_SYSTEM_PROMPT,
  resolveRecipeSystemPrompt
} from '../../src/prompt-registry.js';

const VALID_OVERRIDE_PROMPT =
  'You are a professional chef AI focused on allergen-safe, pantry-aware, practical home cooking recipes. ' +
  'Return strictly valid JSON with precise ingredient quantities and complete step-by-step instructions.';

describe('Prompt Registry', () => {
  it('returns built-in default when no variant or KV override exists', async () => {
    const resolved = await resolveRecipeSystemPrompt({});
    expect(resolved).toEqual({
      version: DEFAULT_PROMPT_VERSION,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      source: 'default'
    });
  });

  it('uses explicit code variant when requested or configured via env', async () => {
    const viaArg = await resolveRecipeSystemPrompt({}, DEFAULT_PROMPT_VERSION);
    expect(viaArg).toMatchObject({ version: DEFAULT_PROMPT_VERSION, source: 'code-variant' });

    const viaEnv = await resolveRecipeSystemPrompt({ RECIPE_PROMPT_VERSION: DEFAULT_PROMPT_VERSION });
    expect(viaEnv).toMatchObject({ version: DEFAULT_PROMPT_VERSION, source: 'code-variant' });
  });

  it('loads a valid KV prompt override and supports canary rolloutPercent', async () => {
    const kv = {
      get: vi.fn().mockResolvedValue(JSON.stringify({
        version: 'opik:recipe-gen:v2',
        systemPrompt: VALID_OVERRIDE_PROMPT,
        rolloutPercent: 25
      }))
    };

    const inCanary = await resolveRecipeSystemPrompt({ RECIPE_STORAGE: kv }, null, { random: () => 0.1 });
    expect(kv.get).toHaveBeenCalledWith(ACTIVE_PROMPT_KV_KEY);
    expect(inCanary).toEqual({
      version: 'opik:recipe-gen:v2',
      systemPrompt: VALID_OVERRIDE_PROMPT,
      source: 'kv-override'
    });

    const outsideCanary = await resolveRecipeSystemPrompt({ RECIPE_STORAGE: kv }, null, { random: () => 0.8 });
    expect(outsideCanary).toEqual({
      version: DEFAULT_PROMPT_VERSION,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      source: 'default'
    });
  });

  it('ignores malformed, too-short, or failing KV overrides and falls back safely', async () => {
    const tooShortKv = {
      get: vi.fn().mockResolvedValue(JSON.stringify({ version: 'v2', systemPrompt: 'too short' }))
    };
    expect((await resolveRecipeSystemPrompt({ RECIPE_STORAGE: tooShortKv })).source).toBe('default');

    const badVersionKv = {
      get: vi.fn().mockResolvedValue(JSON.stringify({ version: 'bad version!', systemPrompt: VALID_OVERRIDE_PROMPT }))
    };
    expect((await resolveRecipeSystemPrompt({ RECIPE_STORAGE: badVersionKv })).source).toBe('default');

    const invalidJsonKv = {
      get: vi.fn().mockResolvedValue('{not-json')
    };
    expect((await resolveRecipeSystemPrompt({ RECIPE_STORAGE: invalidJsonKv })).source).toBe('default');

    const throwingKv = {
      get: vi.fn().mockRejectedValue(new Error('KV unavailable'))
    };
    expect((await resolveRecipeSystemPrompt({ RECIPE_STORAGE: throwingKv })).source).toBe('default');
  });
});
