import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  isLegacyFormat,
  migrateFromLegacy,
  isValidMealType,
  createEmptyDay,
  MEAL_TYPES,
} from './utils/mealPlanMigration.js';
import {
  StaleWriteError,
  chooseWinner,
  fetchGroceryList,
  fetchMealPlan,
  isGroceryListEmpty,
  isMealPlanEmpty,
  normalizeStaleDocument,
  saveGroceryList,
  saveMealPlan,
  storageKey,
} from './utils/mealPlanSync.js';

const FOCUS_PULL_MIN_INTERVAL_MS = 2000;
const VISIBLE_POLL_INTERVAL_MS = 60_000;

const USER_MANAGEMENT_URL = import.meta.env.VITE_USER_MANAGEMENT_URL;

// Edits arrive in bursts (a drag reorders two slots, a generated list writes
// forty items), so pushes are coalesced instead of sent per keystroke.
const PUSH_DEBOUNCE_MS = 800;

/**
 * Generates a unique ID for grocery list items.
 * Uses timestamp + random suffix to avoid collisions at user scale.
 * @returns {string}
 */
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

/**
 * Loads grocery list items from localStorage for one account scope.
 * Returns empty array if key doesn't exist or data is malformed.
 * @param {string|null} userId - signed-in user id, or null for the guest scope
 * @returns {{ items: Array, updatedAt: number }}
 */
function loadGroceryListFromStorage(userId) {
  try {
    const raw = localStorage.getItem(storageKey('grocery', userId));
    if (!raw) return { items: [], updatedAt: 0 };
    const data = JSON.parse(raw);
    if (!Array.isArray(data.items)) {
      console.warn('mealPlan_groceryList: unexpected shape, resetting to []');
      return { items: [], updatedAt: 0 };
    }
    return { items: data.items, updatedAt: Number(data.updatedAt || 0) };
  } catch (e) {
    console.warn('Failed to load grocery list from localStorage:', e);
    return { items: [], updatedAt: 0 };
  }
}

/**
 * Loads grocery list metadata from localStorage for one account scope.
 * @param {string|null} userId
 * @returns {{ lastGeneratedAt: number|null }}
 */
function loadGroceryMetadataFromStorage(userId) {
  try {
    const raw = localStorage.getItem(storageKey('groceryMeta', userId));
    if (!raw) return { lastGeneratedAt: null };
    return JSON.parse(raw);
  } catch (e) {
    console.warn('Failed to load grocery list metadata from localStorage:', e);
    return { lastGeneratedAt: null };
  }
}

const MealPlanContext = createContext();

export function useMealPlan() {
  return useContext(MealPlanContext);
}

/**
 * Loads and deserializes persisted state from localStorage for one account
 * scope. Handles three storage shapes for backward compatibility:
 *   1. New envelope:  { mealPlan: {...}, upNext: [...], updatedAt: 0 }
 *   2. Old direct:    { 'YYYY-MM-DD': { breakfast: [], ... } }  (no upNext)
 *   3. Legacy flat:   { 'YYYY-MM-DD': [recipe, ...] }           (pre-mealType era)
 *
 * @param {string|null} userId - signed-in user id, or null for the guest scope
 * @returns {{ mealPlan: Object, upNext: Array, updatedAt: number }}
 */
function loadFromStorage(userId) {
  const key = storageKey('plan', userId);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { mealPlan: {}, upNext: [], updatedAt: 0 };
    const parsed = JSON.parse(raw);

    // Shape 1 — new envelope format: { mealPlan, upNext }
    // Detected by the presence of a 'mealPlan' key that is a plain object.
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'mealPlan' in parsed
    ) {
      const planPart = parsed.mealPlan ?? {};
      const upNextPart = Array.isArray(parsed.upNext) ? parsed.upNext : [];
      const updatedAt = Number(parsed.updatedAt || 0);
      if (isLegacyFormat(planPart)) {
        console.info('🔄 Meal plan (inside envelope) migrated from legacy format');
        return { mealPlan: migrateFromLegacy(planPart), upNext: upNextPart, updatedAt };
      }
      return { mealPlan: planPart, upNext: upNextPart, updatedAt };
    }

    // Shape 3 — legacy flat format: date keys map to plain arrays
    if (isLegacyFormat(parsed)) {
      console.info('🔄 Meal plan migrated from legacy format');
      const migrated = migrateFromLegacy(parsed);
      localStorage.setItem(key, JSON.stringify({ mealPlan: migrated, upNext: [], updatedAt: 0 }));
      return { mealPlan: migrated, upNext: [], updatedAt: 0 };
    }

    // Shape 2 — old direct format: mealPlan stored at top level, no upNext
    return { mealPlan: parsed ?? {}, upNext: [], updatedAt: 0 };
  } catch {
    return { mealPlan: {}, upNext: [], updatedAt: 0 };
  }
}

function writePlanToStorage(userId, mealPlan, upNext, updatedAt) {
  try {
    localStorage.setItem(storageKey('plan', userId), JSON.stringify({ mealPlan, upNext, updatedAt }));
  } catch (e) {
    console.error('Failed to save meal plan to localStorage:', e);
  }
}

function writeGroceryToStorage(userId, items, lastGeneratedAt, updatedAt) {
  try {
    localStorage.setItem(storageKey('grocery', userId), JSON.stringify({ items, updatedAt }));
    localStorage.setItem(
      storageKey('groceryMeta', userId),
      JSON.stringify({ lastGeneratedAt, version: '1.0' })
    );
  } catch (e) {
    console.error('Failed to save grocery list to localStorage:', e);
  }
}

function sameIdentity(a, b) {
  return (a?.userId ?? null) === (b?.userId ?? null) && (a?.token ?? null) === (b?.token ?? null);
}

