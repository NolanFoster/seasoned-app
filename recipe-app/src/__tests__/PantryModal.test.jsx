import userEvent from '@testing-library/user-event'
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import PantryModal, { parsePantryIngredient } from '../PantryModal.jsx'

describe('parsePantryIngredient', () => {
  test('separates a quantity and known unit from an ingredient line', () => {
    expect(parsePantryIngredient('1 1/2 cups chickpeas')).toEqual({
      name: 'chickpeas',
      quantity: 1.5,
      unit: 'cups',
    })
  })

  test('parses a simple fraction quantity', () => {
    expect(parsePantryIngredient('1/2 cup oats')).toEqual({ name: 'oats', quantity: 0.5, unit: 'cup' })
  })

  test('keeps free-form ingredients intact', () => {
    expect(parsePantryIngredient('salt and pepper to taste')).toEqual({
      name: 'salt and pepper to taste',
      quantity: '',
      unit: '',
    })
  })
})

describe('PantryModal', () => {
  const baseProps = {
    open: true,
    items: [],
    loading: false,
    syncError: '',
    activeRecipe: null,
    onAdd: jest.fn(() => Promise.resolve()),
    onUpdate: jest.fn(() => Promise.resolve()),
    onRemove: jest.fn(() => Promise.resolve()),
    onClose: jest.fn(),
  }

  beforeEach(() => jest.clearAllMocks())

  test('explains an empty pantry and adds a manually entered item', async () => {
    render(<PantryModal {...baseProps} />)

    expect(screen.getByText('Your pantry is empty')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'chickpeas' } })
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'cans' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))

    await waitFor(() => expect(baseProps.onAdd).toHaveBeenCalledWith({
      name: 'chickpeas',
      quantity: 2,
      unit: 'cans',
      expiresOn: null,
      tags: [],
    }))
    // No location was chosen, so none is sent and the server infers one from the name.
    expect(baseProps.onAdd.mock.calls[0][0]).not.toHaveProperty('location')
  })

  test('defaults the location to Auto and sends the one the user picks', async () => {
    render(<PantryModal {...baseProps} />)

    const select = screen.getByLabelText('Location')
    expect(select).toHaveValue('')
    expect(screen.getByRole('option', { name: 'Auto (from name)' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'ice cream' } })
    fireEvent.change(select, { target: { value: 'fridge' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))
    await waitFor(() => expect(baseProps.onAdd).toHaveBeenCalledWith(expect.objectContaining({ name: 'ice cream', location: 'fridge' })))
  })

  describe('default expiry', () => {
    const type = (name) => fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: name } })

    test('tells the user a blank "Use by" gets an estimate once a location is chosen for a perishable', () => {
      render(<PantryModal {...baseProps} />)
      type('whole milk')
      // Auto location: the server decides where it goes, so the hint stays general.
      expect(screen.getByText(/perishables get an estimated date/)).toBeInTheDocument()

      fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'fridge' } })
      expect(screen.getByText('Leave “Use by” blank to use an estimate: about 7 days from today.')).toBeInTheDocument()
      expect(screen.getByLabelText('Use by')).toHaveAttribute('aria-describedby', 'pantry-expiry-hint')

      fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'freezer' } })
      expect(screen.getByText(/about 3 months from today/)).toBeInTheDocument()
    })

    test('shows no estimate for shelf-stable food, or once the user picks a date', () => {
      render(<PantryModal {...baseProps} />)
      type('basmati rice')
      fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'pantry' } })
      expect(screen.queryByText(/estimate/)).not.toBeInTheDocument()

      type('whole milk')
      fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'fridge' } })
      expect(screen.getByText(/about 7 days/)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Use by'), { target: { value: '2099-02-02' } })
      expect(screen.queryByText(/estimate/)).not.toBeInTheDocument()
    })

    test('sends no date when blank (the server estimates it) and the chosen date when given', async () => {
      render(<PantryModal {...baseProps} />)
      type('whole milk')
      fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))
      await waitFor(() => expect(baseProps.onAdd).toHaveBeenCalledTimes(1))
      expect(baseProps.onAdd.mock.calls[0][0]).toMatchObject({ name: 'whole milk', expiresOn: null })

      type('whole milk')
      fireEvent.change(screen.getByLabelText('Use by'), { target: { value: '2099-02-02' } })
      fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))
      await waitFor(() => expect(baseProps.onAdd).toHaveBeenCalledTimes(2))
      expect(baseProps.onAdd.mock.calls[1][0]).toMatchObject({ name: 'whole milk', expiresOn: '2099-02-02' })
    })

    test('does not show the add-time hint while editing an existing item', () => {
      render(<PantryModal {...baseProps} items={[{ id: 3, name: 'whole milk', quantity: 1, unit: 'l', location: 'fridge', tags: [], expiresOn: null }]} />)
      fireEvent.click(screen.getByRole('button', { name: /edit/i }))
      expect(screen.queryByText(/estimate/)).not.toBeInTheDocument()
    })
  })

  test('offers Auto only when adding, so an edit never silently keeps a stale location', () => {
    render(<PantryModal {...baseProps} items={[{ id: 12, name: 'spinach', quantity: 1, unit: 'bag', location: 'fridge', tags: [] }]} />)

    expect(screen.getByRole('option', { name: 'Auto (from name)' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit spinach' }))
    expect(screen.queryByRole('option', { name: 'Auto (from name)' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Location')).toHaveValue('fridge')
  })

  test('renders expiry and exposes edit and remove actions', async () => {
    render(<PantryModal {...baseProps} items={[{
      id: 12,
      name: 'spinach',
      quantity: 1,
      unit: 'bag',
      location: 'fridge',
      expiresOn: '2099-01-01',
      tags: ['greens'],
    }]} />)

    expect(screen.getByRole('heading', { name: 'Fridge' })).toBeInTheDocument()
    expect(screen.getByText('1 bag spinach')).toBeInTheDocument()
    expect(screen.getByText('greens')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit spinach' }))
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'baby spinach' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(baseProps.onUpdate).toHaveBeenCalledWith(12, expect.objectContaining({ name: 'baby spinach' })))

    fireEvent.click(screen.getByRole('button', { name: 'Remove spinach' }))
    await waitFor(() => expect(baseProps.onRemove).toHaveBeenCalledWith(12))
  })

  test('records expired items as waste when the ledger callback is enabled', async () => {
    const onWaste = jest.fn(() => Promise.resolve())
    render(<PantryModal {...baseProps} onWaste={onWaste} items={[{
      id: 21,
      name: 'lettuce',
      quantity: 1,
      unit: 'head',
      location: 'fridge',
      expiresOn: '2000-01-01',
      tags: [],
    }]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Mark lettuce as wasted' }))
    await waitFor(() => expect(onWaste).toHaveBeenCalledWith({
      lines: [expect.objectContaining({ pantryItemId: 21, action: 'remove', expectedQuantity: 1 })],
    }))
    expect(await screen.findByText('lettuce marked as wasted.')).toBeInTheDocument()

    onWaste.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Mark lettuce as wasted' }))
    expect(await screen.findByText('Could not record that waste event. The item was kept.')).toBeInTheDocument()
  })

  test('adds parsed ingredients from the active recipe', async () => {
    render(<PantryModal {...baseProps} activeRecipe={{ name: 'Bean bowl', ingredients: ['1 cup rice', 'lime juice'] }} />)

    fireEvent.click(screen.getByRole('button', { name: /Add leftovers from/ }))
    await waitFor(() => expect(baseProps.onAdd).toHaveBeenNthCalledWith(1, {
      name: 'rice', quantity: 1, unit: 'cup',
    }))
    expect(baseProps.onAdd).toHaveBeenNthCalledWith(2, {
      name: 'lime juice', quantity: '', unit: '',
    })
    expect(baseProps.onAdd.mock.calls[0][0]).not.toHaveProperty('location')
  })

  test('handles optional fields, loading state, validation, and offline failures', async () => {
    const onAdd = jest.fn(() => Promise.reject(new Error('offline')))
    const onUpdate = jest.fn(() => Promise.reject(new Error('offline')))
    const onRemove = jest.fn(() => Promise.reject(new Error('offline')))
    const onClose = jest.fn()
    const { rerender } = render(<PantryModal
      {...baseProps}
      onAdd={onAdd}
      onUpdate={onUpdate}
      onRemove={onRemove}
      onClose={onClose}
      syncError="sync unavailable"
      loading
    />)
    expect(screen.getByText('Working offline: sync unavailable')).toBeInTheDocument()
    expect(screen.getByText('Loading your pantry…')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))
    expect(screen.getByText('Add an ingredient name first.')).toBeInTheDocument()

    rerender(<PantryModal
      {...baseProps}
      onAdd={onAdd}
      onUpdate={onUpdate}
      onRemove={onRemove}
      onClose={onClose}
      activeRecipe={{ ingredients: [{ ingredient: '1/2 cup oats' }] }}
      items={[{ id: 2, name: 'salt', quantity: null, unit: null, location: 'other', tags: [], expiresOn: '2000-01-01' }]}
    />)
    expect(screen.getByRole('heading', { name: 'Other' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit salt' }))
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'fridge' } })
    fireEvent.change(screen.getByLabelText('Use by'), { target: { value: '2099-02-02' } })
    fireEvent.change(screen.getByLabelText(/Tags/), { target: { value: 'staple, baking' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.getByText('Could not sync that pantry change. It is still available locally.')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /Add leftovers from/ }))
    await waitFor(() => expect(screen.getByText('Could not add ingredients. Please try again.')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Remove salt' }))
    await waitFor(() => expect(screen.getByText('Could not sync the removal. The item was restored.')).toBeInTheDocument())
    fireEvent.mouseDown(screen.getByRole('presentation'), { target: screen.getByRole('presentation') })
    expect(onClose).toHaveBeenCalled()
  })

  test('switches between photo/receipt scan and barcode scanner panels', () => {
    render(<PantryModal
      {...baseProps}
      scannerEnabled
      onScan={jest.fn()}
      onLookupBarcode={jest.fn()}
    />)

    fireEvent.click(screen.getByRole('button', { name: 'Scan photo or receipt' }))
    expect(screen.getByText('Scan a pantry photo')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scan barcode' }))
    expect(screen.queryByText('Scan a pantry photo')).not.toBeInTheDocument()
    expect(screen.getByText('Scan a barcode')).toBeInTheDocument()
  })

  test('Add leftovers skips sub-section headers and preserves structured ingredient quantities', async () => {
    const onAdd = jest.fn().mockResolvedValue({})
    render(<PantryModal
      {...baseProps}
      onAdd={onAdd}
      activeRecipe={{
        name: 'Tofu Bowl',
        ingredients: [
          'For the sauce:',
          { isHeader: true, label: 'Base' },
          '### Garnish',
          { quantity: 2, unit: 'tbsp', name: 'soy sauce' },
          { amount: 1, unit: 'cup', ingredient: 'brown rice' },
          { text: '1/2 cup oats' },
        ],
      }}
    />)

    fireEvent.click(screen.getByRole('button', { name: /Add leftovers from/ }))
    await waitFor(() => expect(screen.getByText('3 ingredients added to your pantry.')).toBeInTheDocument())
    expect(onAdd).toHaveBeenCalledTimes(3)
    expect(onAdd).toHaveBeenNthCalledWith(1, { name: 'soy sauce', quantity: 2, unit: 'tbsp' })
    expect(onAdd).toHaveBeenNthCalledWith(2, { name: 'brown rice', quantity: 1, unit: 'cup' })
    expect(onAdd).toHaveBeenNthCalledWith(3, { name: 'oats', quantity: 0.5, unit: 'cup' })
  })
})

describe('PantryModal duplicate hint', () => {
  const mayo = { id: 'p1', name: 'Mayonnaise', quantity: 1, unit: 'jar', location: 'pantry', tags: [] }
  const props = {
    open: true,
    items: [mayo],
    loading: false,
    syncError: '',
    activeRecipe: null,
    onAdd: jest.fn(() => Promise.resolve()),
    onUpdate: jest.fn(() => Promise.resolve()),
    onRemove: jest.fn(() => Promise.resolve()),
    onClose: jest.fn(),
  }

  beforeEach(() => jest.clearAllMocks())

  test("warns that Duke's Mayonnaise looks like the mayonnaise on hand, without blocking the add", async () => {
    render(<PantryModal {...props} />)

    expect(screen.queryByText(/You already have/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: "Duke's Mayonnaise" } })

    const hint = screen.getByRole('status')
    expect(hint).toHaveTextContent('You already have 1 jar Mayonnaise.')
    expect(screen.getByLabelText('Ingredient')).toHaveAttribute('aria-describedby', 'pantry-duplicate-hint')

    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))
    await waitFor(() => expect(props.onAdd).toHaveBeenCalledWith(expect.objectContaining({ name: "Duke's Mayonnaise" })))
  })

  test('says "similar" for a more specific form and stays quiet for unrelated or too-short names', () => {
    render(<PantryModal {...props} items={[{ id: 'p2', name: 'White wine', quantity: null, unit: null, location: 'fridge', tags: [] }]} />)

    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'Dry sherry or dry white wine' } })
    expect(screen.getByRole('status')).toHaveTextContent('You already have White wine.')

    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'dry white wine vinegar' } })
    expect(screen.getByRole('status')).toHaveTextContent('This looks similar to White wine.')

    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'mustard' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'wi' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  test('does not warn about the item being edited', () => {
    render(<PantryModal {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit Mayonnaise' }))
    expect(screen.queryByText(/You already have/)).not.toBeInTheDocument()
  })
})

describe('PantryModal #718 focus and unsaved scanner guard', () => {
  test('does not autoFocus manual input on open, and focuses it when clicking Edit', async () => {
    const user = userEvent.setup()
    render(
      <PantryModal
        open
        items={[{ id: 1, name: 'chickpeas', quantity: 2, unit: 'cans', location: 'pantry', tags: [] }]}
        onAdd={jest.fn()}
        onUpdate={jest.fn()}
        onRemove={jest.fn()}
        onClose={jest.fn()}
      />
    )
    const input = screen.getByPlaceholderText('e.g. chickpeas')
    expect(input).not.toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Edit chickpeas' }))
    expect(input).toHaveFocus()
  })

  test('prompts before discarding an active barcode draft on close or scanner switch', async () => {
    const user = userEvent.setup()
    const onClose = jest.fn()
    const onLookupBarcode = jest.fn().mockResolvedValue({
      barcode: '0076808280098',
      name: 'Penne pasta',
      brand: 'Barilla',
      quantity: 16,
      unit: 'oz',
      location: 'pantry',
    })

    render(
      <PantryModal
        open
        items={[]}
        scannerEnabled
        onScan={jest.fn()}
        onLookupBarcode={onLookupBarcode}
        onAdd={jest.fn()}
        onUpdate={jest.fn()}
        onRemove={jest.fn()}
        onClose={onClose}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Scan barcode' }))
    await user.type(screen.getByPlaceholderText('e.g. 0076808280098'), '0076808280098')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    expect(await screen.findByDisplayValue('Penne pasta')).toBeInTheDocument()

    // Try closing -> should prompt, not close immediately
    await user.click(screen.getByRole('button', { name: 'Close pantry' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/unsaved scanned items/i)

    // Keep editing -> stays open
    await user.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByDisplayValue('Penne pasta')).toBeInTheDocument()

    // Close and confirm Discard -> closes
    await user.click(screen.getByRole('button', { name: 'Close pantry' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('PantryModal #777 scanner switch guard coverage', () => {
  test('prompts before leaving an unsaved photo scan, then switches on Discard', async () => {
    const user = userEvent.setup()
    const onScan = jest.fn().mockResolvedValue([
      { name: 'spinach', quantity: 1, unit: 'bag', location: 'fridge', confidence: 0.9 },
    ])
    render(
      <PantryModal
        open
        items={[]}
        scannerEnabled
        onScan={onScan}
        onLookupBarcode={jest.fn()}
        onAdd={jest.fn()}
        onUpdate={jest.fn()}
        onRemove={jest.fn()}
        onClose={jest.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Scan photo or receipt' }))
    await user.upload(document.querySelector('input[type="file"]'), new File(['img'], 'fridge.jpg', { type: 'image/jpeg' }))
    await user.click(screen.getByRole('button', { name: /scan photo/i }))
    await screen.findByDisplayValue('spinach')

    await user.click(screen.getByRole('button', { name: 'Scan barcode' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/unsaved scanned items/i)
    expect(screen.getByText('Scan a pantry photo')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByText('Scan a pantry photo')).not.toBeInTheDocument()
    expect(screen.getByText('Scan a barcode')).toBeInTheDocument()
  })

  test('closing the photo scanner with unsaved results asks first, and Discard closes the scanner panel', async () => {
    const user = userEvent.setup()
    const onScan = jest.fn().mockResolvedValue([
      { name: 'rice', quantity: 1, unit: 'bag', location: 'pantry', confidence: 0.9 },
    ])
    render(
      <PantryModal
        open
        items={[]}
        scannerEnabled
        onScan={onScan}
        onLookupBarcode={jest.fn()}
        onAdd={jest.fn()}
        onUpdate={jest.fn()}
        onRemove={jest.fn()}
        onClose={jest.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Scan photo or receipt' }))
    await user.upload(document.querySelector('input[type="file"]'), new File(['img'], 'pantry.jpg', { type: 'image/jpeg' }))
    await user.click(screen.getByRole('button', { name: /scan photo/i }))
    await screen.findByDisplayValue('rice')

    await user.click(screen.getByRole('button', { name: 'Close scan' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/unsaved scanned items/i)
    await user.click(screen.getByRole('button', { name: 'Discard' }))

    expect(screen.queryByText('Scan a pantry photo')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('PantryModal #777 barcode close guard', () => {
  test('Close barcode with an unsaved draft asks first and Discard closes the barcode panel', async () => {
    const user = userEvent.setup()
    const onLookupBarcode = jest.fn().mockResolvedValue({
      barcode: '0076808280098',
      name: 'Penne pasta',
      brand: 'Barilla',
      quantity: 16,
      unit: 'oz',
      location: 'pantry',
    })
    render(
      <PantryModal
        open
        items={[]}
        scannerEnabled
        onScan={jest.fn()}
        onLookupBarcode={onLookupBarcode}
        onAdd={jest.fn()}
        onUpdate={jest.fn()}
        onRemove={jest.fn()}
        onClose={jest.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Scan barcode' }))
    await user.type(screen.getByPlaceholderText('e.g. 0076808280098'), '0076808280098')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    expect(await screen.findByDisplayValue('Penne pasta')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Close barcode' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/unsaved scanned items/i)
    await user.click(screen.getByRole('button', { name: 'Discard' }))

    expect(screen.queryByText('Scan a barcode')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
