import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import RecipeCard from '../RecipeCard';
import { MealPlanProvider } from '../MealPlanContext.jsx';

const flagOverrides = { 'elevate-recipe': true }
jest.mock('../flaggly.js', () => ({
  useFlag: (key) => flagOverrides[key] ?? true,
  flaggly: {},
}))

const baseRecipe = {
  id: 'r1',
  source: 'clipped',
  name: 'Spaghetti Carbonara',
  description: 'A classic Italian pasta dish.',
  image: 'https://example.com/carbonara.jpg',
  prep_time: '10 minutes',
  cook_time: '20 minutes',
  recipe_yield: '4',
  ingredients: ['200g spaghetti', '100g pancetta', '2 eggs'],
  instructions: ['Boil pasta.', 'Fry pancetta.', 'Combine.'],
  source_url: 'https://example.com/carbonara',
};

function renderCard(overrides = {}, props = {}) {
  const recipe = { ...baseRecipe, ...overrides };
  const onClose = jest.fn();
  const onElevate = jest.fn();
  const { rerender, container } = render(
    <RecipeCard
      recipe={recipe}
      onClose={onClose}
      onElevate={onElevate}
      isElevating={false}
      {...props}
    />
  );
  return { onClose, onElevate, rerender, recipe, container };
}

describe('RecipeCard — rendering', () => {
  test('renders recipe name', () => {
    renderCard();
    expect(screen.getByRole('heading', { name: /Spaghetti Carbonara/i })).toBeInTheDocument();
  });

  test('renders description', () => {
    renderCard();
    expect(screen.getByText(/classic Italian pasta dish/i)).toBeInTheDocument();
  });

  test('renders prep_time, cook_time and recipe_yield meta', () => {
    renderCard();
    expect(screen.getByText(/10 minutes/i)).toBeInTheDocument();
    expect(screen.getByText(/20 minutes/i)).toBeInTheDocument();
    expect(screen.getByText(/Serves/i)).toBeInTheDocument();
  });

  test('renders source URL link', () => {
    renderCard();
    const link = screen.getByRole('link', { name: /source/i });
    expect(link).toHaveAttribute('href', 'https://example.com/carbonara');
    expect(link).toHaveAttribute('target', '_blank');
  });

  test('does not render source link when source_url is absent', () => {
    renderCard({ source_url: '' });
    expect(screen.queryByRole('link', { name: /source/i })).not.toBeInTheDocument();
  });

  test('does not render source link for ai_generated recipes', () => {
    renderCard({ source: 'ai_generated', source_url: 'https://seasoned.app/ai/ai-1773098213967' });
    expect(screen.queryByRole('link', { name: /source/i })).not.toBeInTheDocument();
  });

  test('renders image when present', () => {
    renderCard();
    const img = screen.getByRole('img', { name: /Spaghetti Carbonara/i });
    expect(img).toHaveAttribute('src', 'https://example.com/carbonara.jpg');
  });

  test('does not render image when absent', () => {
    renderCard({ image: '' });
    expect(screen.queryByRole('img', { name: /Spaghetti Carbonara/i })).not.toBeInTheDocument();
  });

  test('renders all ingredients', () => {
    renderCard();
    expect(screen.getByText('200g spaghetti')).toBeInTheDocument();
    expect(screen.getByText('100g pancetta')).toBeInTheDocument();
    expect(screen.getByText('2 eggs')).toBeInTheDocument();
  });

  test('renders string instructions', () => {
    renderCard();
    expect(screen.getByText('Boil pasta.')).toBeInTheDocument();
    expect(screen.getByText('Fry pancetta.')).toBeInTheDocument();
  });

  test('renders object instructions via .text', () => {
    renderCard({
      instructions: [
        { text: 'Mix everything together.' },
        { name: 'Serve hot.' },
      ],
    });
    expect(screen.getByText('Mix everything together.')).toBeInTheDocument();
    expect(screen.getByText('Serve hot.')).toBeInTheDocument();
  });

  test('renders nothing for empty ingredients or instructions', () => {
    renderCard({ ingredients: [], instructions: [] });
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });
});

