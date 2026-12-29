import userEvent from '@testing-library/user-event'
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import PantryPhotoScan, { validatePantryPhotoFile } from '../PantryPhotoScan.jsx'

describe('validatePantryPhotoFile', () => {
  test('requires a supported, non-empty image within the upload limit', () => {
    expect(validatePantryPhotoFile()).toBe('Choose a pantry photo first.')
    expect(validatePantryPhotoFile({ size: 1, type: 'image/gif' })).toBe('Use a JPG, PNG, or WebP pantry photo.')
    expect(validatePantryPhotoFile({ size: 10 * 1024 * 1024 + 1, type: 'image/jpeg' })).toBe('Pantry photos must be 10 MB or smaller.')
    expect(validatePantryPhotoFile({ size: 1, type: 'image/jpeg' })).toBe('')
  })
})

describe('PantryPhotoScan', () => {
  test('lets a cook review, edit, deselect, and save detected items', async () => {
    const onScan = jest.fn().mockResolvedValue([
      { name: 'spinach', quantity: 2, unit: 'bags', location: 'fridge', confidence: 0.9 },
      { name: 'peanuts', quantity: null, unit: null, location: 'pantry', confidence: 0.6 },
    ])
    const onAdd = jest.fn().mockResolvedValue(undefined)
    const file = new File(['image'], 'fridge.jpg', { type: 'image/jpeg' })
    render(<PantryPhotoScan open onScan={onScan} onAdd={onAdd} onClose={jest.fn()} />)

    fireEvent.change(screen.getByLabelText('Choose a fridge, freezer, or pantry photo'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan photo' }))
    await waitFor(() => expect(screen.getByText('Review detected items')).toBeInTheDocument())
    expect(screen.getByDisplayValue('spinach')).toBeInTheDocument()
    expect(screen.getByText('Estimate confidence: 90%')).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('spinach'), { target: { value: 'baby spinach' } })
    const includeControls = screen.getAllByRole('checkbox')
    fireEvent.click(includeControls[1])
    fireEvent.click(screen.getByRole('button', { name: /^Add \d+ items?$/i }))

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({
      name: 'baby spinach',
      quantity: 2,
      unit: 'bags',
      location: 'fridge',
      expiresOn: null,
      tags: [],
    }))
    expect(onAdd).toHaveBeenCalledTimes(1)
  })

  test('shows scan failures without saving anything', async () => {
    const onScan = jest.fn().mockRejectedValue(new Error('Scan unavailable'))
    render(<PantryPhotoScan open onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)
    const file = new File(['image'], 'fridge.png', { type: 'image/png' })
    fireEvent.change(screen.getByLabelText('Choose a fridge, freezer, or pantry photo'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan photo' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Scan unavailable'))
  })

  test('supports grocery receipt scanning mode', async () => {
    const onScan = jest.fn().mockResolvedValue([
      { name: 'organic baby spinach', quantity: 5, unit: 'oz', location: 'fridge', confidence: 0.95 },
    ])
    render(<PantryPhotoScan open onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Grocery Receipt' }))
    expect(screen.getByText('Scan a grocery receipt')).toBeInTheDocument()
    const file = new File(['receipt'], 'receipt.jpg', { type: 'image/jpeg' })
    fireEvent.change(screen.getByLabelText('Choose a grocery receipt photo'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan receipt' }))

    await waitFor(() => expect(onScan).toHaveBeenCalledWith(file, 'receipt'))
    expect(await screen.findByDisplayValue('organic baby spinach')).toBeInTheDocument()
  })

  test('removes succeeded items on partial batch failure so retry does not duplicate them', async () => {
    const onScan = jest.fn().mockResolvedValue([
      { name: 'Milk', quantity: 1, unit: 'gallon', location: 'fridge' },
      { name: 'Eggs', quantity: 12, unit: 'count', location: 'fridge' },
    ])
    const onAdd = jest.fn()
      .mockResolvedValueOnce({ id: 1, name: 'Milk' })
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce({ id: 2, name: 'Eggs' })

    render(<PantryPhotoScan open onScan={onScan} onAdd={onAdd} onClose={jest.fn()} />)
    const fileInput = screen.getByLabelText('Choose a fridge, freezer, or pantry photo')
    const file = new File(['img'], 'receipt.jpg', { type: 'image/jpeg' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan photo' }))

    await waitFor(() => expect(screen.getByDisplayValue('Milk')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /^Add \d+ items?$/i }))

    await waitFor(() => expect(screen.getByText('Added 1 of 2 items. Review the remaining 1 item and try again.')).toBeInTheDocument())
    expect(screen.queryByDisplayValue('Milk')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('Eggs')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Add \d+ items?$/i }))
    await waitFor(() => expect(screen.getByText('1 item added to your pantry.')).toBeInTheDocument())
    expect(onAdd).toHaveBeenCalledTimes(3)
  })
})

describe('PantryPhotoScan #718 bulk review and mode-switch guard', () => {
  test('supports Select all / Deselect all, live count CTA, Use by date, and mode-switch confirmation', async () => {
    const user = userEvent.setup()
    const onScan = jest.fn().mockResolvedValue([
      { name: 'milk', quantity: 1, unit: 'gallon', location: 'fridge', confidence: 0.9 },
      { name: 'pasta', quantity: 2, unit: 'boxes', location: 'pantry', confidence: 0.85 },
    ])
    const onAdd = jest.fn().mockResolvedValue({})

    render(<PantryPhotoScan open onScan={onScan} onAdd={onAdd} onClose={jest.fn()} />)
    const fileInput = document.querySelector('input[type="file"]')
    const file = new File(['img'], 'receipt.jpg', { type: 'image/jpeg' })
    await user.upload(fileInput, file)
    await user.click(screen.getByRole('button', { name: /scan photo/i }))

    expect(await screen.findByRole('button', { name: 'Add 2 items' })).toBeInTheDocument()

    // Deselect all -> Add 0 items (disabled)
    await user.click(screen.getByRole('button', { name: 'Deselect all' }))
    expect(screen.getByRole('button', { name: 'Add 0 items' })).toBeDisabled()

    // Select all -> Add 2 items
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByRole('button', { name: 'Add 2 items' })).toBeEnabled()

    // Switching mode with candidates prompts for confirmation
    await user.click(screen.getByRole('button', { name: 'Grocery Receipt' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/discard 2 detected items/i)
    await user.click(screen.getByRole('button', { name: /discard & switch/i }))

    expect(screen.queryByText('Review detected items')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Scan a grocery receipt' })).toBeInTheDocument()
  })
})

describe('PantryPhotoScan coverage for #777 diff', () => {
  test('bulk location, Use by edits, and keep-items mode-switch guard', async () => {
    const user = userEvent.setup()
    const onScan = jest.fn().mockResolvedValue([
      { name: 'milk', quantity: 1, unit: 'gallon', location: 'fridge', confidence: 0.9 },
      { name: 'pasta', quantity: 2, unit: 'boxes', location: 'pantry', confidence: 0.85 },
    ])
    const onAdd = jest.fn().mockResolvedValue({})
    render(<PantryPhotoScan open onScan={onScan} onAdd={onAdd} onClose={jest.fn()} />)

    await user.upload(document.querySelector('input[type="file"]'), new File(['img'], 'fridge.jpg', { type: 'image/jpeg' }))
    await user.click(screen.getByRole('button', { name: /scan photo/i }))
    await screen.findByRole('button', { name: 'Add 2 items' })

    // Bulk "Set all locations" moves every candidate; an empty choice is ignored.
    await user.selectOptions(screen.getByLabelText('Set all locations'), 'freezer')
    const locationSelects = screen.getAllByLabelText('Location')
    expect(locationSelects.every((select) => select.value === 'freezer')).toBe(true)

    // Per-row Use by date flows into onAdd.
    const useByInputs = screen.getAllByLabelText('Use by')
    fireEvent.change(useByInputs[0], { target: { value: '2030-01-02' } })
    await user.click(screen.getByRole('button', { name: 'Add 2 items' }))
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ name: 'milk', expiresOn: '2030-01-02' })))
  })

  test('Keep items cancels a pending mode switch and keeps candidates', async () => {
    const user = userEvent.setup()
    const onScan = jest.fn().mockResolvedValue([
      { name: 'eggs', quantity: 12, unit: 'count', location: 'fridge', confidence: 0.9 },
    ])
    render(<PantryPhotoScan open onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)
    await user.upload(document.querySelector('input[type="file"]'), new File(['img'], 'fridge.jpg', { type: 'image/jpeg' }))
    await user.click(screen.getByRole('button', { name: /scan photo/i }))
    await screen.findByDisplayValue('eggs')

    await user.click(screen.getByRole('button', { name: 'Grocery Receipt' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/discard 1 detected item\b/i)
    await user.click(screen.getByRole('button', { name: 'Keep items' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('eggs')).toBeInTheDocument()
    expect(screen.getByText('Scan a pantry photo')).toBeInTheDocument()
  })

  test('switching back to Fridge / Pantry with no candidates switches immediately', async () => {
    const user = userEvent.setup()
    render(<PantryPhotoScan open onScan={jest.fn()} onAdd={jest.fn()} onClose={jest.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Grocery Receipt' }))
    expect(screen.getByRole('heading', { name: 'Scan a grocery receipt' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Fridge / Pantry' }))
    expect(screen.getByRole('heading', { name: 'Scan a pantry photo' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('PantryPhotoScan reset on close', () => {
  test('clears unsaved results when the scanner is closed and reopened', async () => {
    const onScan = jest.fn().mockResolvedValue([
      { name: 'butter', quantity: 1, unit: 'stick', location: 'fridge', confidence: 0.9 },
    ])
    const { rerender } = render(<PantryPhotoScan open onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)
    fireEvent.change(screen.getByLabelText('Choose a fridge, freezer, or pantry photo'), {
      target: { files: [new File(['img'], 'fridge.jpg', { type: 'image/jpeg' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Scan photo' }))
    await screen.findByDisplayValue('butter')

    rerender(<PantryPhotoScan open={false} onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)
    rerender(<PantryPhotoScan open onScan={onScan} onAdd={jest.fn()} onClose={jest.fn()} />)
    expect(screen.queryByDisplayValue('butter')).not.toBeInTheDocument()
  })
})
