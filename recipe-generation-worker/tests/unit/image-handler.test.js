import { describe, it, expect, vi } from 'vitest';
import { handleRegenerateImage, flattenIngredients } from '../../src/handlers/image-handler.js';
import worker from '../../src/index.js';
import { createPostRequest } from '../setup.js';

const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

function envWithImageService(response) {
  const fetch = vi.fn().mockResolvedValue(response);
  return { env: { IMAGE_GENERATION_SERVICE: { fetch } }, fetch };
}

function jsonReply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Image regeneration handler', () => {
  it('returns a fresh image url from the image service', async () => {
    const { env, fetch } = envWithImageService(jsonReply({ success: true, imageUrl: 'https://img.test/new.png' }));
    const request = createPostRequest('/image', {
      recipe: { name: 'Shakshuka', description: 'Eggs in tomato sauce', ingredients: ['4 eggs', '1 can tomatoes'] }
    });

    const response = await handleRegenerateImage(request, env, corsHeaders);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({ success: true, imageUrl: 'https://img.test/new.png' });
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent.recipe).toEqual({
      name: 'Shakshuka',
      description: 'Eggs in tomato sauce',
      ingredients: ['4 eggs', '1 can tomatoes']
    });
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('falls back to the dish name when the recipe has no ingredients', async () => {
    const { env, fetch } = envWithImageService(jsonReply({ success: true, imageUrl: 'https://img.test/x.png' }));
    await handleRegenerateImage(createPostRequest('/image', { recipe: { title: 'Toast' } }), env, corsHeaders);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent.recipe.name).toBe('Toast');
    expect(sent.recipe.ingredients).toEqual(['Toast']);
  });

  it('rejects a request without a recipe name', async () => {
    const { env, fetch } = envWithImageService(jsonReply({ success: true, imageUrl: 'x' }));
    const response = await handleRegenerateImage(createPostRequest('/image', { recipe: {} }), env, corsHeaders);
    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a failure when the image service fails', async () => {
    const { env } = envWithImageService(jsonReply({ success: false, message: 'boom' }, 500));
    const response = await handleRegenerateImage(
      createPostRequest('/image', { recipe: { name: 'Soup', ingredients: ['water'] } }),
      env,
      corsHeaders
    );
    const data = await response.json();
    expect(response.status).toBe(502);
    expect(data.success).toBe(false);
  });

  it('reports 503 when the image service binding is missing', async () => {
    const response = await handleRegenerateImage(
      createPostRequest('/image', { recipe: { name: 'Soup' } }),
      {},
      corsHeaders
    );
    expect(response.status).toBe(503);
  });

  it('is routed at POST /image', async () => {
    const { env } = envWithImageService(jsonReply({ success: true, imageUrl: 'https://img.test/r.png' }));
    const response = await worker.fetch(createPostRequest('/image', { recipe: { name: 'Soup' } }), env);
    expect(response.status).toBe(200);
  });
});

describe('flattenIngredients', () => {
  it('flattens strings, objects and grouped sections', () => {
    expect(flattenIngredients([
      '2 cups flour',
      { name: 'salt' },
      { section: 'Sauce', items: ['1 lemon', { text: 'olive oil' }] },
      null,
      42
    ])).toEqual(['2 cups flour', 'salt', '1 lemon', 'olive oil']);
  });

  it('caps the list length', () => {
    const many = Array.from({ length: 50 }, (_, i) => `item ${i}`);
    expect(flattenIngredients(many)).toHaveLength(30);
  });
});