describe('RecipeCard — source badges', () => {
  test('shows "Clipped" badge for clipped source', () => {
    renderCard({ source: 'clipped' });
    expect(screen.getByText('Clipped')).toBeInTheDocument();
  });

  test('shows "AI Generated" badge for ai_generated source', () => {
    renderCard({ source: 'ai_generated' });
    expect(screen.getByText('AI Generated')).toBeInTheDocument();
  });

  test('shows "Elevated" badge for elevated source', () => {
    renderCard({ source: 'elevated' });
    expect(screen.getByText('Elevated')).toBeInTheDocument();
  });

  test('shows no badge for unknown source', () => {
    renderCard({ source: 'unknown' });
    expect(screen.queryByText('Recipe')).not.toBeInTheDocument();
  });
});

describe('RecipeCard — promoted header actions (Close, Cook, Save)', () => {
  test('renders Close, Cook, and Save controls directly without opening a menu', () => {
    const onSave = jest.fn();
    const { container } = renderCard({}, { onSave });

    const header = container.querySelector('.recipe-card-header');
    expect(header).toContainElement(screen.getByRole('button', { name: 'Close recipe' }));
    expect(header).toContainElement(screen.getByRole('button', { name: 'Start step-by-step cooking mode' }));
    expect(header).toContainElement(screen.getByRole('button', { name: 'Save recipe' }));
    expect(screen.queryByTitle('Remix with AI')).not.toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  test('calls onClose immediately when Close button is clicked', () => {
    const { onClose } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Close recipe' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('calls onSave in one tap and reflects saving/saved/error states', () => {
    const onSave = jest.fn();
    const { rerender } = renderCard({}, { onSave, saveState: 'idle' });

    const saveBtn = screen.getByRole('button', { name: 'Save recipe' });
    expect(saveBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(saveBtn);
    expect(onSave).toHaveBeenCalledTimes(1);

    rerender(
      <RecipeCard recipe={baseRecipe} onClose={jest.fn()} onElevate={jest.fn()} onSave={onSave} saveState="saving" />
    );
    expect(screen.getByRole('button', { name: 'Saving recipe' })).toBeDisabled();
    expect(screen.getByText('Saving…')).toBeInTheDocument();

    rerender(
      <RecipeCard recipe={baseRecipe} onClose={jest.fn()} onElevate={jest.fn()} onSave={onSave} saveState="saved" />
    );
    const savedBtn = screen.getByRole('button', { name: 'Recipe saved' });
    expect(savedBtn).toBeDisabled();
    expect(savedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Saved')).toBeInTheDocument();

    rerender(
      <RecipeCard recipe={baseRecipe} onClose={jest.fn()} onElevate={jest.fn()} onSave={onSave} saveState="error" />
    );
    expect(screen.getByRole('button', { name: 'Save recipe' })).toHaveClass('error');
  });
});

describe('RecipeCard — share button', () => {
  const shareUrl = 'https://recipe-view-worker.example.workers.dev/recipe/abc123';

  test('share button is not rendered when shareUrl is not provided', () => {
    renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.queryByTitle('Share recipe')).not.toBeInTheDocument();
  });

  test('share button is rendered when shareUrl is provided', () => {
    renderCard({}, { shareUrl });
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByTitle('Share recipe')).toBeInTheDocument();
  });

  test('share button calls navigator.share when available', () => {
    const shareMock = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { value: shareMock, configurable: true });
    renderCard({}, { shareUrl });
    fireEvent.click(screen.getByTitle('More options'));
    fireEvent.click(screen.getByTitle('Share recipe'));
    expect(shareMock).toHaveBeenCalledWith({
      title: baseRecipe.name,
      url: shareUrl,
    });
    delete navigator.share;
  });

  test('share button copies to clipboard when navigator.share is unavailable', async () => {
    const writeTextMock = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    renderCard({}, { shareUrl });
    fireEvent.click(screen.getByTitle('More options'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Share recipe'));
    });
    expect(writeTextMock).toHaveBeenCalledWith(shareUrl);
    await waitFor(() => expect(screen.getByText('Copied!')).toBeInTheDocument());
  });
});

describe('RecipeCard — unified overflow menu & AI actions', () => {
  test('calls onElevate from the single More options menu', () => {
    const { onElevate } = renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    fireEvent.click(screen.getByTitle(/Elevate this recipe/i));
    expect(onElevate).toHaveBeenCalledTimes(1);
  });

  test('elevate button is disabled while isElevating', () => {
    renderCard({}, { isElevating: true });
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByTitle(/Elevate this recipe/i)).toBeDisabled();
  });

  test('elevate button shows "Elevating…" text while isElevating', () => {
    renderCard({}, { isElevating: true });
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByText('Elevating…')).toBeInTheDocument();
  });

  test('elevate button is enabled when not elevating', () => {
    renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByTitle(/Elevate this recipe/i)).not.toBeDisabled();
  });

  test('elevate button shows "Elevate" text when not elevating', () => {
    renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByText('Elevate')).toBeInTheDocument();
  });

  test('groups secondary actions with separators and renders SVG icons without emoji', () => {
    Object.defineProperty(navigator, 'wakeLock', {
      value: { request: jest.fn().mockResolvedValue({ addEventListener: jest.fn(), release: jest.fn() }) },
      configurable: true,
    });
    renderCard({}, { shareUrl: 'https://example.com/share', onEdit: jest.fn(), onOpenNotes: jest.fn() });
    fireEvent.click(screen.getByTitle('More options'));

    const menu = screen.getByRole('menu', { name: 'Recipe actions' });
    expect(screen.getAllByRole('separator')).toHaveLength(2);
    expect(menu).not.toHaveTextContent('☀️');
    expect(menu).not.toHaveTextContent('🌙');

    const wakeItem = screen.getByRole('menuitem', { name: 'Keep awake' });
    expect(wakeItem.querySelector('svg')).toBeInTheDocument();

    delete navigator.wakeLock;
  });
});

