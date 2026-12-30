// Pure JS HTML generator — mirrors RecipeCardDisplay.jsx without React.
// Avoids cross-package module resolution issues in the worker build.

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseDuration(val) {
  if (!val) return null;
  if (typeof val === 'number') return `${val} min`;
  const str = String(val).trim().toUpperCase();
  if (!str.startsWith('PT') && !str.startsWith('P')) return val;
  const hours = str.match(/(\d+)H/)?.[1];
  const minutes = str.match(/(\d+)M/)?.[1];
  const parts = [];
  if (hours) parts.push(`${hours} hr`);
  if (minutes) parts.push(`${minutes} min`);
  return parts.length ? parts.join(' ') : val;
}

const sourceBadgeMap = {
  clipped: { label: 'Clipped', color: '#5bb87a' },
  ai_generated: { label: 'AI Generated', color: '#c8a96e' },
  elevated: { label: 'Elevated', color: '#e8c87a' },
  mcp_agent: { label: 'From agent', color: '#7aa2c8' },
};

/** Recipe links are user-supplied, so schemes like javascript: must not reach an href. */
export function isHttpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(String(value)).protocol);
  } catch {
    return false;
  }
}

/** External source links only — not seasoned.app storage identifiers. */
export function shouldShowSourceLink(recipe) {
  if (!isHttpUrl(recipe?.source_url)) return false;
  if (recipe.source === 'ai_generated' || recipe.source === 'mcp_agent') return false;
  return new URL(String(recipe.source_url)).hostname.replace(/^www\./, '') !== 'seasoned.app';
}

function renderUncertaintyNotice(recipe) {
  const summary = recipe.uncertaintySummary;
  if (!summary || summary.checked !== true) return '';
  const dimensions = Object.entries(summary.dimensions || {})
    .filter(([, detail]) => detail && detail.level && detail.level !== 'high');
  if (dimensions.length === 0) return '';
  const safetyConcern = ['allergen_coverage', 'process_safety'].some((dimension) =>
    ['medium', 'low', 'abstain'].includes(summary.dimensions?.[dimension]?.level),
  );
  const level = summary.level || 'medium';
  const heading = safetyConcern && (level === 'abstain' || summary.abstained)
    ? 'Safety information needs review'
    : safetyConcern ? 'Safety review recommended' : 'Some recipe details need review';
  const reasons = (summary.reasons || []).map((reason) => escapeHtml(reason)).join(', ');
  return `<section class="recipe-uncertainty-banner${safetyConcern ? ' recipe-uncertainty-banner--safety' : ''}" data-uncertainty-level="${escapeHtml(level)}" aria-label="Recipe uncertainty">
    <strong>${escapeHtml(heading)}</strong>
    <p>Seasoned could not verify every recipe detail. This is not a safety clearance or medical nutrition assessment.</p>
    ${reasons ? `<p>Review: ${reasons}.</p>` : ''}
    <p>Verify labels, measurements, and preparation conditions before relying on this recipe.</p>
  </section>`;
}


function stripHeaderDecoration(value) {
  let label = String(value ?? '').trim().replace(/\s+/g, ' ');
  const boldWrapped = label.match(/^(?:\*\*(.+?)\*\*|__(.+?)__)\s*:?$/);
  if (boldWrapped) {
    label = String(boldWrapped[1] || boldWrapped[2]).trim();
  }
  return label.replace(/:+\s*$/, '').trim();
}