export function MealPlanProvider({ children, apiUrl = USER_MANAGEMENT_URL }) {
  // Who the local cache and every push belongs to. Null means signed out, which
  // keeps the historic guest keys and never talks to the worker.
  const [identity, setIdentityState] = useState(null);
  // Kept current every render: the sliding-expiration token refresh changes the
  // token without changing who is signed in, and that must not re-run a sync.
  const identityRef = useRef(null);
  identityRef.current = identity;
  const scopeRef = useRef(null);

  // One read of the signed-out cache at mount; every later read is scoped to
  // whichever account the provider has been pointed at.
  const initialRef = useRef(null);
  if (initialRef.current === null) {
    initialRef.current = {
      plan: loadFromStorage(null),
      grocery: loadGroceryListFromStorage(null),
      groceryMeta: loadGroceryMetadataFromStorage(null),
    };
  }
  const initial = initialRef.current;

  const [mealPlan, setMealPlan] = useState(() => initial.plan.mealPlan);
  const [upNext, setUpNext] = useState(() => initial.plan.upNext);
  const [activeRecipe, setActiveRecipe] = useState(null);
  // The account whose plan is loaded. Changing accounts clears the open recipe,
  // so anything restoring one must wait for this to match.
  const [loadedUserId, setLoadedUserId] = useState(null);

  // ── Grocery list state ───────────────────────────────────────────────────
  const [groceryList, setGroceryListState] = useState(() => initial.grocery.items);
  const [isGeneratingList, setIsGeneratingList] = useState(false);
  const [listGenerationError, setListGenerationError] = useState(null);
  const [lastListGeneratedAt, setLastListGeneratedAt] = useState(() => initial.groceryMeta.lastGeneratedAt);

  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
  const [planSyncStatus, setPlanSyncStatus] = useState('idle');
  const [grocerySyncStatus, setGrocerySyncStatus] = useState('idle');
  const [planSyncError, setPlanSyncError] = useState(null);
  const [grocerySyncError, setGrocerySyncError] = useState(null);
  const [syncConflict, setSyncConflict] = useState(null);
  const dismissSyncConflict = useCallback(() => setSyncConflict(null), []);
  const [planPendingSync, setPlanPendingSync] = useState(false);
  const [groceryPendingSync, setGroceryPendingSync] = useState(false);

  // Derive aggregate sync status
  const syncStatus = [planSyncStatus, grocerySyncStatus].includes('error') ? 'error' : [planSyncStatus, grocerySyncStatus].includes('syncing') ? 'syncing' : (planSyncStatus === 'synced' || grocerySyncStatus === 'synced' ? 'synced' : 'idle');
  const syncError = planSyncError || grocerySyncError;
  const hasPendingSync = Boolean(planPendingSync || groceryPendingSync);

  // Latest values, read by debounced pushes that fire after the render that
  // produced them.
  const planStateRef = useRef({ mealPlan, upNext });
  const groceryStateRef = useRef({ items: groceryList, lastGeneratedAt: lastListGeneratedAt });
  planStateRef.current = { mealPlan, upNext };
  groceryStateRef.current = { items: groceryList, lastGeneratedAt: lastListGeneratedAt };

  // Timestamp and server revision of the last synced copy, per document.
  // Revisions catch concurrent agent PATCH edits even within the same second.
  const planUpdatedAtRef = useRef(initial.plan.updatedAt);
  const groceryUpdatedAtRef = useRef(initial.grocery.updatedAt);
  const planRevisionRef = useRef(null);
  const groceryRevisionRef = useRef(null);
  const pullingRef = useRef(false);
  const lastPullAtRef = useRef(0);

  // WeakSets of adopted (non-user-edited) snapshot references so adopting
  // local cache or server state never schedules a spurious PUT across commits.
  const adoptedMealPlansRef = useRef(new WeakSet([initial.plan.mealPlan]));
  const adoptedUpNextsRef = useRef(new WeakSet([initial.plan.upNext]));
  const adoptedGroceryListsRef = useRef(new WeakSet([initial.grocery.items]));
  const planTimerRef = useRef(null);
  const groceryTimerRef = useRef(null);
  const planPendingSyncRef = useRef(false);
  const groceryPendingSyncRef = useRef(false);
  const hydrationFailedRef = useRef(false);
  const prevIdentityUserIdRef = useRef(null);

  const identityUserId = identity?.userId ?? null;
  const syncAvailable = Boolean(apiUrl && identity?.token && identityUserId);

  /**
   * Points the provider at an account, or at null when signed out. Safe to call
   * on every render: an unchanged identity is ignored, so it never re-syncs.
   */
  const setSyncIdentity = useCallback((next) => {
    const normalized = next?.token && next?.userId
      ? { token: String(next.token), userId: String(next.userId) }
      : null;
    setIdentityState((prev) => (sameIdentity(prev, normalized) ? prev : normalized));
  }, []);

  const applyPlanDocument = useCallback((document) => {
    const nextMealPlan = document.mealPlan || {};
    const nextUpNext = document.upNext || [];
    adoptedMealPlansRef.current.add(nextMealPlan);
    adoptedUpNextsRef.current.add(nextUpNext);
    planUpdatedAtRef.current = Number(document.clientUpdatedAt || 0);
    if (typeof document.revision === 'number') planRevisionRef.current = document.revision;
    setMealPlan(nextMealPlan);
    setUpNext(nextUpNext);
  }, []);

  const applyGroceryDocument = useCallback((document) => {
    const nextItems = document.items || [];
    const nextGeneratedAt = document.lastGeneratedAt ?? null;
    adoptedGroceryListsRef.current.add(nextItems);
    groceryUpdatedAtRef.current = Number(document.clientUpdatedAt || 0);
    if (typeof document.revision === 'number') groceryRevisionRef.current = document.revision;
    setGroceryListState(nextItems);
    setLastListGeneratedAt(nextGeneratedAt);
  }, []);

  const pushPlan = useCallback(async () => {
    const active = identityRef.current;
    if (!apiUrl || !active) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      planPendingSyncRef.current = true;
      setPlanPendingSync(true);
      setPlanSyncStatus('error');
      setPlanSyncError('Offline — changes saved locally');
      return;
    }
    const requestVersion = planUpdatedAtRef.current;
    const { mealPlan: plan, upNext: staged } = planStateRef.current;
    setPlanSyncStatus('syncing');
    try {
      const saved = await saveMealPlan(apiUrl, active.token, {
        mealPlan: plan,
        upNext: staged,
        clientUpdatedAt: requestVersion,
        ...(typeof planRevisionRef.current === 'number' ? { expectedRevision: planRevisionRef.current } : {}),
      });
      if (identityRef.current !== active) return;
      if (typeof saved?.revision === 'number') planRevisionRef.current = saved.revision;
      if (planUpdatedAtRef.current !== requestVersion) return;
      planPendingSyncRef.current = false;
      setPlanPendingSync(false);
      setPlanSyncStatus('synced');
      setPlanSyncError(null);
    } catch (error) {
      // A 409 means another device or agent saved a newer revision; that copy
      // wins and becomes what this tab shows rather than being overwritten.
      if (error instanceof StaleWriteError && error.data) {
        const normalized = normalizeStaleDocument('plan', error.data);
        applyPlanDocument(normalized);
        writePlanToStorage(scopeRef.current, normalized.mealPlan, normalized.upNext, normalized.clientUpdatedAt);
        planPendingSyncRef.current = false;
        setPlanPendingSync(false);
        setPlanSyncStatus('synced');
        setPlanSyncError(null);
        setSyncConflict({
          domain: 'plan',
          message: 'Meal plan updated with newer changes from another session or AI agent.',
          timestamp: Date.now(),
        });
        return;
      }
      if (identityRef.current !== active || planUpdatedAtRef.current !== requestVersion) return;
      planPendingSyncRef.current = true;
      setPlanPendingSync(true);
      setPlanSyncStatus('error');
      setPlanSyncError(error instanceof Error ? error.message : 'Meal plan sync failed');
    }
  }, [apiUrl, applyPlanDocument]);

  const pushGroceryList = useCallback(async () => {
    const active = identityRef.current;
    if (!apiUrl || !active) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      groceryPendingSyncRef.current = true;
      setGroceryPendingSync(true);
      setGrocerySyncStatus('error');
      setGrocerySyncError('Offline — changes saved locally');
      return;
    }
    const requestVersion = groceryUpdatedAtRef.current;
    const { items, lastGeneratedAt } = groceryStateRef.current;
    setGrocerySyncStatus('syncing');
    try {
      const saved = await saveGroceryList(apiUrl, active.token, {
        items,
        lastGeneratedAt,
        clientUpdatedAt: requestVersion,
        ...(typeof groceryRevisionRef.current === 'number' ? { expectedRevision: groceryRevisionRef.current } : {}),
      });
      if (identityRef.current !== active) return;
      if (typeof saved?.revision === 'number') groceryRevisionRef.current = saved.revision;
      if (groceryUpdatedAtRef.current !== requestVersion) return;
      groceryPendingSyncRef.current = false;
      setGroceryPendingSync(false);
      setGrocerySyncStatus('synced');
      setGrocerySyncError(null);
    } catch (error) {
      if (error instanceof StaleWriteError && error.data) {
        const normalized = normalizeStaleDocument('grocery', error.data);
        applyGroceryDocument(normalized);
        writeGroceryToStorage(scopeRef.current, normalized.items, normalized.lastGeneratedAt, normalized.clientUpdatedAt);
        groceryPendingSyncRef.current = false;
        setGroceryPendingSync(false);
        setGrocerySyncStatus('synced');
        setGrocerySyncError(null);
        setSyncConflict({
          domain: 'grocery',
          message: 'Grocery list updated with newer changes from another session or AI agent.',
          timestamp: Date.now(),
        });
        return;
      }
      if (identityRef.current !== active || groceryUpdatedAtRef.current !== requestVersion) return;
      groceryPendingSyncRef.current = true;
      setGroceryPendingSync(true);
      setGrocerySyncStatus('error');
      setGrocerySyncError(error instanceof Error ? error.message : 'Grocery list sync failed');
    }
  }, [apiUrl, applyGroceryDocument]);

  const schedulePlanPush = useCallback(() => {
    if (!apiUrl || !identityRef.current) return;
    planPendingSyncRef.current = true;
    setPlanPendingSync(true);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (planTimerRef.current) {
        clearTimeout(planTimerRef.current);
        planTimerRef.current = null;
      }
      setPlanSyncStatus('error');
      setPlanSyncError('Offline — changes saved locally');
      return;
    }
    if (planTimerRef.current) clearTimeout(planTimerRef.current);
    planTimerRef.current = setTimeout(() => {
      planTimerRef.current = null;
      void pushPlan();
    }, PUSH_DEBOUNCE_MS);
  }, [apiUrl, pushPlan]);

  const scheduleGroceryPush = useCallback(() => {
    if (!apiUrl || !identityRef.current) return;
    groceryPendingSyncRef.current = true;
    setGroceryPendingSync(true);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (groceryTimerRef.current) {
        clearTimeout(groceryTimerRef.current);
        groceryTimerRef.current = null;
      }
      setGrocerySyncStatus('error');
      setGrocerySyncError('Offline — changes saved locally');
      return;
    }
    if (groceryTimerRef.current) clearTimeout(groceryTimerRef.current);
    groceryTimerRef.current = setTimeout(() => {
      groceryTimerRef.current = null;
      void pushGroceryList();
    }, PUSH_DEBOUNCE_MS);
  }, [apiUrl, pushGroceryList]);

  // Hydration: runs on sign-in, on sign-out, and on a switch between accounts.
  // Declared before the persistence effects so the storage scope is already
  // pointing at the new account when they run.
  useEffect(() => {
    const userId = identityUserId;
    scopeRef.current = userId;

    if (prevIdentityUserIdRef.current !== userId) {
      setActiveRecipe(null);
      setIsGeneratingList(false);
      setListGenerationError(null);
      prevIdentityUserIdRef.current = userId;
    }
    setLoadedUserId(userId);

    // A push queued for the previous account must not fire against this one.
    if (planTimerRef.current) {
      clearTimeout(planTimerRef.current);
      planTimerRef.current = null;
    }
    if (groceryTimerRef.current) {
      clearTimeout(groceryTimerRef.current);
      groceryTimerRef.current = null;
    }

    // Load this account's cached copy first so the planner paints immediately
    // rather than flashing an empty week while the request is in flight.
    const cachedPlan = loadFromStorage(userId);
    const cachedGrocery = loadGroceryListFromStorage(userId);
    const cachedMeta = loadGroceryMetadataFromStorage(userId);
    // A first sign-in has no per-user cache yet, so the plan the person just
    // built as a guest is carried into their account instead of vanishing.
    const guestPlan = userId ? loadFromStorage(null) : null;
    const guestGrocery = userId ? loadGroceryListFromStorage(null) : null;
    const localPlan = guestPlan && isMealPlanEmpty(cachedPlan.mealPlan, cachedPlan.upNext) && !isMealPlanEmpty(guestPlan.mealPlan, guestPlan.upNext)
      ? guestPlan
      : cachedPlan;
    const localGrocery = guestGrocery && isGroceryListEmpty(cachedGrocery.items) && !isGroceryListEmpty(guestGrocery.items)
      ? { ...guestGrocery, lastGeneratedAt: loadGroceryMetadataFromStorage(null).lastGeneratedAt }
      : { ...cachedGrocery, lastGeneratedAt: cachedMeta.lastGeneratedAt };

    planRevisionRef.current = null;
    groceryRevisionRef.current = null;
    applyPlanDocument({ mealPlan: localPlan.mealPlan, upNext: localPlan.upNext, clientUpdatedAt: localPlan.updatedAt });
    applyGroceryDocument({
      items: localGrocery.items,
      lastGeneratedAt: localGrocery.lastGeneratedAt ?? null,
      clientUpdatedAt: localGrocery.updatedAt,
    });

    planPendingSyncRef.current = false;
    groceryPendingSyncRef.current = false;
    setPlanPendingSync(false);
    setGroceryPendingSync(false);
    hydrationFailedRef.current = false;

    if (!apiUrl || !userId) {
      setPlanSyncStatus('idle');
      setGrocerySyncStatus('idle');
      setPlanSyncError(null);
      setGrocerySyncError(null);
      return undefined;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      hydrationFailedRef.current = true;
      setPlanSyncStatus('error');
      setGrocerySyncStatus('error');
      setPlanSyncError('Offline — changes saved locally');
      setGrocerySyncError('Offline — changes saved locally');
      return undefined;
    }

    let cancelled = false;
    setPlanSyncStatus('syncing');
    setGrocerySyncStatus('syncing');
    setPlanSyncError(null);
    setGrocerySyncError(null);

    (async () => {
      try {
        const token = identityRef.current?.token;
        const [remotePlan, remoteGrocery] = await Promise.all([
          fetchMealPlan(apiUrl, token),
          fetchGroceryList(apiUrl, token),
        ]);
        if (cancelled || identityRef.current?.userId !== userId) return;
        hydrationFailedRef.current = false;

        const latestLocalPlan = loadFromStorage(userId);
        const effectivePlanUpdatedAt = Math.max(localPlan.updatedAt || 0, latestLocalPlan.updatedAt || 0, planUpdatedAtRef.current || 0);
        const currentPlanState = planStateRef.current;
        const planWinner = chooseWinner({
          localUpdatedAt: effectivePlanUpdatedAt,
          remoteUpdatedAt: remotePlan.clientUpdatedAt,
          localEmpty: isMealPlanEmpty(currentPlanState.mealPlan, currentPlanState.upNext),
          remoteEmpty: isMealPlanEmpty(remotePlan.mealPlan, remotePlan.upNext),
        });
        if (planWinner === 'remote') {
          applyPlanDocument(remotePlan);
          writePlanToStorage(userId, remotePlan.mealPlan, remotePlan.upNext, remotePlan.clientUpdatedAt);
        } else {
          // The browser holds the newer plan (or the only one), so the account
          // gets it: this is what makes a guest plan survive a first sign-in.
          // Never below what an edit made during the fetch already stamped.
          planUpdatedAtRef.current = Math.max(planUpdatedAtRef.current, effectivePlanUpdatedAt || Date.now());
          await pushPlan();
        }

        const latestLocalGrocery = loadGroceryListFromStorage(userId);
        const effectiveGroceryUpdatedAt = Math.max(localGrocery.updatedAt || 0, latestLocalGrocery.updatedAt || 0, groceryUpdatedAtRef.current || 0);
        const currentGroceryState = groceryStateRef.current;
        const groceryWinner = chooseWinner({
          localUpdatedAt: effectiveGroceryUpdatedAt,
          remoteUpdatedAt: remoteGrocery.clientUpdatedAt,
          localEmpty: isGroceryListEmpty(currentGroceryState.items),
          remoteEmpty: isGroceryListEmpty(remoteGrocery.items),
        });
        if (groceryWinner === 'remote') {
          applyGroceryDocument(remoteGrocery);
          writeGroceryToStorage(userId, remoteGrocery.items, remoteGrocery.lastGeneratedAt, remoteGrocery.clientUpdatedAt);
        } else {
          groceryUpdatedAtRef.current = Math.max(groceryUpdatedAtRef.current, effectiveGroceryUpdatedAt || Date.now());
          await pushGroceryList();
        }

        if (!cancelled) {
          setPlanSyncStatus((prev) => (prev === 'error' ? prev : 'synced'));
          setGrocerySyncStatus((prev) => (prev === 'error' ? prev : 'synced'));
        }
      } catch (error) {
        if (cancelled) return;
        hydrationFailedRef.current = true;
        // Sync is additive: a worker that is down or unreachable leaves the
        // planner working exactly as it did before, on the local copy.
        setPlanSyncStatus('error');
        setGrocerySyncStatus('error');
        setPlanSyncError(error instanceof Error ? error.message : 'Meal plan sync is unavailable');
        setGrocerySyncError(error instanceof Error ? error.message : 'Grocery list sync is unavailable');
      }
    })();

    return () => { cancelled = true; };
  }, [apiUrl, identityUserId, applyPlanDocument, applyGroceryDocument, pushPlan, pushGroceryList]);

  // Persist the plan on every change, and queue a push when signed in.
  useEffect(() => {
    const adopting = adoptedMealPlansRef.current.has(mealPlan) && adoptedUpNextsRef.current.has(upNext);
    if (!adopting) planUpdatedAtRef.current = Date.now();
    writePlanToStorage(scopeRef.current, mealPlan, upNext, planUpdatedAtRef.current);
    if (!adopting) schedulePlanPush();
  }, [mealPlan, upNext, schedulePlanPush]);

  // Persist grocery items and their metadata together so the pair never drifts.
  useEffect(() => {
    const adopting = adoptedGroceryListsRef.current.has(groceryList);
    if (!adopting) groceryUpdatedAtRef.current = Date.now();
    writeGroceryToStorage(scopeRef.current, groceryList, lastListGeneratedAt, groceryUpdatedAtRef.current);
    if (!adopting) scheduleGroceryPush();
  }, [groceryList, lastListGeneratedAt, scheduleGroceryPush]);

  // A queued push must not outlive the provider. Anything still pending is kept
  // by the local cache with a newer timestamp than the server's, so the next
  // sign-in pushes it rather than losing it.
  useEffect(() => () => {
    if (planTimerRef.current) {
      clearTimeout(planTimerRef.current);
      planTimerRef.current = null;
    }
    if (groceryTimerRef.current) {
      clearTimeout(groceryTimerRef.current);
      groceryTimerRef.current = null;
    }
  }, []);

  const retrySync = useCallback(async () => {
    const active = identityRef.current;
    if (!apiUrl || !active) return;

    if (planTimerRef.current) {
      clearTimeout(planTimerRef.current);
      planTimerRef.current = null;
    }
    if (groceryTimerRef.current) {
      clearTimeout(groceryTimerRef.current);
      groceryTimerRef.current = null;
    }

    if (hydrationFailedRef.current) {
      setPlanSyncStatus('syncing');
      setGrocerySyncStatus('syncing');
      setPlanSyncError(null);
      setGrocerySyncError(null);
      try {
        const [remotePlan, remoteGrocery] = await Promise.all([
          fetchMealPlan(apiUrl, active.token),
          fetchGroceryList(apiUrl, active.token),
        ]);
        if (identityRef.current !== active) return;
        hydrationFailedRef.current = false;

        const currentPlan = planStateRef.current;
        const planWinner = chooseWinner({
          localUpdatedAt: planUpdatedAtRef.current,
          remoteUpdatedAt: remotePlan.clientUpdatedAt,
          localEmpty: isMealPlanEmpty(currentPlan.mealPlan, currentPlan.upNext),
          remoteEmpty: isMealPlanEmpty(remotePlan.mealPlan, remotePlan.upNext),
        });
        if (planWinner === 'remote') {
          applyPlanDocument(remotePlan);
          writePlanToStorage(active.userId, remotePlan.mealPlan, remotePlan.upNext, remotePlan.clientUpdatedAt);
          planPendingSyncRef.current = false;
          setPlanPendingSync(false);
          setPlanSyncStatus('synced');
        } else {
          planUpdatedAtRef.current = Math.max(planUpdatedAtRef.current, Date.now());
          await pushPlan();
        }

        const currentGrocery = groceryStateRef.current;
        const groceryWinner = chooseWinner({
          localUpdatedAt: groceryUpdatedAtRef.current,
          remoteUpdatedAt: remoteGrocery.clientUpdatedAt,
          localEmpty: isGroceryListEmpty(currentGrocery.items),
          remoteEmpty: isGroceryListEmpty(remoteGrocery.items),
        });
        if (groceryWinner === 'remote') {
          applyGroceryDocument(remoteGrocery);
          writeGroceryToStorage(active.userId, remoteGrocery.items, remoteGrocery.lastGeneratedAt, remoteGrocery.clientUpdatedAt);
          groceryPendingSyncRef.current = false;
          setGroceryPendingSync(false);
          setGrocerySyncStatus('synced');
        } else {
          groceryUpdatedAtRef.current = Math.max(groceryUpdatedAtRef.current, Date.now());
          await pushGroceryList();
        }
      } catch (error) {
        if (identityRef.current !== active) return;
        setPlanSyncStatus('error');
        setGrocerySyncStatus('error');
        setPlanSyncError(error instanceof Error ? error.message : 'Meal plan sync is unavailable');
        setGrocerySyncError(error instanceof Error ? error.message : 'Grocery list sync is unavailable');
      }
      return;
    }

    const tasks = [];
    if (planPendingSyncRef.current) tasks.push(pushPlan());
    if (groceryPendingSyncRef.current) tasks.push(pushGroceryList());
    await Promise.all(tasks);
  }, [apiUrl, applyPlanDocument, applyGroceryDocument, pushPlan, pushGroceryList]);

  // Pull remote changes made by another tab or an MCP agent without overwriting
  // local pending edits. Only updates React state when the server copy moved.
  const pullFromServer = useCallback(async ({ force = false } = {}) => {
    const active = identityRef.current;
    if (!apiUrl || !active || pullingRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const now = Date.now();
    if (!force && now - lastPullAtRef.current < FOCUS_PULL_MIN_INTERVAL_MS) return;
    pullingRef.current = true;
    lastPullAtRef.current = now;
    try {
      const [remotePlan, remoteGrocery] = await Promise.all([
        fetchMealPlan(apiUrl, active.token),
        fetchGroceryList(apiUrl, active.token),
      ]);
      if (identityRef.current !== active) return;

      if (!planPendingSyncRef.current && !planTimerRef.current) {
        const planMoved = (typeof remotePlan.revision === 'number' && remotePlan.revision !== planRevisionRef.current)
          || remotePlan.clientUpdatedAt > planUpdatedAtRef.current;
        if (planMoved) {
          applyPlanDocument(remotePlan);
          writePlanToStorage(active.userId, remotePlan.mealPlan, remotePlan.upNext, remotePlan.clientUpdatedAt);
          setPlanSyncStatus('synced');
          setPlanSyncError(null);
        }
      }

      if (!groceryPendingSyncRef.current && !groceryTimerRef.current) {
        const groceryMoved = (typeof remoteGrocery.revision === 'number' && remoteGrocery.revision !== groceryRevisionRef.current)
          || remoteGrocery.clientUpdatedAt > groceryUpdatedAtRef.current;
        if (groceryMoved) {
          applyGroceryDocument(remoteGrocery);
          writeGroceryToStorage(active.userId, remoteGrocery.items, remoteGrocery.lastGeneratedAt, remoteGrocery.clientUpdatedAt);
          setGrocerySyncStatus('synced');
          setGrocerySyncError(null);
        }
      }
    } catch {
      // Background focus/poll pulls degrade silently so they never flash errors
      // over a working local planner.
    } finally {
      pullingRef.current = false;
    }
  }, [apiUrl, applyPlanDocument, applyGroceryDocument]);

  // Refresh on tab visibility / window focus and every 60 s while visible so
  // agent edits reach an open tab before the next local edit happens.
  useEffect(() => {
    if (!apiUrl || !identityUserId || typeof window === 'undefined') return undefined;
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void pullFromServer();
      }
    };
    const onFocus = () => {
      void pullFromServer();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    window.addEventListener('focus', onFocus);
    const intervalId = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void pullFromServer();
      }
    }, VISIBLE_POLL_INTERVAL_MS);
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      window.removeEventListener('focus', onFocus);
      clearInterval(intervalId);
    };
  }, [apiUrl, identityUserId, pullFromServer]);

  // Track online/offline transitions and flush pending offline edits once
  // connectivity returns.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleOffline = () => setIsOnline(false);
    const handleOnline = () => {
      setIsOnline(true);
      void retrySync();
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [retrySync]);

  // Best effort flush on the way out: a plan edited a moment before the tab
  // closes reaches the worker without waiting out the debounce.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const flush = () => {
      if (planTimerRef.current) {
        clearTimeout(planTimerRef.current);
        planTimerRef.current = null;
        void pushPlan();
      }
      if (groceryTimerRef.current) {
        clearTimeout(groceryTimerRef.current);
        groceryTimerRef.current = null;
        void pushGroceryList();
      }
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [pushPlan, pushGroceryList]);

  /**
   * Adds a recipe to a specific date and meal type slot.
   * @param {string} dateString - e.g. '2025-10-24'
   * @param {string} mealType - one of 'breakfast' | 'lunch' | 'dinner' | 'snack'
   * @param {Object} recipe - recipe object with at least { id, name }
   */
  const addMeal = useCallback((dateString, mealType, recipe) => {
    if (!isValidMealType(mealType)) {
      console.warn(`Invalid mealType: "${mealType}". Allowed: breakfast, lunch, dinner, snack`);
      return;
    }
    if (!recipe?.id || !recipe?.name) {
      console.warn('Recipe missing id or name; skipping');
      return;
    }
    setMealPlan((prev) => {
      const day = prev[dateString] ?? createEmptyDay();
      return {
        ...prev,
        [dateString]: {
          ...day,
          [mealType]: [...day[mealType], { ...recipe, id: crypto.randomUUID() }],
        },
      };
    });
  }, []);

  /**
   * Appends a recipe to the upNext staging area.
   * Adding the same recipe twice is allowed (e.g. to schedule it multiple times).
   * @param {Object} recipe - recipe object with at least { id, name, ingredients }
   */
  const addUpNext = useCallback((recipe) => {
    if (!recipe?.id || !recipe?.name) {
      console.warn('addUpNext: recipe missing id or name; skipping');
      return;
    }
    setUpNext((prev) => [...prev, recipe]);
  }, []);

  /**
   * Rewrites quantities on plan copies of a recipe after a serving scale.
   * Planned meals get a new id, so a name + ingredient match counts too.
   * The meal id itself is preserved.
   */
  const updateRecipeInPlan = useCallback((recipe, nextRecipe) => {
    if (!recipe || !nextRecipe) return
    const matches = (meal) => {
      if (!meal) return false
      if (meal.id && recipe.id && meal.id === recipe.id) return true
      if (meal.sourceRecipeId && recipe.id && meal.sourceRecipeId === recipe.id) return true
      return meal.name === recipe.name
        && JSON.stringify(meal.ingredients || []) === JSON.stringify(recipe.ingredients || [])
    }
    const apply = (meal) => (
      matches(meal)
        ? {
          ...meal,
          ingredients: nextRecipe.ingredients,
          recipe_yield: nextRecipe.recipe_yield,
          scaleNote: nextRecipe.scaleNote,
          scaledFromServings: nextRecipe.scaledFromServings,
          scaledToServings: nextRecipe.scaledToServings,
        }
        : meal
    )
    setMealPlan((prev) => {
      const next = {}
      Object.entries(prev || {}).forEach(([date, day]) => {
        next[date] = { ...day }
        MEAL_TYPES.forEach((type) => {
          next[date][type] = (day?.[type] || []).map(apply)
        })
      })
      return next
    })
    setUpNext((prev) => (prev || []).map(apply))
  }, [])

  /**
   * Removes the first recipe matching recipeId from the upNext staging area.
   * If the ID does not exist, the call is a no-op (no error thrown).
   * @param {string} recipeId - the id of the recipe to remove
   */
  const removeUpNext = useCallback((recipeId) => {
    if (!recipeId) return;
    setUpNext((prev) => {
      const idx = prev.findIndex((r) => r.id === recipeId);
      if (idx === -1) return prev; // graceful no-op
      return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
    });
  }, []);

  /**
   * Swaps the picture on a planned or staged entry, for example after the
   * person asks for a new image of a recipe they opened from the planner.
   * Every entry has its own id, so only that one entry changes.
   * @param {string} entryId
   * @param {string} image
   */
  const updateMealImage = useCallback((entryId, image) => {
    if (!entryId || !image) return;
    setMealPlan((prev) => {
      let changed = false;
      const next = {};
      for (const [dateString, day] of Object.entries(prev)) {
        const nextDay = { ...day };
        for (const mealType of MEAL_TYPES) {
          const slot = day?.[mealType];
          if (!Array.isArray(slot) || !slot.some((r) => r?.id === entryId)) continue;
          changed = true;
          nextDay[mealType] = slot.map((r) => (r?.id === entryId ? { ...r, image } : r));
        }
        next[dateString] = nextDay;
      }
      return changed ? next : prev;
    });
    setUpNext((prev) => (
      prev.some((r) => r?.id === entryId)
        ? prev.map((r) => (r?.id === entryId ? { ...r, image } : r))
        : prev
    ));
  }, []);

  /**
   * Removes a recipe from a specific date and meal type slot by ID.
   * @param {string} dateString
   * @param {string} mealType
   * @param {string} recipeId
   */
  const removeMeal = useCallback((dateString, mealType, recipeId) => {
    if (!isValidMealType(mealType)) {
      console.warn(`Invalid mealType: "${mealType}". Allowed: breakfast, lunch, dinner, snack`);
      return;
    }
    setMealPlan((prev) => {
      const day = prev[dateString];
      if (!day) return prev;
      return {
        ...prev,
        [dateString]: {
          ...day,
          [mealType]: day[mealType].filter((r) => r.id !== recipeId),
        },
      };
    });
  }, []);

  /**
   * Moves a recipe between any combination of droppable zones, including the
   * upNext staging area and date/meal-type slots.
   *
   * Handles four scenarios:
   *   1. upNext → upNext  : reorder within the staging area
   *   2. upNext → slot    : move from staging into a date/meal slot
   *   3. slot  → upNext   : move from a date/meal slot back to staging
   *   4. slot  → slot     : move within the scheduled meal plan (existing behaviour)
   *
   * droppableId format for date/meal slots: "${dateString}::${mealType}"
   * (e.g. "2025-10-24::breakfast").  The upNext zone uses the literal id "upNext".
   *
   * @param {{ droppableId: string, index: number }} source      - drag source from @hello-pangea/dnd
   * @param {{ droppableId: string, index: number }} destination - drag destination from @hello-pangea/dnd
   * @param {number} sourceIndex      - source position (mirrors source.index; kept for call-site convenience)
   * @param {number} destinationIndex - destination position (mirrors destination.index)
   */
  const moveMeal = useCallback((source, destination, sourceIndex, destinationIndex) => {
    // No-op if dropped outside any droppable
    if (!destination) return;

    // No-op if dropped back onto the exact same position
    if (source.droppableId === destination.droppableId && sourceIndex === destinationIndex) return;

    const isSourceUpNext = source.droppableId === 'upNext';
    const isDestUpNext = destination.droppableId === 'upNext';

    /**
     * Parses a slot droppableId of the form "YYYY-MM-DD::mealType" into
     * { date, mealType }.  Returns null for "upNext" or malformed ids.
     */
    function parseSlotId(droppableId) {
      if (droppableId === 'upNext') return null;
      const sep = droppableId.lastIndexOf('::');
      if (sep === -1) return null;
      const date = droppableId.slice(0, sep);
      const mealType = droppableId.slice(sep + 2);
      if (!date || !isValidMealType(mealType)) return null;
      return { date, mealType };
    }

    // ── Scenario 1: upNext → upNext (reorder within staging area) ──────────
    if (isSourceUpNext && isDestUpNext) {
      setUpNext((prev) => {
        if (sourceIndex < 0 || sourceIndex >= prev.length) return prev;
        const reordered = [...prev];
        const [moved] = reordered.splice(sourceIndex, 1);
        const clampedDest = Math.min(destinationIndex, reordered.length);
        reordered.splice(clampedDest, 0, moved);
        return reordered;
      });
      return;
    }

    // ── Scenario 2: upNext → slot (move from staging to schedule) ──────────
    if (isSourceUpNext && !isDestUpNext) {
      const destSlot = parseSlotId(destination.droppableId);
      if (!destSlot) {
        console.warn('moveMeal: malformed destination droppableId:', destination.droppableId);
        return;
      }
      const { date: destDate, mealType: destMealType } = destSlot;

      // Capture recipe from current upNext before any state mutation
      if (sourceIndex < 0 || sourceIndex >= upNext.length) return;
      const recipe = upNext[sourceIndex];

      // Remove from upNext
      setUpNext([...upNext.slice(0, sourceIndex), ...upNext.slice(sourceIndex + 1)]);

      // Insert into mealPlan slot
      setMealPlan((prev) => {
        const destDay = prev[destDate] ?? createEmptyDay();
        const destMeals = destDay[destMealType] ?? [];
        const clampedDest = Math.min(destinationIndex, destMeals.length);
        const newDestMeals = [...destMeals];
        newDestMeals.splice(clampedDest, 0, recipe);
        return {
          ...prev,
          [destDate]: { ...destDay, [destMealType]: newDestMeals },
        };
      });
      return;
    }

    // ── Scenario 3: slot → upNext (move from schedule back to staging) ──────
    if (!isSourceUpNext && isDestUpNext) {
      const srcSlot = parseSlotId(source.droppableId);
      if (!srcSlot) {
        console.warn('moveMeal: malformed source droppableId:', source.droppableId);
        return;
      }
      const { date: srcDate, mealType: srcMealType } = srcSlot;

      // Capture recipe from current mealPlan before any state mutation
      const srcDay = mealPlan[srcDate];
      if (!srcDay) return;
      const srcMeals = srcDay[srcMealType] ?? [];
      if (sourceIndex < 0 || sourceIndex >= srcMeals.length) return;
      const recipe = srcMeals[sourceIndex];

      // Remove from mealPlan slot
      setMealPlan((prev) => {
        const day = prev[srcDate];
        if (!day) return prev;
        const meals = day[srcMealType] ?? [];
        return {
          ...prev,
          [srcDate]: { ...day, [srcMealType]: meals.filter((_, i) => i !== sourceIndex) },
        };
      });

      // Insert into upNext at destination index
      setUpNext((prev) => {
        const clampedDest = Math.min(destinationIndex, prev.length);
        const newUpNext = [...prev];
        newUpNext.splice(clampedDest, 0, recipe);
        return newUpNext;
      });
      return;
    }

    // ── Scenario 4: slot → slot (existing behaviour) ────────────────────────
    const srcSlot = parseSlotId(source.droppableId);
    const destSlot = parseSlotId(destination.droppableId);

    if (!srcSlot || !destSlot) {
      console.warn('moveMeal: malformed droppableId in slot→slot move');
      return;
    }

    const { date: sourceDate, mealType: sourceMealType } = srcSlot;
    const { date: destDate, mealType: destMealType } = destSlot;

    setMealPlan((prev) => {
      const sourceDay = prev[sourceDate] ?? createEmptyDay();
      const sourceMeals = sourceDay[sourceMealType] ?? [];

      if (sourceIndex < 0 || sourceIndex >= sourceMeals.length) return prev;

      const meal = sourceMeals[sourceIndex];
      const isSameSlot = sourceDate === destDate && sourceMealType === destMealType;

      if (isSameSlot) {
        if (sourceIndex === destinationIndex) return prev;
        const reordered = [...sourceMeals];
        reordered.splice(sourceIndex, 1);
        const clampedDest = Math.min(destinationIndex, reordered.length);
        reordered.splice(clampedDest, 0, meal);
        return {
          ...prev,
          [sourceDate]: { ...sourceDay, [sourceMealType]: reordered },
        };
      }

      // Remove from source
      const newSourceMeals = sourceMeals.filter((_, i) => i !== sourceIndex);

      // Insert into destination
      const destDay = prev[destDate] ?? createEmptyDay();
      const destMeals = destDay[destMealType] ?? [];
      const clampedDest = Math.min(destinationIndex, destMeals.length);
      const newDestMeals = [...destMeals];
      newDestMeals.splice(clampedDest, 0, meal);

      if (sourceDate === destDate) {
        // Same date, different meal type — update both in one day object
        const updatedDay = {
          ...sourceDay,
          [sourceMealType]: newSourceMeals,
          [destMealType]: newDestMeals,
        };
        return { ...prev, [sourceDate]: updatedDay };
      }

      return {
        ...prev,
        [sourceDate]: { ...sourceDay, [sourceMealType]: newSourceMeals },
        [destDate]: { ...destDay, [destMealType]: newDestMeals },
      };
    });
  }, [mealPlan, upNext]);

  const clearActiveRecipe = useCallback(() => setActiveRecipe(null), []);

  /**
   * Replaces the planner documents after a portable week import has passed
   * the preview and allergen gate. The parser lives in shared/ so this method
   * only owns the state transition and normal persistence/sync behavior.
   */
  const replacePlan = useCallback(({ mealPlan: importedPlan = {}, upNext: importedUpNext = [], groceryList: importedGrocery = null, groceryImported = false } = {}) => {
    setMealPlan(importedPlan && typeof importedPlan === 'object' ? importedPlan : {});
    setUpNext(Array.isArray(importedUpNext) ? importedUpNext : []);
    if (groceryImported && Array.isArray(importedGrocery)) {
      setGroceryListState(importedGrocery);
      setLastListGeneratedAt(null);
      setIsGeneratingList(false);
      setListGenerationError(null);
    }
  }, []);

  // ── Grocery list methods ─────────────────────────────────────────────────

  /**
   * Replaces the entire grocery list with a new array of items.
   * Called after AI generation completes successfully.
   * Clears any previous generation error and sets isGeneratingList to false.
   * @param {Array} items - Array of GroceryListItem objects from the AI response
   */
  const setGroceryList = useCallback((items) => {
    setGroceryListState(items);
    setLastListGeneratedAt(Date.now());
    setIsGeneratingList(false);
    setListGenerationError(null);
  }, []);

  /**
   * Adds a user-created item to the grocery list.
   * Automatically sets id, createdAt, isCustom, and source fields.
   * @param {Object} itemData - Item fields (name, quantity, unit, category, completed, notes)
   */
  const addCustomItem = useCallback((itemData) => {
    const newItem = {
      ...itemData,
      id: generateId(),
      createdAt: Date.now(),
      isCustom: true,
      source: 'user-added',
    };
    setGroceryListState((prev) => [...prev, newItem]);
  }, []);

  /**
   * Flips the completed boolean for a grocery list item.
   * No-op if itemId is not found.
   * @param {string} itemId - The id of the item to toggle
   */
  const toggleItemCompletion = useCallback((itemId) => {
    setGroceryListState((prev) =>
      prev.map((item) =>
        item.id === itemId ? { ...item, completed: !item.completed } : item
      )
    );
  }, []);

  /**
   * Merges updates into an existing grocery list item.
   * Preserves id and createdAt regardless of what updates contains.
   * No-op if itemId is not found.
   * @param {string} itemId  - The id of the item to edit
   * @param {Object} updates - Partial item fields to merge (e.g. { name, quantity, unit })
   */
  const editItem = useCallback((itemId, updates) => {
    setGroceryListState((prev) =>
      prev.map((item) =>
        item.id === itemId
          ? { ...item, ...updates, id: item.id, createdAt: item.createdAt }
          : item
      )
    );
  }, []);

  /**
   * Removes an item from the grocery list by id.
   * No-op if itemId is not found.
   * @param {string} itemId - The id of the item to remove
   */
  const deleteItem = useCallback((itemId) => {
    setGroceryListState((prev) => prev.filter((item) => item.id !== itemId));
  }, []);

  /**
   * Removes completed grocery items while preserving the generated-list
   * metadata. This is a user edit, not a new AI generation.
   */
  const clearCompletedItems = useCallback(() => {
    setGroceryListState((prev) => prev.filter((item) => !item.completed));
  }, []);

  /**
   * Clears the entire grocery list and resets lastListGeneratedAt.
   * Used when the user starts over.
   */
  const clearGroceryList = useCallback(() => {
    setGroceryListState([]);
    setLastListGeneratedAt(null);
  }, []);

  /**
   * Puts items removed by "clear checked" back on the list. Does not reset
   * generation metadata — this is an undo, not a new shop.
   */
  const restoreGroceryItems = useCallback((items) => {
    if (!Array.isArray(items) || items.length === 0) return
    setGroceryListState((prev) => {
      const ids = new Set(prev.map((item) => item.id))
      const missing = items.filter((item) => item && !ids.has(item.id))
      return missing.length ? [...missing, ...prev] : prev
    })
  }, [])

  /**
   * Empties the week so a feast plan can start clean. Returns the previous
   * plan so the drawer can offer undo.
   */
  const clearMealPlan = useCallback(() => {
    const snapshot = {
      mealPlan: planStateRef.current.mealPlan,
      upNext: planStateRef.current.upNext,
    }
    setMealPlan({})
    setUpNext([])
    return snapshot
  }, [])

  const restoreMealPlan = useCallback((snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return
    setMealPlan(snapshot.mealPlan && typeof snapshot.mealPlan === 'object' ? snapshot.mealPlan : {})
    setUpNext(Array.isArray(snapshot.upNext) ? snapshot.upNext : [])
  }, [])

  /**
   * Signals that AI grocery list generation has started.
   * Sets isGeneratingList to true and clears any previous error.
   */
  const generateGroceryListStart = useCallback(() => {
    setIsGeneratingList(true);
    setListGenerationError(null);
  }, []);

  /**
   * Signals that AI grocery list generation has failed.
   * Sets isGeneratingList to false and stores the error message.
   * @param {string} error - Human-readable error message to display
   */
  const generateGroceryListError = useCallback((error) => {
    setIsGeneratingList(false);
    setListGenerationError(error);
  }, []);

  const contextValue = useMemo(
    () => ({
      mealPlan,
      upNext,
      addMeal,
      addUpNext,
      updateRecipeInPlan,
      removeUpNext,
      removeMeal,
      moveMeal,
      updateMealImage,
      activeRecipe,
      setActiveRecipe,
      clearActiveRecipe,
      replacePlan,
      // Grocery list state
      groceryList,
      isGeneratingList,
      listGenerationError,
      lastListGeneratedAt,
      // Grocery list methods
      setGroceryList,
      addCustomItem,
      toggleItemCompletion,
      editItem,
      deleteItem,
      clearCompletedItems,
      clearGroceryList,
      restoreGroceryItems,
      clearMealPlan,
      restoreMealPlan,
      generateGroceryListStart,
      generateGroceryListError,
      // Cross-device sync & offline status
      setSyncIdentity,
      loadedUserId,
      syncStatus,
      syncError,
      syncConflict,
      dismissSyncConflict,
      syncAvailable,
      hasPendingSync,
      isOnline,
      retrySync,
    }),
    [
      mealPlan, upNext, addMeal, addUpNext, updateRecipeInPlan, removeUpNext, removeMeal, moveMeal, updateMealImage,
      activeRecipe, clearActiveRecipe, replacePlan,
      groceryList, isGeneratingList, listGenerationError, lastListGeneratedAt,
      setGroceryList, addCustomItem, toggleItemCompletion, editItem, deleteItem,
      clearCompletedItems, clearGroceryList, restoreGroceryItems, clearMealPlan, restoreMealPlan,
      generateGroceryListStart, generateGroceryListError,
      setSyncIdentity, loadedUserId, syncStatus, syncError, syncConflict, dismissSyncConflict, syncAvailable, hasPendingSync, isOnline, retrySync,
    ]
  );

  return (
    <MealPlanContext.Provider value={contextValue}>
      {children}
    </MealPlanContext.Provider>
  );
}
