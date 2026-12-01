import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useCulinaryEvents } from '../useCulinaryEvents.js';
import { readSyncQueue } from '../utils/offlineSyncQueue.js';

const USER_URL = 'https://test-user.example.com';

function EventsHarness({ token = 'token-1' }) {
  const events = useCulinaryEvents(token, true, true, USER_URL);
  return (
    <div>
      <span data-testid="count">{events.inferredPreferences.total_events}</span>
      <button
        type="button"
        onClick={() => void events.recordEvent('cook_completed', { id: 'r1', name: 'Miso Soup', ingredients: ['tofu'] })}
      >
        Record
      </button>
    </div>
  );
}

describe('useCulinaryEvents offline queue', () => {
  const originalOnline = window.navigator.onLine;

  beforeEach(() => {
    localStorage.clear();
    global.fetch.mockReset();
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window.navigator, 'onLine', { value: originalOnline, configurable: true });
  });

  test('queues culinary events when offline and flushes them when back online', async () => {
    global.fetch.mockImplementation((url) => {
      if (String(url).includes('/me/inferred-preferences')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ success: true, data: { total_events: 1 } }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
    });

    render(<EventsHarness />);
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'));

    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
    await act(async () => {
      screen.getByRole('button', { name: 'Record' }).click();
    });

    expect(readSyncQueue()).toHaveLength(1);
    expect(readSyncQueue()[0].payload.event_type).toBe('cook_completed');

    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });

    await waitFor(() => expect(readSyncQueue()).toEqual([]));
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/me/culinary-events'),
      expect.objectContaining({ method: 'POST' })
    );
  });
});
