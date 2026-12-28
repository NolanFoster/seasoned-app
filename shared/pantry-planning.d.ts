/** Typings for the parts of pantry-planning.js consumed by TypeScript workers. */
export interface PantryPlanningPantryItem {
  id?: number | string;
  name: string;
  quantity?: number | string | null;
  unit?: string | null;
  expires_on?: string | null;
  expiresOn?: string | null;
}

export interface GroceryLineInput {
  name: string;
  quantity?: string | number | null;
  unit?: string | null;
  [key: string]: unknown;
}

export interface ClassifiedGroceryLine extends GroceryLineInput {
  inventoryStatus: 'buy' | 'owned' | 'optional_staple';
  pantryItemIds: number[];
  missingQuantity?: string;
}

/** Mark grocery lines buy/owned/optional_staple, checking requested quantity and unit against stock. */
export function classifyGroceryItems(
  items: GroceryLineInput[],
  pantryItems: PantryPlanningPantryItem[],
  options?: { now?: Date },
): ClassifiedGroceryLine[];
