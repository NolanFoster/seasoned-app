import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useCulinaryEvents } from '../useCulinaryEvents.js';
import { readSyncQueue } from '../utils/offlineSyncQueue.js';

const USER_URL = 'https://test-user.example.com';

function EventsHarness({ token = 'token-1', userId = null }) {
  const events = useCulinaryEvents(token, true, true, USER_URL, userId);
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

  test('never replays User A queued culinary events under User B token on account switch', async () => {
    const postedEvents = [];
    global.fetch.mockImplementation((url, options = {}) => {
      if (String(url).includes('/me/inferred-preferences')) {
        const isUserB = options?.headers?.Authorization === 'Bearer token-b';
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ success: true, data: { total_events: isUserB ? 5 : 2 } }),
        });
      }
      if (String(url).includes('/me/culinary-events')) {
        postedEvents.push({
          auth: options?.headers?.Authorization,
          body: JSON.parse(options.body),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
    });

    const { rerender } = render(<EventsHarness token="token-a" userId="user-a" />);
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('2'));

    // User A goes offline and records an event
    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
    await act(async () => {
      screen.getByRole('button', { name: 'Record' }).click();
    });

    expect(readSyncQueue()).toHaveLength(1);
    expect(readSyncQueue()[0].userId).toBe('user-a');

    // User A signs out and User B signs in online
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    rerender(<EventsHarness token={null} userId={null} />);
    rerender(<EventsHarness token="token-b" userId="user-b" />);
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('5'));

    // User A's queued event must NOT be posted with User B's token
    expect(postedEvents).toEqual([]);
    expect(readSyncQueue()).toHaveLength(1);
    expect(readSyncQueue()[0].userId).toBe('user-a');

    // When User A signs back in, their queued event flushes under User A's token
    rerender(<EventsHarness token="token-a2" userId="user-a" />);
    await waitFor(() => expect(readSyncQueue()).toEqual([]));
    expect(postedEvents).toHaveLength(1);
    expect(postedEvents[0].auth).toBe('Bearer token-a2');
  });

  test('ignores stale in-flight inferred-preferences response after account switch', async () => {
    let resolveUserAFetch;
    global.fetch.mockImplementation((url, options = {}) => {
      if (String(url).includes('/me/inferred-preferences')) {
        if (options?.headers?.Authorization === 'Bearer token-a') {
          return new Promise((resolve) => {
            resolveUserAFetch = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ success: true, data: { total_events: 9 } }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
    });

    const { rerender } = render(<EventsHarness token="token-a" userId="user-a" />);
    rerender(<EventsHarness token="token-b" userId="user-b" />);

    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('9'));

    await act(async () => {
      resolveUserAFetch({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: { total_events: 99 } }),
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('count')).toHaveTextContent('9');
  });
});
