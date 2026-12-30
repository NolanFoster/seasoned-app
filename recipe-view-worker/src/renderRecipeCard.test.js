import { describe, it, expect } from 'vitest';
import { renderRecipeCard } from './renderRecipeCard.js';

describe('renderRecipeCard', () => {
  it('should render basic recipe with string ingredients and instructions', () => {
    const html = renderRecipeCard({
      name: 'Pasta',
      ingredients: ['200g pasta', 'salt'],
      instructions: ['Boil water', 'Cook pasta'],
    });
    expect(html).toContain('Pasta');
    expect(html).toContain('<li>200g pasta</li>');
    expect(html).toContain('<li>Boil water</li>');
  });

  it('should handle instruction objects with .text property', () => {
    const html = renderRecipeCard({
      name: 'Test',
      instructions: [{ text: 'Mix ingredients' }],
    });
    expect(html).toContain('Mix ingredients');
  });

  it('should handle instruction objects with .name property', () => {
    const html = renderRecipeCard({
      name: 'Test',
      instructions: [{ name: 'Preheat oven' }],
    });
    expect(html).toContain('Preheat oven');
  });

  it('should JSON.stringify instruction objects with no text or name', () => {
    const inst = { order: 1, action: 'stir' };
    const html = renderRecipeCard({
      name: 'Test',
      instructions: [inst],
    });
    // JSON.stringify output is HTML-escaped, so quotes become &quot;
    expect(html).toContain('&quot;order&quot;');
    expect(html).toContain('&quot;stir&quot;');
  });

  it('should handle ingredient objects with .name property', () => {
    const html = renderRecipeCard({
      name: 'Test',
      ingredients: [{ name: '2 cups flour' }],
    });
    expect(html).toContain('2 cups flour');
  });

  it('should JSON.stringify ingredient objects with no name', () => {
    const html = renderRecipeCard({
      name: 'Test',
      ingredients: [{ amount: 2, unit: 'cups' }],
    });
    // JSON.stringify output is HTML-escaped, so quotes become &quot;
    expect(html).toContain('&quot;amount&quot;');
    expect(html).toContain('&quot;cups&quot;');
  });

  it('should escape HTML in recipe fields', () => {
    const html = renderRecipeCard({
      name: '<b>Bold</b>',
      description: '<script>alert(1)</script>',
      ingredients: ['<img src=x>'],
      instructions: ['<b>step</b>'],
    });
    expect(html).not.toContain('<b>Bold</b>');
    expect(html).toContain('&lt;b&gt;Bold&lt;/b&gt;');
    expect(html).not.toContain('<script>');
  });

  it('should handle null/undefined recipe fields gracefully', () => {
    const html = renderRecipeCard({
      name: 'Minimal',
    });
    expect(html).toContain('Minimal');
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('null');
  });

  it('should render parseDuration for numeric duration', () => {
    const html = renderRecipeCard({
      name: 'Timed Recipe',
      prep_time: 30,
      cook_time: 45,
    });
    expect(html).toContain('30 min');
    expect(html).toContain('45 min');
  });

  it('should render parseDuration for ISO 8601 duration with hours and minutes', () => {
    const html = renderRecipeCard({
      name: 'Long Recipe',
      prep_time: 'PT1H30M',
    });
    expect(html).toContain('1 hr');
    expect(html).toContain('30 min');
  });

  it('should return raw value for non-ISO duration strings', () => {
    const html = renderRecipeCard({
      name: 'Recipe',
      prep_time: '30 minutes',
    });
    expect(html).toContain('30 minutes');
  });

  it('should not render cook button when there are no instructions', () => {
    const html = renderRecipeCard({ name: 'No Steps', instructions: [] });
    expect(html).not.toContain('cook-btn');
  });

  it('should render source badge for ai_generated recipes', () => {
    const html = renderRecipeCard({ name: 'AI Recipe', source: 'ai_generated' });
    expect(html).toContain('AI Generated');
  });

  it('should render source badge for clipped recipes', () => {
    const html = renderRecipeCard({ name: 'Clipped', source: 'clipped' });
    expect(html).toContain('Clipped');
  });

  it('should hide source link for ai_generated recipes', () => {
    const html = renderRecipeCard({
      name: 'AI',
      source: 'ai_generated',
      source_url: 'https://example.com',
    });
    expect(html).not.toContain('source-link');
  });

  it('should hide seasoned.app storage identifiers and mcp_agent source links', () => {
    const mcp = renderRecipeCard({
      name: 'Agent recipe',
      source: 'mcp_agent',
      source_url: 'https://seasoned.app/mcp/agent-recipe-abc123',
    });
    expect(mcp).not.toContain('source-link');
    expect(mcp).not.toContain('https://seasoned.app/mcp/agent-recipe-abc123');
    expect(mcp).toContain('From agent');

    const orphanIdentifier = renderRecipeCard({
      name: 'Odd source',
      source: 'clipped',
      source_url: 'https://seasoned.app/mcp/odd-abc',
    });
    expect(orphanIdentifier).not.toContain('source-link');
  });

  it('should show source link for clipped recipes', () => {
    const html = renderRecipeCard({
      name: 'Clipped',
      source: 'clipped',
      source_url: 'https://example.com/original',
    });
    expect(html).toContain('source-link');
    expect(html).toContain('https://example.com/original');
  });

  it('should include an accessible share control', () => {
    const html = renderRecipeCard({ name: 'Shareable' });
    expect(html).toContain('id="share-btn"');
    expect(html).toContain('aria-label="Share recipe"');
  });
});