function hasLeadingMeasurement(itemName, quantity, unit) {
  const trimmedName = itemName.trim();
  const escapedQty = String(quantity).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (unit) {
    const unitBase = unit.replace(/s$/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^(?:${escapedQty}|\\d+(?:\\s+\\d+)?\\/\\d+)\\s+${unitBase}s?\\b`, 'i').test(trimmedName);
  }
  return new RegExp(`^${escapedQty}(?:\\s|$)`, 'i').test(trimmedName);
}

export function formatIngredientLine(ingredient) {
  if (typeof ingredient === 'string') return ingredient;
  if (ingredient && typeof ingredient === 'object' && !Array.isArray(ingredient)) {
    if (typeof ingredient.raw === 'string' && ingredient.raw.trim()) return ingredient.raw;
    if (typeof ingredient.text === 'string' && ingredient.text.trim()) return ingredient.text;
    const itemName = [ingredient.name, ingredient.ingredient, ingredient.item]
      .find((val) => typeof val === 'string' && val.trim());
    if (itemName) {
      const quantity = ingredient.quantity ?? ingredient.amount ?? ingredient.value;
      const unit = typeof (ingredient.unit || ingredient.measure) === 'string'
        ? (ingredient.unit || ingredient.measure).trim()
        : '';
      if (quantity !== undefined && quantity !== null && String(quantity).trim() !== '' && !hasLeadingMeasurement(itemName, quantity, unit)) {
        return `${quantity}${unit ? ` ${unit}` : ''} ${itemName}`.trim();
      }
      return itemName;
    }
    return JSON.stringify(ingredient);
  }
  return String(ingredient ?? '');
}

export function parseIngredientHeader(ingredient) {
  if (typeof ingredient === 'string') {
    const trimmed = ingredient.trim().replace(/\s+/g, ' ');
    if (!trimmed || /https?:\/\//i.test(trimmed)) return null;
    const candidate = trimmed.replace(/^(?:[•-]\s+|\*(?!\*)\s+)/, '').trim();
    if (!candidate) return null;

    const mdHeading = candidate.match(/^#{1,6}\s+(.+)$/);
    if (mdHeading) {
      const label = stripHeaderDecoration(mdHeading[1]);
      return label && /\p{L}/u.test(label) ? label : null;
    }

    const boldLine = candidate.match(/^(?:\*\*([^*]+)\*\*|__([^_]+)__)\s*:?$/);
    if (boldLine) {
      const label = stripHeaderDecoration(boldLine[1] || boldLine[2]);
      return label && /\p{L}/u.test(label) ? label : null;
    }

    if (candidate.endsWith(':') && candidate.length <= 80) {
      const label = stripHeaderDecoration(candidate);
      return label && /\p{L}/u.test(label) ? label : null;
    }

    const forMatch = candidate.match(/^(for\s+(?:the\s+[\p{L}\s'’&/-]{2,50}|serving|garnish))$/iu);
    return forMatch ? forMatch[1].trim() : null;
  }

  if (ingredient && typeof ingredient === 'object' && !Array.isArray(ingredient)) {
    if (ingredient.isHeader === false) return null;
    const explicitType = String(ingredient.type || ingredient.kind || '').trim().toLowerCase();
    const isExplicit = ingredient.isHeader === true
      || ingredient.header === true
      || ingredient.section === true
      || ['header', 'section', 'subheading', 'group'].includes(explicitType);
    if (isExplicit) {
      const label = stripHeaderDecoration(ingredient.label ?? ingredient.title ?? ingredient.text ?? ingredient.name ?? '');
      return label || null;
    }
    const hasQuantity = (ingredient.quantity !== undefined && ingredient.quantity !== null && String(ingredient.quantity).trim() !== '')
      || (ingredient.amount !== undefined && ingredient.amount !== null && String(ingredient.amount).trim() !== '')
      || (ingredient.value !== undefined && ingredient.value !== null && String(ingredient.value).trim() !== '');
    if (!hasQuantity) {
      const text = [ingredient.raw, ingredient.text, ingredient.name, ingredient.ingredient, ingredient.item]
        .find((val) => typeof val === 'string' && val.trim());
      if (text) return parseIngredientHeader(text);
    }
  }
  return null;
}

function groupIngredientSections(ingredients) {
  const sections = [];
  let current = null;
  for (const ing of ingredients || []) {
    const headerLabel = parseIngredientHeader(ing);
    if (headerLabel) {
      current = { title: headerLabel, items: [] };
      sections.push(current);
      continue;
    }
    const groupTitle = ing && typeof ing === 'object' && !Array.isArray(ing)
      ? (typeof ing.section === 'string' ? ing.section.trim() : typeof ing.group === 'string' ? ing.group.trim() : '')
      : '';
    if (groupTitle) {
      if (!current || current.title !== groupTitle) {
        current = { title: groupTitle, items: [] };
        sections.push(current);
      }
    } else if (!current) {
      current = { title: null, items: [] };
      sections.push(current);
    }
    current.items.push(formatIngredientLine(ing));
  }
  return sections.filter((section) => section.items.length > 0);
}

export function renderRecipeCard(recipe) {
  const instructions = (recipe.instructions || []).map((inst) => {
    if (typeof inst === 'string') return inst;
    return inst.text || inst.name || JSON.stringify(inst);
  });

  const sourceBadge = sourceBadgeMap[recipe.source];

  const ingredientSectionsHtml = groupIngredientSections(recipe.ingredients)
    .map((section) => {
      const listHtml = `<ul>${section.items.map((text) => `<li>${escapeHtml(text)}</li>`).join('')}</ul>`;
      if (!section.title) return listHtml;
      return `<div class="recipe-ingredient-group"><h4 class="recipe-ingredient-subheading">${escapeHtml(section.title)}</h4>${listHtml}</div>`;
    })
    .join('');

  const instructionItems = instructions
    .map((step) => `<li>${escapeHtml(step)}</li>`)
    .join('');

  return `<div class="recipe-card">
  <div class="recipe-card-header">
    <div class="recipe-title-row">
      <h2 class="recipe-title">${escapeHtml(recipe.name)}</h2>
      ${sourceBadge ? `<span class="recipe-source-badge" style="background-color:${escapeHtml(sourceBadge.color)}">${escapeHtml(sourceBadge.label)}</span>` : ''}
    </div>
  </div>

  ${recipe.image ? `<img class="recipe-image" src="${escapeHtml(recipe.image)}" alt="${escapeHtml(recipe.name)}" />` : ''}

  ${recipe.description ? `<p class="recipe-description">${escapeHtml(recipe.description)}</p>` : ''}

  ${renderUncertaintyNotice(recipe)}

  <div class="recipe-meta">
    ${recipe.prep_time ? `<span class="recipe-meta-pill"><strong>Prep</strong> ${escapeHtml(parseDuration(recipe.prep_time))}</span>` : ''}
    ${recipe.cook_time ? `<span class="recipe-meta-pill"><strong>Cook</strong> ${escapeHtml(parseDuration(recipe.cook_time))}</span>` : ''}
    ${recipe.recipe_yield ? `<span class="recipe-meta-pill"><strong>Serves</strong> ${escapeHtml(String(recipe.recipe_yield))}</span>` : ''}
    ${shouldShowSourceLink(recipe) ? `<a class="source-link" href="${escapeHtml(recipe.source_url)}" target="_blank" rel="noopener noreferrer">Source ↗</a>` : ''}
    <button type="button" id="share-btn" class="share-btn" title="Share recipe" aria-label="Share recipe">
      Share
    </button>
    ${instructions.length > 0 ? `<button type="button" id="cook-btn" class="cook-btn" title="Step-by-step cooking mode">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M5 3l14 9-14 9V3z"/>
      </svg>
      Cook
    </button>` : ''}
  </div>

  <div class="recipe-body">
    ${ingredientSectionsHtml.length > 0 ? `<div class="recipe-section"><h3>Ingredients</h3>${ingredientSectionsHtml}</div>` : ''}
    ${instructionItems.length > 0 ? `<div class="recipe-section"><h3>Instructions</h3><ol>${instructionItems}</ol></div>` : ''}
  </div>
</div>`;
}
