import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Feedback Handler - Unit Tests
 * Saving an AI-generated recipe is reported back to the generation trace as a
 * positive feedback score.
 */

const logTraceFeedback = vi.fn();
const isHealthy = vi.fn();

vi.mock('../../src/opik-client.js', () => ({
  OpikClient: vi.fn().mockImplementation((apiKey) => ({
    apiKey,
    isHealthy,
    logTraceFeedback
  }))
}));

import { handleFeedback, FEEDBACK_EVENTS } from '../../src/handlers/feedback-handler.js';
import { buildDeterministicTraceScores } from '../../src/handlers/generate-handler.js';
import { OpikClient } from '../../src/opik-client.js';
import { mockEnv, mockEnvWithOpik, createPostRequest } from '../setup.js';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

const TRACE_ID = '0194f0d6-6a3a-7c2b-9c1a-1f1b2c3d4e5f';

describe('Feedback Handler - Unit Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isHealthy.mockReturnValue(true);
    logTraceFeedback.mockResolvedValue(true);
  });

  describe('Recording a save as positive feedback', () => {
    it('should log a positive score against the generation trace', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({
        success: true,
        recorded: true,
        event: 'recipe_saved',
        traceId: TRACE_ID,
        score: { name: 'user_saved_recipe', value: 1 }
      });
      expect(logTraceFeedback).toHaveBeenCalledWith(TRACE_ID, {
        name: 'user_saved_recipe',
        value: 1,
        categoryName: 'positive',
        reason: FEEDBACK_EVENTS.recipe_saved.reason
      });
    });

    it('should include the saved recipe id in the score reason when provided', async () => {
      const request = createPostRequest('/feedback', {
        traceId: TRACE_ID,
        event: 'recipe_saved',
        recipeId: 'recipe-123'
      });
      await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(logTraceFeedback).toHaveBeenCalledWith(TRACE_ID, expect.objectContaining({
        reason: expect.stringContaining('recipe-123')
      }));
    });

    it('should create the Opik client with the configured workspace', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(OpikClient).toHaveBeenCalledWith(mockEnvWithOpik.OPIK_API_KEY, 'recipe-generation');
    });

    it('should include CORS headers on the response', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(response.headers.get('Content-Type')).toBe('application/json');
    });
  });

  describe('Validation', () => {
    it('should reject non-JSON requests', async () => {
      const request = new Request('https://test.com/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'traceId=abc'
      });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('Content-Type');
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should reject malformed JSON bodies', async () => {
      const request = new Request('https://test.com/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ not json'
      });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid JSON body');
    });

    it('should reject a missing trace id', async () => {
      const request = createPostRequest('/feedback', { event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('traceId');
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should reject a trace id that is not id-shaped', async () => {
      const request = createPostRequest('/feedback', { traceId: 'not a trace id!', event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.status).toBe(400);
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should reject a missing event', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('event');
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should reject unsupported events so callers cannot invent scores', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_loved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.supportedEvents).toEqual([
        'recipe_saved',
        'recipe_discarded',
        'recipe_regenerated',
        'recipe_edited',
        'recipe_planned',
        'recipe_cooked'
      ]);
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should record expanded lifecycle events and optional surface label', async () => {
      for (const [event, expectedName, expectedValue, expectedCategory] of [
        ['recipe_discarded', 'user_saved_recipe', 0, 'negative'],
        ['recipe_regenerated', 'user_regenerated', 0, 'negative'],
        ['recipe_edited', 'user_edited_after_save', 0, 'negative'],
        ['recipe_planned', 'user_planned_recipe', 1, 'positive'],
        ['recipe_cooked', 'user_cooked_recipe', 1, 'positive']
      ]) {
        logTraceFeedback.mockClear();
        const request = createPostRequest('/feedback', {
          traceId: TRACE_ID,
          event,
          recipeId: 'r-1',
          surface: 'mcp'
        });
        const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);
        expect(response.status).toBe(200);
        expect(logTraceFeedback).toHaveBeenCalledWith(TRACE_ID, expect.objectContaining({
          name: expectedName,
          value: expectedValue,
          categoryName: expectedCategory,
          reason: expect.stringContaining('surface: mcp')
        }));
      }
    });
  });

  describe('Graceful degradation', () => {
    it('should succeed without recording when tracing is disabled', async () => {
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnv, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({
        success: true,
        recorded: false,
        reason: 'tracing_disabled',
        event: 'recipe_saved'
      });
      expect(logTraceFeedback).not.toHaveBeenCalled();
    });

    it('should succeed without recording when the Opik client is unhealthy', async () => {
      isHealthy.mockReturnValue(false);
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.recorded).toBe(false);
      expect(data.reason).toBe('tracing_disabled');
    });

    it('should report failure when the score could not be logged', async () => {
      logTraceFeedback.mockResolvedValue(false);
      const request = createPostRequest('/feedback', { traceId: TRACE_ID, event: 'recipe_saved' });
      const response = await handleFeedback(request, mockEnvWithOpik, corsHeaders);
      const data = await response.json();

      expect(response.status).toBe(500);
      expect(data.success).toBe(false);
      expect(data.recorded).toBe(false);
    });
  });

  describe('Deterministic trace auto-scoring', () => {
    it('builds quality, coverage, safety, remediation, and pantry utilization scores', () => {
      const recipe = {
        ingredients: ['200 g mushrooms', '1 cup rice', '2 cloves garlic'],
        qualityBar: {
          status: 'passed',
          score: 95,
          ingredientStepCoverage: 100,
          allergenCheck: 'passed',
          warnings: []
        },
        processSafetySummary: { status: 'passed' },
        allergenSummary: { blocked: false }
      };
      const scores = buildDeterministicTraceScores(
        recipe,
        {
          usePantry: true,
          pantryIngredients: [{ name: 'Mushrooms' }, { name: 'Spinach' }]
        },
        null
      );

      expect(scores).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'quality_score', value: 0.95, categoryName: 'passed' }),
        expect.objectContaining({ name: 'ingredient_coverage', value: 1, categoryName: 'high' }),
        expect.objectContaining({ name: 'process_safety_pass', value: 1, categoryName: 'pass' }),
        expect.objectContaining({ name: 'allergen_safety_pass', value: 1, categoryName: 'pass' }),
        expect.objectContaining({ name: 'remediation_triggered', value: 0, categoryName: 'clean' }),
        expect.objectContaining({ name: 'pantry_utilization', value: 0.5, categoryName: 'used' })
      ]));
    });

    it('records remediation_triggered=1 and warning/fail categories when gates flag issues', () => {
      const scores = buildDeterministicTraceScores(
        {
          ingredients: ['1 cup pasta'],
          qualityBar: {
            status: 'needs_review',
            score: 70,
            ingredientStepCoverage: 60,
            allergenCheck: 'blocked',
            warnings: ['ingredient_step_coverage']
          },
          processSafetySummary: { blocked: true }
        },
        { usePantry: false, pantryIngredients: [] },
        { attempts: 2 }
      );

      const byName = Object.fromEntries(scores.map((s) => [s.name, s]));
      expect(byName.quality_score.value).toBe(0.7);
      expect(byName.ingredient_coverage).toMatchObject({ value: 0.6, categoryName: 'low' });
      expect(byName.process_safety_pass.value).toBe(0);
      expect(byName.allergen_safety_pass.value).toBe(0);
      expect(byName.remediation_triggered).toMatchObject({ value: 1, categoryName: 'remediated' });
      expect(byName.pantry_utilization).toBeUndefined();
    });
  });
});