describe('renderRecipeCard uncertainty disclosure', () => {
  it('includes a machine-readable uncertainty notice on AI-touched share cards', () => {
    const html = renderRecipeCard({
      name: 'AI recipe',
      source: 'ai_generated',
      ingredients: ['1 cup seasoning blend'],
      uncertaintySummary: {
        checked: true,
        level: 'abstain',
        abstained: true,
        dimensions: {
          allergen_coverage: { level: 'abstain' },
          nutrition: { level: 'abstain' },
        },
        reasons: ['opaque_or_precautionary_ingredient_terms'],
      },
    })

    expect(html).toContain('data-uncertainty-level="abstain"')
    expect(html).toContain('Safety information needs review')
    expect(html).toContain('opaque_or_precautionary_ingredient_terms')
  })

  it('does not add uncertainty chrome when the summary is high confidence', () => {
    const html = renderRecipeCard({
      name: 'Verified recipe',
      uncertaintySummary: {
        checked: true,
        level: 'high',
        dimensions: { nutrition: { level: 'high' } },
      },
    })
    expect(html).not.toContain('recipe-uncertainty-banner')
  })
})

describe('renderRecipeCard ingredient sub-sections (#642)', () => {
  it('renders grouped sub-sections with h4 headings and separate semantic ul lists', () => {
    const html = renderRecipeCard({
      name: 'Layer Cake',
      ingredients: [
        'Cooking spray',
        'For the cake:',
        '2 cups flour',
        '### For the frosting:',
        '**Glaze:**',
        '1 cup sugar',
        'For the topping',
        '1 cup berries',
        { type: 'header', name: 'Garnish' },
        '1 sprig parsley',
        { name: 'mint leaves', section: 'Finishing' },
        { name: 'lemon zest', group: 'Finishing' },
      ],
    });

    expect(html).toContain('<ul><li>Cooking spray</li></ul>');
    expect(html).toContain('<div class="recipe-ingredient-group"><h4 class="recipe-ingredient-subheading">For the cake</h4><ul><li>2 cups flour</li></ul></div>');
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">Glaze</h4>');
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">For the topping</h4>');
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">Garnish</h4>');
    expect(html).toContain('<h4 class="recipe-ingredient-subheading">Finishing</h4>');
    expect(html).not.toContain('For the frosting</h4>');
  });

  it('escapes HTML in ingredient sub-section headings', () => {
    const html = renderRecipeCard({
      name: 'Escaped',
      ingredients: ['<script>bad</script>:', '1 cup rice'],
    });
    expect(html).not.toContain('<script>bad</script>');
    expect(html).toContain('&lt;script&gt;bad&lt;/script&gt;');
  });

  it('renders quantity, unit, and name for structured ingredient objects and respects header flags', () => {
    const html = renderRecipeCard({
      name: 'Structured Stir Fry',
      ingredients: [
        { text: 'For the sauce:' },
        { quantity: 2, unit: 'tbsp', name: 'soy sauce' },
        { amount: 1, measure: 'cup', ingredient: 'broth' },
        { raw: '1 tsp sesame oil' },
        { isHeader: false, name: 'kosher salt' },
        { quantity: 2, unit: 'cups', name: '2 cups water' },
        { quantity: 1, unit: 'cup', name: '2% milk' },
        { quantity: 2, name: '2 eggs' },
        42,
      ],
    });

    expect(html).toContain('<h4 class="recipe-ingredient-subheading">For the sauce</h4>');
    expect(html).toContain('<li>2 tbsp soy sauce</li>');
    expect(html).toContain('<li>1 cup broth</li>');
    expect(html).toContain('<li>1 tsp sesame oil</li>');
    expect(html).toContain('<li>kosher salt</li>');
    expect(html).toContain('<li>2 cups water</li>');
    expect(html).toContain('<li>1 cup 2% milk</li>');
    expect(html).toContain('<li>2 eggs</li>');
    expect(html).toContain('<li>42</li>');
  });
});
