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
    fireEvent.click(screen.getByRole('button', { name: 'Add selected items' }))

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({
      name: 'baby spinach',
      quantity: 2,
      unit: 'bag',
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
  test('normalizes receipt candidates and upgrades fallback locations while allowing user overrides', async () => {
    const onScan = jest.fn().mockResolvedValue([
      { name: 'EL PATO SCE CHILI', quantity: 2, unit: 'Cans', location: 'other', confidence: 0.9 },
      { name: 'VANILLA ICE CREAM', quantity: 1, unit: 'Pint', location: 'auto', confidence: 0.92 },
    ])
    const onAdd = jest.fn().mockResolvedValue(undefined)
    render(<PantryPhotoScan open onScan={onScan} onAdd={onAdd} onClose={jest.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Grocery Receipt' }))
    const file = new File(['receipt'], 'receipt.jpg', { type: 'image/jpeg' })
    fireEvent.change(screen.getByLabelText('Choose a grocery receipt photo'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan receipt' }))

    expect(await screen.findByDisplayValue('El Pato Sauce Chili')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Vanilla Ice Cream')).toBeInTheDocument()
    const selects = screen.getAllByLabelText('Location')
    expect(selects[0]).toHaveValue('pantry')
    expect(selects[1]).toHaveValue('freezer')

    // User can still explicitly override location to "other"
    fireEvent.change(selects[0], { target: { value: 'other' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add selected items' }))

    await waitFor(() => expect(onAdd).toHaveBeenNthCalledWith(1, expect.objectContaining({
      name: 'El Pato Sauce Chili',
      unit: 'can',
      location: 'other',
    })))
    expect(onAdd).toHaveBeenNthCalledWith(2, expect.objectContaining({
      name: 'Vanilla Ice Cream',
      unit: 'pint',
      location: 'freezer',
    }))
  })
})
