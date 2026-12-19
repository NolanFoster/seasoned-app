import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { sortPantryItems, usePantry } from '../usePantry.js'

function PantryHarness() {
  const pantry = usePantry('token-a', 'user-a', true, 'https://test-user.example.com')
  return (
    <div>
      <output data-testid="count">{pantry.items.length}</output>
      <output data-testid="error">{pantry.syncError}</output>
      <button type="button" onClick={() => pantry.addItem({ name: 'Rice', location: 'pantry' })}>Add rice</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'VANILLA ICE CREAM', quantity: 1, unit: 'Pint' })}>Add ice cream</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'EL PATO SCE CHILI', quantity: 2, unit: 'Cans' })}>Add chili</button>
      <output data-testid="first-location">{pantry.items[0]?.location || ''}</output>
      <output data-testid="first-unit">{pantry.items[0]?.unit || ''}</output>
      <button type="button" onClick={() => void pantry.updateItem(7, { name: 'Brown rice', location: 'pantry' }).catch(() => {})}>Rename rice</button>
      <button type="button" onClick={() => void pantry.removeItem(7).catch(() => {})}>Remove rice</button>
      <button type="button" onClick={() => pantry.scanPhoto(new File(['image'], 'pantry.jpg', { type: 'image/jpeg' }))}>Scan pantry</button>
      <button type="button" onClick={() => pantry.scanPhoto(new File(['receipt'], 'receipt.jpg', { type: 'image/jpeg' }), 'receipt')}>Scan receipt</button>
      <button type="button" onClick={() => void pantry.lookupBarcode('0076808280098').catch(() => {})}>Lookup barcode</button>
      <button type="button" onClick={() => pantry.proposeDebit({ recipeId: 'recipe-1', cookSessionId: 'cook-1', operations: [{ pantryItemId: 7, ingredient: 'rice', action: 'update', amount: 1, unit: 'bag', expectedQuantity: 1, remainingQuantity: 0 }] })}>Propose debit</button>
      <button type="button" onClick={() => pantry.confirmDebit({ recipeId: 'recipe-1', cookSessionId: 'cook-1', operations: [{ pantryItemId: 7, ingredient: 'rice', action: 'update', amount: 1, unit: 'bag', expectedQuantity: 1, remainingQuantity: 0 }] })}>Confirm debit</button>
      <button type="button" onClick={() => pantry.recordWaste({ lines: [{ pantryItemId: 7, ingredient: 'rice', action: 'remove', expectedQuantity: 1 }] })}>Record waste</button>
    </div>
  )
}

