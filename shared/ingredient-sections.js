/**
 * Pure helpers for identifying ingredient sub-section headers and grouping
 * recipe ingredient lists into structured sections (#642).
 */

const EXPLICIT_HEADER_TYPES = new Set(['header', 'section', 'subheading', 'group']);
const FOR_SECTION_PATTERN = /^(for\s+(?:the\s+[\p{L}\s'’&/-]{2,50}|serving|garnish))$/iu;

function cleanText(value, maximumLength = 200) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, maximumLength) : '';
}

function stripHeaderDecoration(value) {
  let label = cleanText(value, 160);
  if (!label) return '';
  const boldWrapped = label.match(/^(?:\*\*(.+?)\*\*|__(.+?)__)\s*:?$/);
  if (boldWrapped) {
    label = cleanText(boldWrapped[1] || boldWrapped[2], 160);
  }
  return label.replace(/:+\s*$/, '').trim();
}

/**
 * Identify whether an ingredient entry represents a recipe sub-section header
 * (e.g. "For the cake:", "For the frosting", "### Filling", or an object
 * explicitly marked as a header/section in the data model).
 */
export function parseIngredientHeader(ingredient) {
  if (typeof ingredient === 'string') {
    const trimmed = cleanText(ingredient, 200);
    if (!trimmed || /https?:\/\//i.test(trimmed)) return null;
    const candidate = trimmed.replace(/^(?:[•-]\s+|\*(?!\*)\s+)/, '').trim();
    if (!candidate) return null;

    const mdHeading = candidate.match(/^#{1,6}\s+(.+)$/);
    if (mdHeading) {
      const label = stripHeaderDecoration(mdHeading[1]);
      if (label && label.length <= 100 && /\p{L}/u.test(label)) {
        return { isHeader: true, label, raw: trimmed };
      }
      return null;
    }

    const boldLine = candidate.match(/^(?:\*\*([^*]+)\*\*|__([^_]+)__)\s*:?$/);
    if (boldLine) {
      const label = stripHeaderDecoration(boldLine[1] || boldLine[2]);
      if (label && label.length <= 100 && /\p{L}/u.test(label)) {
        return { isHeader: true, label, raw: trimmed };
      }
      return null;
    }

    if (candidate.endsWith(':') && candidate.length <= 80) {
      const label = stripHeaderDecoration(candidate);
      if (label && /\p{L}/u.test(label)) {
        return { isHeader: true, label, raw: trimmed };
      }
      return null;
    }

    const forMatch = candidate.match(FOR_SECTION_PATTERN);
    if (forMatch) {
      const label = cleanText(forMatch[1], 100);
      if (label) return { isHeader: true, label, raw: trimmed };
    }

    return null;
  }

  if (ingredient && typeof ingredient === 'object' && !Array.isArray(ingredient)) {
    if (ingredient.isHeader === false) return null;
    const explicitType = typeof ingredient.type === 'string'
      ? ingredient.type.trim().toLocaleLowerCase('en-US')
      : typeof ingredient.kind === 'string'
        ? ingredient.kind.trim().toLocaleLowerCase('en-US')
        : '';
    const isExplicitHeader = ingredient.isHeader === true
      || ingredient.header === true
      || ingredient.section === true
      || EXPLICIT_HEADER_TYPES.has(explicitType);

    if (isExplicitHeader) {
      const candidate = ingredient.label
        ?? ingredient.title
        ?? ingredient.text
        ?? ingredient.name
        ?? ingredient.raw
        ?? (typeof ingredient.header === 'string' ? ingredient.header : '');
      const label = stripHeaderDecoration(candidate);
      if (!label || !/\p{L}/u.test(label)) return null;
      return {
        isHeader: true,
        label,
        raw: cleanText(ingredient.raw || candidate || label, 200)
      };
    }

    const hasQuantity = (ingredient.quantity !== undefined && ingredient.quantity !== null && String(ingredient.quantity).trim() !== '')
      || (ingredient.amount !== undefined && ingredient.amount !== null && String(ingredient.amount).trim() !== '')
      || (ingredient.value !== undefined && ingredient.value !== null && String(ingredient.value).trim() !== '');
    if (!hasQuantity) {
      const text = cleanText(ingredient.raw || ingredient.text || ingredient.name || ingredient.ingredient || ingredient.item, 200);
      if (text) return parseIngredientHeader(text);
    }
  }

  return null;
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

/**
 * Group an ingredient list into sub-sections while preserving each item's
 * original array index for entity/grounding lookup.
 */
export function groupIngredientsBySection(ingredients) {
  if (!Array.isArray(ingredients) || ingredients.length === 0) return [];
  const sections = [];
  let currentSection = null;

  ingredients.forEach((ingredient, index) => {
    const header = parseIngredientHeader(ingredient);
    if (header) {
      currentSection = { title: header.label, headerIndex: index, items: [] };
      sections.push(currentSection);
      return;
    }

    const explicitGroup = ingredient && typeof ingredient === 'object' && !Array.isArray(ingredient)
      ? cleanText(
          typeof ingredient.section === 'string'
            ? ingredient.section
            : typeof ingredient.group === 'string'
              ? ingredient.group
              : '',
          120
        )
      : '';

    if (explicitGroup) {
      if (!currentSection || currentSection.title !== explicitGroup) {
        currentSection = { title: explicitGroup, headerIndex: null, items: [] };
        sections.push(currentSection);
      }
    } else if (!currentSection) {
      currentSection = { title: null, headerIndex: null, items: [] };
      sections.push(currentSection);
    }

    currentSection.items.push({
      ingredient,
      index,
      text: formatIngredientLine(ingredient)
    });
  });

  return sections.filter((section) => section.items.length > 0);
}