describe('RecipeCard — wake lock SVG & auto-off', () => {
  afterEach(() => {
    delete navigator.wakeLock;
  });

  test('toggles screen wake lock using SVG icons and displays auto-off duration', async () => {
    const release = jest.fn();
    const addEventListener = jest.fn();
    const request = jest.fn().mockResolvedValue({ release, addEventListener });
    Object.defineProperty(navigator, 'wakeLock', {
      value: { request },
      configurable: true,
    });

    renderCard({ prep_time: 'PT10M', cook_time: 'PT20M' });
    fireEvent.click(screen.getByTitle('More options'));

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Keep awake' }));
    });

    expect(request).toHaveBeenCalledWith('screen');
    const activeItem = screen.getByRole('menuitem', { name: /Screen on/i });
    expect(activeItem).toHaveTextContent('45m');
    expect(activeItem.querySelector('svg')).toBeInTheDocument();
    expect(activeItem.textContent).not.toMatch(/☀️|🌙/);

    fireEvent.click(activeItem);
    expect(release).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menuitem', { name: 'Keep awake' })).toBeInTheDocument();
  });
});

describe('RecipeCard — elevate-recipe feature flag', () => {
  afterEach(() => {
    flagOverrides['elevate-recipe'] = true;
  });

  test('hides Elevate from the overflow menu when elevate-recipe flag is disabled', () => {
    flagOverrides['elevate-recipe'] = false;
    renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.queryByRole('menuitem', { name: /Elevate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
  });

  test('shows Elevate in the overflow menu when elevate-recipe flag is enabled', () => {
    flagOverrides['elevate-recipe'] = true;
    renderCard();
    fireEvent.click(screen.getByTitle('More options'));
    expect(screen.getByRole('menuitem', { name: 'Elevate' })).toBeInTheDocument();
  });

  test('shows and invokes RecipeAdapt inside the overflow menu when enabled', () => {
    const onAdapt = jest.fn();
    renderCard({}, { onAdapt });
    fireEvent.click(screen.getByTitle('More options'));
    fireEvent.click(screen.getByTitle('Adapt this recipe to your diet, time, or equipment'));
    expect(onAdapt).toHaveBeenCalledTimes(1);
  });
});

describe('RecipeCard — accessibility baseline', () => {
  test('exposes overflow menu, skips disabled items on initial focus, supports arrow keys, and restores focus on Escape', () => {
    renderCard();
    const trigger = screen.getByRole('button', { name: 'More recipe options' });

    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);

    const menu = screen.getByRole('menu', { name: 'Recipe actions' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    // Add to Planner is disabled without MealPlanProvider, so Print (first enabled item) receives focus
    const printItem = screen.getByRole('menuitem', { name: 'Print' });
    const elevateItem = screen.getByRole('menuitem', { name: 'Elevate' });
    expect(printItem).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(elevateItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(printItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'End' });
    expect(elevateItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(printItem).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  test('closes menu when clicking outside', () => {
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }));
    expect(screen.getByRole('menu', { name: 'Recipe actions' })).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu', { name: 'Recipe actions' })).not.toBeInTheDocument();
  });
});

describe('RecipeCard — viewport-level planner feedback snackbar', () => {
  afterEach(() => {
    localStorage.clear();
  });

  test('renders planner confirmation toast at viewport level (outside .recipe-card) and allows dismissal', () => {
    const { container } = (() => {
      const result = render(
        <MealPlanProvider>
          <RecipeCard
            recipe={baseRecipe}
            onClose={jest.fn()}
            onElevate={jest.fn()}
            isElevating={false}
          />
        </MealPlanProvider>
      );
      return result;
    })();

    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to Planner' }));

    fireEvent.click(screen.getByRole('button', { name: /Add to Today/i }));
    fireEvent.click(screen.getByRole('button', { name: /Add to Dinner/i }));

    const toast = screen.getByRole('status');
    expect(toast).toHaveTextContent('Added to planner');
    expect(container.querySelector('.recipe-card')).not.toContainElement(toast);
    expect(document.body).toContainElement(toast);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByText('Added to planner')).not.toBeInTheDocument();
  });
});

describe('RecipeCard — food-process safety gates', () => {
  const blockedProcessRecipe = {
    name: 'Canned Green Beans',
    ingredients: ['3 lbs green beans'],
    instructions: ['Follow a tested canning guide.'],
    processSafetySummary: {
      checked: true,
      safe: false,
      status: 'blocked',
      tags: ['home_canning_low_acid'],
      blocked: ['home_canning_low_acid'],
      requires_template: [],
      warnings: [],
      policyActions: [{ tag: 'home_canning_low_acid', label: 'Home canning of low-acid food', policy: 'block' }],
      sources: [],
      cook_gate: 'block',
      disclaimer: 'Seasoned does not certify home preservation.',
    },
  };

  test('refuses to open cooking mode for a blocked technique and shows viewport alert', () => {
    const { container } = renderCard(blockedProcessRecipe);

    fireEvent.click(screen.getByRole('button', { name: /Start step-by-step cooking mode/i }));

    const alert = screen.getByText(/Cooking mode is unavailable/i).closest('[role="alert"]');
    expect(alert).toBeInTheDocument();
    expect(container.querySelector('.recipe-card')).not.toContainElement(alert);
    expect(screen.queryByRole('button', { name: /Exit cooking mode/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
    expect(screen.queryByText(/Cooking mode is unavailable/i)).not.toBeInTheDocument();
  });

  test('opens cooking mode when the process check only warns', () => {
    renderCard({
      name: 'Kimchi',
      instructions: ['Ferment for 5 days.'],
      processSafetySummary: {
        ...blockedProcessRecipe.processSafetySummary,
        safe: true,
        status: 'needs_review',
        blocked: [],
        cook_gate: 'confirm',
        warnings: [{ tag: 'fermentation_anaerobic', label: 'Anaerobic fermentation', reason: 'Verify the brine.', guidance: 'Use a tested guide.' }],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: /Start step-by-step cooking mode/i }));

    expect(screen.queryByText(/Cooking mode is unavailable/i)).not.toBeInTheDocument();
  });

  test('disables the planner action for a blocked technique', () => {
    renderCard(blockedProcessRecipe);

    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }));
    const plannerItem = screen.getByRole('menuitem', { name: /planner/i });

    expect(plannerItem).toBeDisabled();
    expect(plannerItem).toHaveAttribute('title', expect.stringMatching(/food-process safety check/i));
  });
});

describe('RecipeCard — Complete the Meal side pairing interactions', () => {
  test('opens pairing recipe modal and enables cooking meal together in multi-dish Navigator', () => {
    renderCard({
      name: 'Steak Tacos',
      ingredients: ['Flank steak', 'Tortillas', 'Cilantro'],
      instructions: ['Sear steak and slice.'],
    });

    // Verify pairing side cards are present
    expect(screen.getByText('🍽️ Complete the Meal')).toBeInTheDocument();

    // Click View Pairing Recipe
    const viewButtons = screen.getAllByRole('button', { name: /View Pairing Recipe/i });
    expect(viewButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(viewButtons[0]);

    // Modal opens with pairing recipe
    expect(screen.getByText('🍽️ Pairing Recipe')).toBeInTheDocument();
    expect(document.getElementById('side-recipe-title')).toHaveTextContent('Charred Cumin Lime Corn');

    // Close pairing modal
    fireEvent.click(screen.getByRole('button', { name: /Close pairing recipe/i }));
    expect(screen.queryByText('🍽️ Pairing Recipe')).not.toBeInTheDocument();

    // Cook entire meal together
    const cookTogetherBtn = screen.getByRole('button', { name: /Cook Entire Meal Together/i });
    fireEvent.click(cookTogetherBtn);

    // Multi-dish CookingNavigator should be open
    expect(screen.getByRole('dialog', { name: /Cooking navigator/i })).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: /Dishes being cooked/i })).toBeInTheDocument();
  });
});


