/** How two ingredient names relate: the same ingredient, or one a more specific form of the other. */
export type IngredientMatchKind = 'same' | 'close';

export const UNIT_ALIASES: Record<string, string>;
export const NUMBER_PATTERN: string;
export const LEADING_AMOUNT_RE: RegExp;
export const INGREDIENT_ALIASES: Map<string, string>;
export const STOP_WORDS: Set<string>;

export function singularizeToken(token: string): string;
export function aliasPhrase(value: string): string;

/** Split "A or B" / "A / B" / "A and/or B" into alternatives (one element for a plain name). */
export function splitIngredientAlternatives(value: unknown): string[];

/** Canonical token sets, one per "or" alternative, with brands, qualifiers, amounts and prep notes removed. */
export function canonicalIngredientAlternatives(value: unknown): string[][];

/** Canonical key of the first alternative, e.g. "mayonnaise" for "Duke's Mayonnaise". */
export function canonicalIngredientKey(value: unknown): string;

/** 'same' / 'close' when some pair of "or" alternatives matches, otherwise null. */
export function ingredientMatchKind(left: unknown, right: unknown): IngredientMatchKind | null;

export function ingredientNamesMatch(left: unknown, right: unknown): boolean;

export function findPossibleDuplicates<T>(
  name: unknown,
  existingItems: readonly T[] | null | undefined,
  options?: { getName?: (item: T) => unknown; excludeId?: unknown },
): Array<{ item: T; match: IngredientMatchKind }>;
