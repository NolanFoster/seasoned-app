import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { sortPantryItems, usePantry } from '../usePantry.js'

function PantryHarness() {
  const pantry = usePantry('token-a', 'user-a', true, 'https://test-user.example.com')
  return (
    <div>
      <output data-testid="count">{pantry.items.length}</output>
      <output data-testid="error">{pantry.syncError}</output>
      <output data-testid="items">{pantry.items.map((item) => `${item.name}:${item.location}`).join('|')}</output>
      <output data-testid="expiries">{pantry.items.map((item) => `${item.name}:${item.expiresOn ?? 'none'}`).join('|')}</output>
      <button type="button" onClick={() => pantry.addItem({ name: 'SNOQUALMIE ICE CREAM', unit: 'Box' })}>Add ice cream</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'Rice', location: 'pantry' })}>Add rice</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'Whole milk', location: 'fridge' })}>Add fridge milk</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'Whole milk', location: 'fridge', expiresOn: '2031-05-04' })}>Add dated milk</button>
      <button type="button" onClick={() => pantry.addItem({ name: 'Whole milk' })}>Add auto milk</button>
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

  test('sends no location when none was chosen and shows what the server normalized', async () => {
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
    global.fetch.mockImplementation((url, options = {}) => {
      if (options.method === 'POST') {
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ success: true, data: {
          id: 30, name: 'Snoqualmie Ice Cream', quantity: null, unit: 'box', location: 'freezer', tags: [],
        } }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }) })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add ice cream' }))
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('Snoqualmie Ice Cream:freezer'))
    const postCall = global.fetch.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(JSON.parse(postCall[1].body)).toEqual({
      name: 'SNOQUALMIE ICE CREAM', quantity: null, unit: 'Box', expiresOn: null, tags: [],
    })
  })

  test('keeps an offline item unchosen so the backend still infers its location on sync', async () => {
    global.fetch.mockRejectedValue(new Error('offline'))
    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true })
    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Add ice cream' }))
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))

    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
    global.fetch.mockReset()
    global.fetch.mockImplementation((url, options = {}) => Promise.resolve({
      ok: true,
      status: options.method === 'POST' ? 201 : 200,
      json: () => Promise.resolve({ success: true, data: options.method === 'POST'
        ? { id: 31, name: 'Snoqualmie Ice Cream', location: 'freezer', tags: [] }
        : [{ id: 31, name: 'Snoqualmie Ice Cream', location: 'freezer', tags: [] }] }),
    }))
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-items', expect.objectContaining({ method: 'POST' })))
    const postCall = global.fetch.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(JSON.parse(postCall[1].body)).not.toHaveProperty('location')
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('Snoqualmie Ice Cream:freezer'))
  })

  describe('default expiry', () => {
    // Local calendar date 2031-03-01 (noon, so the test is timezone-proof); only Date is faked.
    const goOffline = async () => {
      global.fetch.mockRejectedValue(new Error('offline'))
      Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true })
      render(<PantryHarness />)
      await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('offline'))
    }

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'performance'] })
      jest.setSystemTime(new Date(2031, 2, 1, 12, 0, 0))
    })
    afterEach(() => {
      jest.useRealTimers()
      Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
    })

    test('a saved item shows the estimate the server stored, and the request does not invent one', async () => {
      render(<PantryHarness />)
      await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
      global.fetch.mockImplementation((url, options = {}) => {
        if (options.method === 'POST') {
          return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ success: true, data: {
            id: 40, name: 'Whole milk', quantity: null, unit: null, location: 'fridge', expires_on: '2031-03-08', tags: [],
          } }) })
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }) })
      })
      fireEvent.click(screen.getByRole('button', { name: 'Add fridge milk' }))
      await waitFor(() => expect(screen.getByTestId('expiries')).toHaveTextContent('Whole milk:2031-03-08'))
      const postCall = global.fetch.mock.calls.find(([, options]) => options?.method === 'POST')
      expect(JSON.parse(postCall[1].body)).toMatchObject({ name: 'Whole milk', location: 'fridge', expiresOn: null })
    })

    test('an item added offline with a chosen location gets the estimate right away and syncs with it', async () => {
      await goOffline()
      fireEvent.click(screen.getByRole('button', { name: 'Add fridge milk' }))
      await waitFor(() => expect(screen.getByTestId('expiries')).toHaveTextContent('Whole milk:2031-03-08'))

      Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
      global.fetch.mockReset()
      global.fetch.mockImplementation((url, options = {}) => Promise.resolve({
        ok: true,
        status: options.method === 'POST' ? 201 : 200,
        json: () => Promise.resolve({ success: true, data: options.method === 'POST'
          ? { id: 41, name: 'Whole milk', location: 'fridge', expires_on: '2031-03-08', tags: [] }
          : [{ id: 41, name: 'Whole milk', location: 'fridge', expires_on: '2031-03-08', tags: [] }] }),
      }))
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('https://test-user.example.com/me/pantry-items', expect.objectContaining({ method: 'POST' })))
      const postCall = global.fetch.mock.calls.find(([, options]) => options?.method === 'POST')
      expect(JSON.parse(postCall[1].body)).toMatchObject({ name: 'Whole milk', expiresOn: '2031-03-08' })
    })

    test('keeps an explicit date over the estimate', async () => {
      await goOffline()
      fireEvent.click(screen.getByRole('button', { name: 'Add dated milk' }))
      await waitFor(() => expect(screen.getByTestId('expiries')).toHaveTextContent('Whole milk:2031-05-04'))
    })

    test('does not guess for "Auto" location offline (the server picks the location) or for shelf-stable food', async () => {
      await goOffline()
      fireEvent.click(screen.getByRole('button', { name: 'Add auto milk' }))
      await waitFor(() => expect(screen.getByTestId('expiries')).toHaveTextContent('Whole milk:none'))
      fireEvent.click(screen.getByRole('button', { name: 'Add rice' }))
      await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('2'))
      expect(screen.getByTestId('expiries').textContent).toBe('Rice:none|Whole milk:none')
    })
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

  test('rolls back and throws on HTTP 4xx/5xx rejections in addItem', async () => {
    let caught = ''
    function LocalHarness() {
      const pantry = usePantry('token-a', 'user-a', true, 'https://test-user.example.com')
      return (
        <div>
          <output data-testid="count">{pantry.items.length}</output>
          <output data-testid="error">{pantry.syncError}</output>
          <button type="button" onClick={() => pantry.addItem({ name: 'rice', location: 'pantry' }).catch((e) => { caught = e.message })}>
            Add item
          </button>
        </div>
      )
    }
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: [] }),
    })
    render(<LocalHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('0'))

    global.fetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ success: false, message: 'Invalid pantry item' }),
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('Invalid pantry item'))
    expect(screen.getByTestId('count')).toHaveTextContent('0')
    expect(caught).toBe('Invalid pantry item')
  })

  test('syncPendingItems quarantines 4xx local items and continues syncing valid ones', async () => {
    localStorage.setItem('seasoned_pantry_user-a', JSON.stringify([
      { id: 'local-bad', name: 'bad', location: 'pantry', tags: [] },
      { id: 'local-good', name: 'good', location: 'pantry', tags: [] },
    ]))
    global.fetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ success: false, message: 'Bad item' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { id: 99, name: 'good', location: 'pantry', tags: [] } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: [{ id: 99, name: 'good', location: 'pantry', tags: [] }] }) })

    render(<PantryHarness />)
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('2'))

    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
    expect(screen.getByTestId('items')).toHaveTextContent('good')
  })
});