describe('RecipeCard — same-ID content edits', () => {
  test('shows edited ingredients and instructions when the recipe keeps its id', () => {
    const { rerender, recipe, onClose, onElevate } = renderCard()
    expect(screen.getByText('2 eggs')).toBeInTheDocument()
    rerender(
      <RecipeCard
        recipe={{ ...recipe, ingredients: ['5 eggs', '1 cup milk'], instructions: ['Whisk everything.'] }}
        onClose={onClose}
        onElevate={onElevate}
        isElevating={false}
      />
    )
    expect(screen.getByText('5 eggs')).toBeInTheDocument()
    expect(screen.queryByText('2 eggs')).not.toBeInTheDocument()
  })
})

describe('RecipeCard — scale to guest count', () => {
  test('rewrites ingredient quantities before the recipe is planned', () => {
    renderCard()
    const servings = screen.getByRole('spinbutton', { name: 'Guest count' })
    fireEvent.change(servings, { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: 'Scale' }))
    expect(screen.getByText('400g spaghetti')).toBeInTheDocument()
    expect(screen.getByText('4 eggs')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/Scaled from 4 to 8/)
    expect(screen.getByRole('status')).toHaveTextContent(/temperatures are unchanged/)
  })

  test('does not invent a factor when the recipe has no yield', () => {
    renderCard({ recipe_yield: '' })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Guest count' }), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Scale' }))
    expect(screen.getByRole('status')).toHaveTextContent(/already says how many it serves/)
    expect(screen.getByText('2 eggs')).toBeInTheDocument()
  })
})
describe('RecipeCard — print', () => {
  test('prints the open recipe from the options menu', () => {
    const print = jest.spyOn(window, 'print').mockImplementation(() => {})
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'More recipe options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Print' }))
    expect(print).toHaveBeenCalledTimes(1)
    print.mockRestore()
  })

  test('ships a print stylesheet that keeps the method and drops the chrome', () => {
    const css = require('fs').readFileSync(require('path').join(__dirname, '../index.css'), 'utf8')
    expect(css).toMatch(/@media print/)
    expect(css).toMatch(/\.recipe-card/)
    expect(css).toMatch(/\.recipe-header-actions/)
    expect(css).toMatch(/\.cook-btn/)
  })
});


