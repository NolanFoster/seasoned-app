import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import PWAInstallPrompt from '../PWAInstallPrompt.jsx';

let mockMealPlanState = {
  hasPendingSync: false,
  syncStatus: 'idle',
};

jest.mock('../MealPlanContext.jsx', () => ({
  useMealPlan: () => mockMealPlanState,
}));

function setNavigatorOnline(online) {
  Object.defineProperty(window.navigator, 'onLine', {
    value: online,
    configurable: true,
  });
}

describe('PWAInstallPrompt', () => {
  const originalOnline = window.navigator.onLine;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    jest.useFakeTimers();
    mockMealPlanState = { hasPendingSync: false, syncStatus: 'idle' };
    setNavigatorOnline(true);
    window.matchMedia = jest.fn().mockImplementation(() => ({
      matches: false,
      addListener: jest.fn(),
      removeListener: jest.fn(),
    }));
  });

  afterEach(() => {
    jest.useRealTimers();
    setNavigatorOnline(originalOnline);
    window.matchMedia = originalMatchMedia;
  });

  test('renders reassuring offline banner when offline and shows pending sync note', () => {
    setNavigatorOnline(false);
    mockMealPlanState = { hasPendingSync: true, syncStatus: 'error' };

    render(<PWAInstallPrompt />);

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Offline');
    expect(status).toHaveTextContent('Saved recipes & grocery list available');
    expect(status).toHaveTextContent('Changes will sync when reconnected');
  });

  test('allows dismissing the offline banner and re-shows it on next offline event', () => {
    setNavigatorOnline(false);
    render(<PWAInstallPrompt />);

    fireEvent.click(screen.getByRole('button', { name: /dismiss offline notice/i }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    act(() => {
      setNavigatorOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Back online');

    act(() => {
      jest.advanceTimersByTime(4000);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    act(() => {
      setNavigatorOnline(false);
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Saved recipes & grocery list are still available');
  });

  test('shows and handles beforeinstallprompt banner', async () => {
    render(<PWAInstallPrompt />);

    const promptEvent = new Event('beforeinstallprompt');
    promptEvent.preventDefault = jest.fn();
    promptEvent.prompt = jest.fn();
    promptEvent.userChoice = Promise.resolve({ outcome: 'accepted' });

    act(() => {
      window.dispatchEvent(promptEvent);
    });

    expect(screen.getByRole('region', { name: /install app prompt/i })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /install seasoned app/i }));
    });
    expect(promptEvent.prompt).toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: /install app prompt/i })).not.toBeInTheDocument();
  });
});
