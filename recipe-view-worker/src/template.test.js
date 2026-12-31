import vm from 'node:vm';
import { describe, it, expect, vi } from 'vitest';
import { generateRecipeHTML } from './template.js';

// Mock the shared utility functions
vi.mock('../../shared/utility-functions.js', () => ({
  formatDuration: vi.fn((duration) => {
    if (!duration) return '';
    // Simple mock implementation
    const match = duration?.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
    if (match) {
      const hours = match[1];
      const minutes = match[2];
      if (hours && minutes) return `${hours} hour${hours > 1 ? 's' : ''} ${minutes} minutes`;
      if (hours) return `${hours} hour${hours > 1 ? 's' : ''}`;
      if (minutes) return `${minutes} minutes`;
    }
    return duration;
  }),
  formatIngredientAmount: vi.fn((ingredient) => ingredient)
}));

describe('generateRecipeHTML', () => {
  it('should generate HTML with basic recipe data', () => {
    const recipe = {
      name: 'Test Recipe',
      description: 'A test recipe description',
      ingredients: ['Ingredient 1', 'Ingredient 2'],
      instructions: ['Step 1', 'Step 2'],
      prepTime: 'PT15M',
      cookTime: 'PT30M',
      totalTime: 'PT45M',
      recipeYield: '4 servings'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>Test Recipe - Recipe</title>');
    expect(html).toContain('A test recipe description');
    expect(html).toContain('Ingredient 1');
    expect(html).toContain('Ingredient 2');
    expect(html).toContain('Step 1');
    expect(html).toContain('Step 2');
  });

  it('should handle recipe with missing fields', () => {
    const recipe = {
      name: 'Minimal Recipe'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('Minimal Recipe');
    // Check that undefined/null don't appear in the visible content (not in JS)
    // The HTML should not show undefined values in recipe content
    expect(html).not.toMatch(/>undefined</);
    expect(html).not.toMatch(/>null</);
  });

  it('should use "Untitled Recipe" when name is missing', () => {
    const recipe = {
      ingredients: ['Test ingredient']
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('Untitled Recipe');
  });

  it('should include image when provided', () => {
    const recipe = {
      name: 'Recipe with Image',
      imageUrl: 'https://example.com/recipe-image.jpg'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('https://example.com/recipe-image.jpg');
    expect(html).toContain('<img');
    expect(html).toContain('alt="Recipe with Image"');
  });

  it('should handle alternative property names', () => {
    const recipe = {
      name: 'Alternative Props Recipe',
      prep_time: 'PT20M',
      cook_time: 'PT40M',
      total_time: 'PT60M',
      recipe_yield: '6 servings',
      image_url: 'https://example.com/alt-image.jpg',
      source_url: 'https://example.com/recipe-source'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('Alternative Props Recipe');
    expect(html).toContain('https://example.com/alt-image.jpg');
  });

  it('should include Open Graph meta tags', () => {
    const recipe = {
      name: 'Social Media Recipe',
      description: 'Recipe for social sharing',
      imageUrl: 'https://example.com/social-image.jpg'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('<meta property="og:title" content="Social Media Recipe">');
    expect(html).toContain('<meta property="og:description" content="Recipe for social sharing">');
    expect(html).toContain('<meta property="og:image" content="https://example.com/social-image.jpg">');
  });

  it('should include Twitter Card meta tags', () => {
    const recipe = {
      name: 'Twitter Recipe',
      description: 'Recipe for Twitter',
      imageUrl: 'https://example.com/twitter-image.jpg'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('<meta name="twitter:title" content="Twitter Recipe">');
    expect(html).toContain('<meta name="twitter:description" content="Recipe for Twitter">');
    expect(html).toContain('<meta name="twitter:image" content="https://example.com/twitter-image.jpg">');
  });

  it('should handle nutrition information', () => {
    const recipe = {
      name: 'Nutritious Recipe',
      nutrition: {
        calories: '250',
        proteinContent: '20g',
        fatContent: '10g',
        carbohydrateContent: '30g'
      }
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('Nutritious Recipe');
    // Nutrition data should be present in the structured data or displayed
  });

  it('should escape HTML in user content', () => {
    const recipe = {
      name: '<script>alert("XSS")</script>Recipe',
      description: 'Recipe with <strong>HTML</strong> content',
      ingredients: ['<img src=x onerror=alert("XSS")>']
    };

    const html = generateRecipeHTML(recipe);

    expect(html).not.toContain('<script>alert("XSS")</script>');
    expect(html).not.toContain('<img src=x onerror=alert("XSS")>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should handle video URL when provided', () => {
    const recipe = {
      name: 'Recipe with Video',
      videoUrl: 'https://example.com/recipe-video.mp4'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('Recipe with Video');
    // Video URL should be included if the template supports it
  });

  it('should not show source link for ai_generated recipes', () => {
    const recipe = {
      name: 'AI Recipe',
      source: 'ai_generated',
      source_url: 'https://seasoned.app/ai/ai-1773098213967'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).not.toContain('class="source-link"');
    expect(html).not.toContain('https://seasoned.app/ai/ai-1773098213967');
  });

  it('should not show seasoned.app/mcp storage identifiers as source links', () => {
    const recipe = {
      name: 'MCP Recipe',
      source: 'mcp_agent',
      source_url: 'https://seasoned.app/mcp/mcp-recipe-abc123'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).not.toContain('class="source-link"');
    expect(html).not.toContain('https://seasoned.app/mcp/mcp-recipe-abc123');
    expect(html).toContain('id="share-btn"');
    expect(html).toContain('navigator.share');
  });

  it('should show source link for clipped recipes', () => {
    const recipe = {
      name: 'Clipped Recipe',
      source: 'clipped',
      source_url: 'https://example.com/original-recipe'
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toContain('class="source-link"');
    expect(html).toContain('https://example.com/original-recipe');
    expect(html).toContain('id="share-btn"');
  });

  it('should generate valid HTML structure', () => {
    const recipe = {
      name: 'Valid HTML Recipe',
      ingredients: ['Ingredient 1'],
      instructions: ['Step 1']
    };

    const html = generateRecipeHTML(recipe);

    expect(html).toMatch(/<!DOCTYPE html>/i);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<head>');
    expect(html).toContain('</head>');
    expect(html).toContain('<body>');
    expect(html).toContain('</body>');
    expect(html).toContain('</html>');
  });

  it('should use default meta description when recipe has no description', () => {
    const recipe = { name: 'No Desc Recipe' };
    const html = generateRecipeHTML(recipe);
    expect(html).toContain('View the recipe for No Desc Recipe');
  });

  it('should handle ingredient objects in structured data (ingredientToString)', () => {
    const recipe = {
      name: 'Object Ingredients',
      ingredients: [
        { name: '1 cup sugar' },
        { text: '2 eggs' },
        { amount: 3, unit: 'tbsp' }
      ]
    };
    const html = generateRecipeHTML(recipe);
    // .name and .text values appear as plain strings in the structured data script
    expect(html).toContain('1 cup sugar');
    expect(html).toContain('2 eggs');
    // Fallback JSON.stringify result is embedded in the outer JSON array, so keys are visible
    expect(html).toContain('amount');
    expect(html).toContain('tbsp');
  });

  it('should handle numeric prep/cook time for wake lock duration', () => {
    const recipe = {
      name: 'Numeric Times',
      prep_time: 20,
      cook_time: 40,
    };
    // Numeric durations should not break HTML generation
    const html = generateRecipeHTML(recipe);
    expect(html).toContain('Numeric Times');
  });

  it('should handle non-ISO duration strings without crashing', () => {
    const recipe = {
      name: 'Plain Time',
      prep_time: '20 minutes',
      cook_time: '40 minutes',
    };
    const html = generateRecipeHTML(recipe);
    expect(html).toContain('Plain Time');
  });

  it('should handle empty/falsy escapeHtml input without crashing', () => {
    // Recipe with empty name edge case — goes through escapeHtml('')
    const recipe = { title: 'Fallback Title' };
    const html = generateRecipeHTML(recipe);
    expect(html).toContain('Fallback Title');
  });

  describe('Cooking Navigator embedded timer reliability (#728)', () => {
    it('anchors timers to wall-clock endsAt, reuses one AudioContext, vibrates, alerts, and restores title', () => {
      const html = generateRecipeHTML({
        name: 'Timer Pasta',
        ingredients: ['200g pasta'],
        instructions: ['Boil pasta for 5 minutes.'],
      });

      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).toBeTruthy();

      let nowMs = 1_700_000_000_000;
      const docListeners = {};
      const winListeners = {};
      const intervals = new Map();
      let nextIntervalId = 1;

      const audioCtx = {
        state: 'suspended',
        currentTime: 0,
        destination: {},
        resume: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        createOscillator: vi.fn(() => ({
          type: 'sine',
          frequency: { value: 0 },
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        })),
        createGain: vi.fn(() => ({
          gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(),
        })),
      };
      const AudioContextMock = vi.fn(() => audioCtx);
      const vibrateMock = vi.fn();

      let overlayClickHandler = null;
      const overlay = {
        id: 'cn-overlay',
        className: 'cn-overlay',
        innerHTML: '',
        addEventListener: (ev, fn) => {
          if (ev === 'click') overlayClickHandler = fn;
        },
        remove: vi.fn(),
      };
      const cookBtn = {
        addEventListener: (ev, fn) => {
          if (ev === 'click') cookBtn._onClick = fn;
        },
      };
      const wakeBtn = {
        style: {},
        classList: { add: vi.fn(), remove: vi.fn(), contains: () => false },
        addEventListener: vi.fn(),
      };
      const wakeIcon = { textContent: '' };
      const timerTimeEl = { textContent: '' };

      const fakeDocument = {
        title: 'Timer Pasta - Recipe',
        visibilityState: 'visible',
        addEventListener: (ev, fn) => {
          (docListeners[ev] ||= []).push(fn);
        },
        getElementById: (id) => {
          if (id === 'cook-btn') return cookBtn;
          if (id === 'wake-lock-btn') return wakeBtn;
          if (id === 'wake-lock-icon') return wakeIcon;
          if (id === 'cn-overlay') return overlay;
          if (id === 'cn-pt-cn-t-0-0') return timerTimeEl;
          return null;
        },
        createElement: () => overlay,
        querySelector: (sel) => {
          if (sel === '.recipe-card') return { appendChild: vi.fn() };
          return null;
        },
      };

      const fakeWindow = {
        AudioContext: AudioContextMock,
        addEventListener: (ev, fn) => {
          (winListeners[ev] ||= []).push(fn);
        },
      };

      const fakeDate = class extends Date {
        static now() {
          return nowMs;
        }
      };

      const context = {
        window: fakeWindow,
        document: fakeDocument,
        navigator: { vibrate: vibrateMock },
        Date: fakeDate,
        setInterval: (fn) => {
          const id = nextIntervalId++;
          intervals.set(id, fn);
          return id;
        },
        clearInterval: (id) => intervals.delete(id),
        setTimeout: vi.fn(() => 999),
        clearTimeout: vi.fn(),
        console,
      };
      context.globalThis = context;

      vm.runInNewContext(scriptMatch[1], context);

      // Open Cooking Navigator
      cookBtn._onClick();
      expect(overlay.innerHTML).toContain('data-cn-action="timer-start"');

      // Start the 5 minutes timer via user click
      const startBtn = {
        disabled: false,
        getAttribute: (attr) => ({
          'data-cn-action': 'timer-start',
          'data-cn-id': 'cn-t-0-0',
          'data-label': '5 minutes',
          'data-secs': '300',
        }[attr] ?? null),
      };
      overlayClickHandler({ target: { closest: () => startBtn } });

      expect(AudioContextMock).toHaveBeenCalledTimes(1);
      expect(audioCtx.resume).toHaveBeenCalledTimes(1);
      expect(fakeDocument.title).toContain('05:00 5 minutes');

      // Jump wall-clock 2 minutes while hidden, then wake via visibilitychange
      fakeDocument.visibilityState = 'hidden';
      nowMs += 120_000;
      fakeDocument.visibilityState = 'visible';
      docListeners.visibilitychange.forEach((fn) => fn());
      expect(timerTimeEl.textContent).toBe('03:00');

      // Jump past end and wake via focus -> completes, vibrates, alerts, reuses AudioContext
      nowMs += 185_000;
      winListeners.focus.forEach((fn) => fn());
      expect(overlay.innerHTML).toContain('role="alert"');
      expect(overlay.innerHTML).toContain('5 minutes timer finished');
      expect(vibrateMock).toHaveBeenCalledWith([200, 100, 200]);
      expect(AudioContextMock).toHaveBeenCalledTimes(1);
      expect(fakeDocument.title).toContain('5 minutes done');

      // Close Cooking Navigator -> closes AudioContext and restores document.title
      const closeBtn = {
        disabled: false,
        getAttribute: (attr) => (attr === 'data-cn-action' ? 'close' : null),
      };
      overlayClickHandler({ target: { closest: () => closeBtn } });
      expect(audioCtx.close).toHaveBeenCalledTimes(1);
      expect(fakeDocument.title).toBe('Timer Pasta - Recipe');
    });
  });

  it('formats structured ingredients and excludes section headers from Cooking Navigator rawIngredients', () => {
    const recipe = {
      name: 'Sectioned Soup',
      ingredients: [
        'For the broth:',
        { amount: 4, unit: 'cups', ingredient: 'dashi' },
        { quantity: 2, unit: 'tbsp', name: 'miso paste' },
        { isHeader: true, label: 'Toppings' },
        '2 scallions',
      ],
      instructions: ['Simmer dashi and whisk in miso paste.'],
    };

    const html = generateRecipeHTML(recipe);
    const match = html.match(/var rawIngredients = (\[.*?\]);/);
    expect(match).not.toBeNull();
    const rawIngredients = JSON.parse(match[1]);
    expect(rawIngredients).toEqual(['4 cups dashi', '2 tbsp miso paste', '2 scallions']);
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">For the broth</h4>');
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">Toppings</h4>');
  });
});

describe('untrusted recipe text and links', () => {
  const payload = '</script><script>globalThis.pwned = true</script>';

  it.each([
    ['name', { name: payload, instructions: ['Stir.'] }],
    ['ingredient', { name: 'Soup', ingredients: [payload], instructions: ['Stir.'] }],
    ['instruction', { name: 'Soup', instructions: [payload] }],
  ])('cannot close the inline script from the %s', (_field, recipe) => {
    const html = generateRecipeHTML(recipe);
    expect(html).not.toContain(payload);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
    expect(() => new vm.Script(script)).not.toThrow();
    expect(script).toContain('\\u003c/script>');
  });

  it('drops source and video links that are not http(s)', () => {
    const html = generateRecipeHTML({
      name: 'Soup', source: 'clipped', source_url: 'javascript:alert(1)', video_url: 'javascript:alert(2)',
    });
    expect(html).not.toContain('javascript:alert');
  });
});

describe('share button behavior', () => {
  async function clickShare(navigator) {
    const html = generateRecipeHTML({ name: 'Soup' });
    const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
    let onClick;
    const status = { setAttribute() {}, textContent: '' };
    const button = { insertAdjacentElement() {}, addEventListener: (_type, fn) => { onClick = fn; } };
    vm.runInNewContext(script, {
      navigator,
      window: { location: { href: 'https://recipe.test/recipe/r1' }, setTimeout() {} },
      document: { getElementById: (id) => (id === 'share-btn' ? button : null), createElement: () => status, addEventListener() {} },
    });
    onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return status.textContent;
  }

  it('copies nothing when the person cancels the share sheet', async () => {
    const writeText = vi.fn().mockResolvedValue();
    const share = vi.fn().mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    expect(await clickShare({ share, clipboard: { writeText } })).toBe('');
    expect(share).toHaveBeenCalledWith({ title: 'Soup', url: 'https://recipe.test/recipe/r1' });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies the link when sharing is unavailable or fails', async () => {
    const writeText = vi.fn().mockResolvedValue();
    expect(await clickShare({ clipboard: { writeText } })).toBe('Link copied');
    const share = vi.fn().mockRejectedValue(new Error('not allowed'));
    expect(await clickShare({ share, clipboard: { writeText } })).toBe('Link copied');
    expect(writeText).toHaveBeenCalledTimes(2);
  });
});