describe('RecipeCard — Transform Tomorrow & NutritionPanel goal-adapt (#704)', () => {
  test('opens Next-Day Remix modal, cooks remix, and plans remix for tomorrow', () => {
    const onRecipePlanned = jest.fn();
    render(
      <MealPlanProvider>
        <RecipeCard
          recipe={{
            ...baseRecipe,
            name: 'Sunday Roast Chicken',
            ingredients: ['1 whole chicken', 'rosemary'],
            instructions: ['Roast at 400F.'],
          }}
          onClose={jest.fn()}
          onElevate={jest.fn()}
          isElevating={false}
          onRecipePlanned={onRecipePlanned}
        />
      </MealPlanProvider>
    );

    // Open remix modal, close with close button
    const viewButtons = screen.getAllByRole('button', { name: /View Remix Recipe/i });
    fireEvent.click(viewButtons[0]);
    expect(screen.getByText('🔄 Next-Day Remix')).toBeInTheDocument();
    expect(document.getElementById('remix-recipe-title')).toHaveTextContent('Chicken Tinga Tacos');
    fireEvent.click(screen.getByRole('button', { name: /Close remix recipe/i }));
    expect(screen.queryByText('🔄 Next-Day Remix')).not.toBeInTheDocument();

    // Re-open, close on backdrop mouseDown
    fireEvent.click(screen.getAllByRole('button', { name: /View Remix Recipe/i })[0]);
    const overlay = document.querySelector('.side-recipe-modal-overlay');
    fireEvent.mouseDown(overlay);
    expect(screen.queryByText('🔄 Next-Day Remix')).not.toBeInTheDocument();

    // Re-open, Plan for Tomorrow from inside the modal, then Escape closes it
    fireEvent.click(screen.getAllByRole('button', { name: /View Remix Recipe/i })[0]);
    const remixDialogForPlan = screen.getByRole('dialog', { name: /Chicken Tinga Tacos/i });
    const modalPlanBtn = remixDialogForPlan.querySelector('.leftover-cascade-btn--plan');
    fireEvent.click(modalPlanBtn);
    expect(onRecipePlanned).toHaveBeenCalledWith(expect.objectContaining({
      id: 'remix-chicken_tinga_tacos',
      name: 'Chicken Tinga Tacos',
    }));
    expect(screen.getAllByRole('button', { name: /Planned for Tomorrow ✓/i }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Added to planner')).toBeInTheDocument();

    // Escape closes remix modal
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('🔄 Next-Day Remix')).not.toBeInTheDocument();

    // Plan second remix directly from card
    const planButtons = screen.getAllByRole('button', { name: 'Plan for Tomorrow' });
    fireEvent.click(planButtons[0]);
    expect(onRecipePlanned).toHaveBeenCalledWith(expect.objectContaining({
      id: 'remix-chicken_fried_rice',
      name: 'Quick Chicken Fried Rice',
    }));
    expect(screen.getAllByRole('button', { name: /Planned for Tomorrow ✓/i })).toHaveLength(2);
    expect(screen.getByText('Added to planner')).toBeInTheDocument();

    // Re-open remix modal and launch Cook mode for the remix
    fireEvent.click(screen.getAllByRole('button', { name: /View Remix Recipe/i })[0]);
    const remixDialog = screen.getByRole('dialog', { name: /Chicken Tinga Tacos/i });
    const cookBtn = remixDialog.querySelector('.cook-btn');
    fireEvent.click(cookBtn);
    expect(screen.queryByText('🔄 Next-Day Remix')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /Cooking navigator/i })).toBeInTheDocument();
  });

  test('wires NutritionPanel goal-adapt button to onGoalAdapt when recipe-adapt flag is enabled', () => {
    const onGoalAdapt = jest.fn();
    renderCard({
      nutrition: { calories: '450', proteinContent: '20g' },
    }, { onGoalAdapt });

    fireEvent.click(screen.getByRole('button', { name: /Align closer to nutrition goals/i }));
    expect(onGoalAdapt).toHaveBeenCalledTimes(1);
  });
});
