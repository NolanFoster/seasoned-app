import { enqueueSyncAction, flushSyncQueue, readSyncQueue } from '../utils/offlineSyncQueue.js';

describe('offlineSyncQueue', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('enqueues actions and flushes them in order', async () => {
    enqueueSyncAction({ type: 'culinary_event', payload: { event_type: 'cook_completed', recipe_name: 'Ramen' } });
    enqueueSyncAction({ type: 'culinary_event', payload: { event_type: 'recipe_saved', recipe_name: 'Pho' } });
    expect(readSyncQueue()).toHaveLength(2);

    const processed = [];
    const result = await flushSyncQueue(async (item) => {
      processed.push(item.payload.recipe_name);
      return true;
    });

    expect(result).toEqual({ flushed: 2, remaining: 0 });
    expect(processed).toEqual(['Ramen', 'Pho']);
    expect(readSyncQueue()).toEqual([]);
  });

  test('flushes only items matching the specified userId while leaving other accounts untouched', async () => {
    enqueueSyncAction({ type: 'culinary_event', userId: 'user-a', payload: { seq: 1 } });
    enqueueSyncAction({ type: 'culinary_event', userId: 'user-b', payload: { seq: 2 } });
    enqueueSyncAction({ type: 'culinary_event', payload: { seq: 3 } });

    const processedForB = [];
    const resB = await flushSyncQueue(async (item) => {
      processedForB.push(item.payload.seq);
      return true;
    }, { userId: 'user-b' });

    expect(resB).toEqual({ flushed: 1, remaining: 2 });
    expect(processedForB).toEqual([2]);
    expect(readSyncQueue().map((i) => ({ userId: i.userId, seq: i.payload.seq }))).toEqual([
      { userId: 'user-a', seq: 1 },
      { userId: null, seq: 3 },
    ]);

    const processedForNull = [];
    const resNull = await flushSyncQueue(async (item) => {
      processedForNull.push(item.payload.seq);
      return true;
    }, { userId: null });

    expect(resNull).toEqual({ flushed: 1, remaining: 1 });
    expect(processedForNull).toEqual([3]);
    expect(readSyncQueue().map((i) => i.userId)).toEqual(['user-a']);
  });

  test('preserves remaining items if a network error interrupts flushing', async () => {
    enqueueSyncAction({ type: 'culinary_event', payload: { seq: 1 } });
    enqueueSyncAction({ type: 'culinary_event', payload: { seq: 2 } });
    enqueueSyncAction({ type: 'culinary_event', payload: { seq: 3 } });

    const result = await flushSyncQueue(async (item) => {
      if (item.payload.seq === 2) throw new Error('offline');
      return true;
    });

    expect(result).toEqual({ flushed: 1, remaining: 2 });
    expect(readSyncQueue().map((i) => i.payload.seq)).toEqual([2, 3]);
  });

  test('keeps items when handler returns false and handles corrupt storage', async () => {
    localStorage.setItem('seasoned_offline_sync_queue', 'bad-json');
    expect(readSyncQueue()).toEqual([]);

    enqueueSyncAction(null);
    enqueueSyncAction({ type: 'culinary_event', payload: { seq: 1 } });
    const result = await flushSyncQueue(async () => false);
    expect(result).toEqual({ flushed: 0, remaining: 1 });
  });
});