describe('usePantry', () => {
  beforeEach(() => {
    localStorage.clear()
    global.fetch.mockImplementation((url, options = {}) => {
      if (!options.method) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [{
          id: 7, name: 'Rice', quantity: 1, unit: 'bag', location: 'pantry', tags: [], expires_on: null,
        }] }) })
      }
      if (options.method === 'POST' && options.body instanceof FormData) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { items: [{ name: 'spinach' }] } }) })
      }
      if (options.method === 'POST') {
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ success: true, data: {
          id: 8, name: 'Rice', quantity: null, unit: null, location: 'pantry', tags: [],
        } }) })
      }
      if (options.method === 'PATCH') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: {
          id: 7, name: 'Brown rice', quantity: null, unit: null, location: 'pantry', tags: [],
        } }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) })
    })
  })

  test('sorts expiring items before items without an expiry', () => {
    expect(sortPantryItems([{ name: 'open', expiresOn: null }, { name: 'soon', expiresOn: '2026-01-01' }, { name: 'later', expiresOn: '2026-02-01' }]).map((item) => item.name)).toEqual(['soon', 'later', 'open'])
  })

  test('keeps local state and reports sync errors when the API is unavailable', async () => {
    global.fetch.mockRejectedValue(new Error('offline'))
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage full') })
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Add rice' }))
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
    fireEvent.click(screen.getByRole('button', { name: 'Rename rice' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove rice' }))
    setItem.mockRestore()
  })

  test('uses local-only mode when no token is available', async () => {
    function LocalHarness() {
      const pantry = usePantry(null, 'local-user', true, 'https://test-user.example.com')
      return <button type="button" onClick={() => pantry.addItem({ name: 'Beans' })}>Add local</button>
    }
    render(<LocalHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Add local' }))
    expect(global.fetch).not.toHaveBeenCalled()
  })

  test('uploads photo and receipt scans as multipart data without a JSON content type', async () => {
    render(<PantryHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Scan pantry' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-scan', expect.objectContaining({
      method: 'POST',
      body: expect.any(FormData),
      headers: expect.objectContaining({ Authorization: 'Bearer token-a' }),
    })))
    const scanCall = global.fetch.mock.calls.find(([url]) => url.endsWith('/me/pantry-scan'))
    expect(scanCall[1].headers['Content-Type']).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Scan receipt' }))
    await waitFor(() => expect(global.fetch.mock.calls.filter(([url]) => url.endsWith('/me/pantry-scan')).length).toBe(2))
    const receiptCall = global.fetch.mock.calls.filter(([url]) => url.endsWith('/me/pantry-scan'))[1]
    expect(receiptCall[1].body.get('mode')).toBe('receipt')
  })

  test('looks up product details by barcode through the authenticated endpoint', async () => {
    render(<PantryHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Lookup barcode' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-barcode/0076808280098', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer token-a' }),
    })))
  })

  test('proposes and confirms a cook debit through the append-only ledger endpoints', async () => {
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))

    fireEvent.click(screen.getByRole('button', { name: 'Propose debit' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-ledger/propose', expect.objectContaining({ method: 'POST' })))
    const proposalCall = global.fetch.mock.calls.find(([url]) => url.endsWith('/me/pantry-ledger/propose'))
    expect(JSON.parse(proposalCall[1].body)).toMatchObject({ type: 'debit_cook', cookSessionId: 'cook-1' })

    fireEvent.click(screen.getByRole('button', { name: 'Confirm debit' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-ledger/confirm', expect.objectContaining({ method: 'POST' })))
  })

  test('records explicit pantry waste through the ledger endpoint', async () => {
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
    fireEvent.click(screen.getByRole('button', { name: 'Record waste' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-ledger/waste', expect.objectContaining({ method: 'POST' })))
    const wasteCall = global.fetch.mock.calls.find(([url]) => url.endsWith('/me/pantry-ledger/waste'))
    expect(JSON.parse(wasteCall[1].body)).toMatchObject({ type: 'debit_waste', source: 'pantry' })
  })

  test('loads, adds, updates, and removes user-scoped items through the API', async () => {
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))

    fireEvent.click(screen.getByRole('button', { name: 'Add rice' }))
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('2'))
    expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-items', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer token-a' }),
    }))

    fireEvent.click(screen.getByRole('button', { name: 'Rename rice' }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-items/7', expect.objectContaining({ method: 'PATCH' })))
    const patchCall = global.fetch.mock.calls.find(([url, options]) => url.endsWith('/me/pantry-items/7') && options.method === 'PATCH')
    expect(JSON.parse(patchCall[1].body)).toEqual({ name: 'Brown rice', location: 'pantry' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove rice' }))
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
  })

  test('syncs local-only items created offline when connection returns', async () => {
    global.fetch.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });

    render(<PantryHarness />);
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('offline'));

    fireEvent.click(screen.getByRole('button', { name: 'Add rice' }));
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'));

    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    global.fetch.mockImplementation((url, options = {}) => {
      if (options.method === 'POST') {
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ success: true, data: { id: 99, name: 'Rice', location: 'pantry', tags: [] } }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [{ id: 99, name: 'Rice', location: 'pantry', tags: [] }] }) });
    });

    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-items', expect.objectContaining({ method: 'POST' })));
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
  });

  test('normalizes names/units and infers optimistic storage location without forcing pantry in POST body', async () => {
    global.fetch.mockImplementation((url, options = {}) => {
      if (!options.method) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }) });
      }
      const parsed = JSON.parse(options.body);
      return Promise.resolve({
        ok: true,
        status: 201,
        json: () => Promise.resolve({
          success: true,
          data: { id: 55, ...parsed, location: parsed.name === 'Vanilla Ice Cream' ? 'freezer' : 'pantry', tags: [] },
        }),
      });
    });

    render(<PantryHarness />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Add ice cream' }));
    await waitFor(() => expect(screen.getByTestId('first-location')).toHaveTextContent('freezer'));
    const iceCreamPost = global.fetch.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(JSON.parse(iceCreamPost[1].body)).toEqual({
      name: 'Vanilla Ice Cream',
      quantity: 1,
      unit: 'pint',
      expiresOn: null,
      tags: [],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add chili' }));
    await waitFor(() => expect(screen.getByTestId('first-unit')).toHaveTextContent('can'));
  });
});
