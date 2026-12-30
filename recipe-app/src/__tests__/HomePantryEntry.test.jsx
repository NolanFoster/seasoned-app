import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import App from '../App';
import { MealPlanProvider } from '../MealPlanContext.jsx';

// The home-screen Pantry entry is gated on pantry.available, which needs a
// configured user-management URL. Mock the hook so the entry point renders.
const mockPantryState = {
  available: true,
  items: [
    { id: 1, name: 'chickpeas', quantity: 2, unit: 'cans', location: 'pantry' },
    { id: 2, name: 'oats', quantity: 1, unit: 'kg', location: 'pantry' },
  ],
};

jest.mock('../usePantry.js', () => ({
  ...jest.requireActual('../usePantry.js'),
  usePantry: () => ({
    get items() { return mockPantryState.items; },
    loading: false,
    syncError: '',
    get available() { return mockPantryState.available; },
    get ledgerAvailable() { return mockPantryState.available; },
    addItem: jest.fn(),
    updateItem: jest.fn(),
    removeItem: jest.fn(),
    recordWaste: jest.fn(),
    scanPhoto: jest.fn(),
    lookupBarcode: jest.fn(),
    confirmDebit: jest.fn(),
    proposeDebit: jest.fn(),
    refresh: jest.fn(),
  }),
}));

const mockFlags = {};

jest.mock('../flaggly.js', () => ({
  useFlag: (name) => (name in mockFlags ? mockFlags[name] : true),
  flaggly: {},
  syncFlagglyUser: jest.fn(),
}));

jest.mock('../useAuth', () => ({
  useAuth: () => ({
    user: { id: 'test-user', email: 'test@example.com' },
    token: 'mock-jwt-token',
    loading: false,
    isAuthenticated: true,
    requestOTP: jest.fn(),
    verifyOTP: jest.fn(),
    signOut: jest.fn(),
  }),
}));

function renderApp() {
  return render(<MealPlanProvider><App /></MealPlanProvider>);
}

describe('Home screen pantry entry', () => {
  beforeEach(() => {
    localStorage.clear();
    global.fetch.mockClear();
    mockPantryState.available = true;
    for (const key of Object.keys(mockFlags)) delete mockFlags[key];
    mockPantryState.items = [
      { id: 1, name: 'chickpeas', quantity: 2, unit: 'cans', location: 'pantry' },
      { id: 2, name: 'oats', quantity: 1, unit: 'kg', location: 'pantry' },
    ];
  });

  test('is hidden when the pantry is unavailable', () => {
    mockPantryState.available = false;
    renderApp();
    expect(screen.queryByRole('button', { name: /my pantry/i })).not.toBeInTheDocument();
  });

  test('uses singular and zero-item count copy', () => {
    mockPantryState.items = [{ id: 1, name: 'salt', quantity: 1, unit: 'jar', location: 'pantry' }];
    const { unmount } = renderApp();
    expect(screen.getByRole('button', { name: 'My pantry, 1 item' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'My pantry, 1 items' })).not.toBeInTheDocument();
    unmount();

    mockPantryState.items = [];
    renderApp();
    expect(screen.getByRole('button', { name: 'My pantry, 0 items' })).toBeInTheDocument();
  });

  test('falls back to a plain label when pantry planning is off', () => {
    mockFlags['pantry-planner'] = false;
    renderApp();
    const entry = screen.getByRole('button', { name: 'My pantry' });
    expect(entry).toHaveClass('pantry-home-entry');
    expect(screen.queryByRole('button', { name: /items?$/ })).not.toBeInTheDocument();
  });

  test('shows a top-right pantry button with the usable item count in its accessible name', () => {
    renderApp();
    const entry = screen.getByRole('button', { name: 'My pantry, 2 items' });
    expect(entry).toHaveAttribute('aria-haspopup', 'dialog');
    expect(entry).toHaveAttribute('title', 'My pantry');
    expect(entry).toHaveClass('pantry-home-entry');
  });

  test('is rendered outside the brand block, next to the meal planner toggle', () => {
    renderApp();
    const entry = screen.getByRole('button', { name: 'My pantry, 2 items' });
    const planner = screen.getByTestId('open-meal-planner-btn');
    expect(entry.closest('.brand')).toBeNull();
    expect(planner).toBeInTheDocument();
  });

  test('opens the pantry dialog from the home-screen entry', () => {
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: /my pantry/i }));
    expect(screen.getByRole('dialog', { name: 'My pantry' })).toBeInTheDocument();
  });

  test('keeps the account-menu My pantry item working', () => {
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /my pantry/i }));
    expect(screen.getByRole('dialog', { name: 'My pantry' })).toBeInTheDocument();
  });
});
