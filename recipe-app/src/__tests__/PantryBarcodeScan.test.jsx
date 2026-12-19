import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import PantryBarcodeScan, { normalizeBarcodeInput } from '../PantryBarcodeScan.jsx'

describe('normalizeBarcodeInput', () => {
  test('strips spaces/dashes and requires 8 to 14 digits', () => {
    expect(normalizeBarcodeInput(' 0076-8082-80098 ')).toBe('0076808280098')
    expect(normalizeBarcodeInput('12345678')).toBe('12345678')
    expect(normalizeBarcodeInput('12345')).toBe('')
    expect(normalizeBarcodeInput('abc12345678')).toBe('')
  })
})

describe('PantryBarcodeScan', () => {
  const originalMediaDevices = navigator.mediaDevices
  const originalBarcodeDetector = window.BarcodeDetector

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    })
    window.BarcodeDetector = originalBarcodeDetector
    jest.restoreAllMocks()
  })

  test('looks up a manual barcode, allows editing, and adds to pantry', async () => {
    const onLookup = jest.fn().mockResolvedValue({
      barcode: '0076808280098',
      name: 'Penne Rigate',
      brand: 'Barilla',
      quantity: 454,
      unit: 'g',
      location: 'pantry',
      imageUrl: 'https://images.openfoodfacts.org/penne.jpg',
    })
    const onAdd = jest.fn().mockResolvedValue(undefined)

    render(<PantryBarcodeScan open onLookup={onLookup} onAdd={onAdd} onClose={jest.fn()} />)

    fireEvent.change(screen.getByLabelText('Barcode number'), { target: { value: '0076-8082-80098' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }))

    await waitFor(() => expect(onLookup).toHaveBeenCalledWith('0076808280098'))
    expect(await screen.findByDisplayValue('Penne Rigate')).toBeInTheDocument()
    expect(screen.getByText('Barilla · Barcode 0076808280098')).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('Penne Rigate'), { target: { value: 'Barilla Penne' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({
      name: 'Barilla Penne',
      quantity: 454,
      unit: 'g',
      location: 'pantry',
      expiresOn: null,
      tags: [],
    }))
    expect(await screen.findByText('1 item added this session')).toBeInTheDocument()
  })

  test('opens manual fallback entry when a barcode is not found', async () => {
    const onLookup = jest.fn().mockResolvedValue(null)
    const onAdd = jest.fn().mockResolvedValue(undefined)

    render(<PantryBarcodeScan open onLookup={onLookup} onAdd={onAdd} onClose={jest.fn()} />)

    fireEvent.change(screen.getByLabelText('Barcode number'), { target: { value: '00000000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }))

    expect(await screen.findByText(/No product found for 00000000/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'Local salsa' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ name: 'Local salsa' })))
  })

  test('reports lookup errors and missing camera cleanly', async () => {
    const onLookup = jest.fn().mockRejectedValue(new Error('Barcode lookup unavailable'))
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })

    render(<PantryBarcodeScan open onLookup={onLookup} onAdd={jest.fn()} onClose={jest.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start camera scanner' }))
    expect(screen.getByRole('status')).toHaveTextContent('Camera access is not available')

    fireEvent.change(screen.getByLabelText('Barcode number'), { target: { value: '0076808280098' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Barcode lookup unavailable'))
  })

  test('scans via native BarcodeDetector and stops camera tracks on close', async () => {
    jest.useFakeTimers()
    const stopTrack = jest.fn()
    const mockStream = { getTracks: () => [{ stop: stopTrack }] }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: jest.fn().mockResolvedValue(mockStream) },
    })
    const detect = jest.fn().mockResolvedValue([{ rawValue: '0742365001502' }])
    window.BarcodeDetector = jest.fn().mockImplementation(() => ({ detect }))

    const playSpy = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const onLookup = jest.fn().mockResolvedValue({
      barcode: '0742365001502',
      name: 'Whole Milk',
      brand: 'Horizon',
      quantity: 64,
      unit: 'fl oz',
      location: 'fridge',
    })
    const onClose = jest.fn()

    render(<PantryBarcodeScan open onLookup={onLookup} onAdd={jest.fn()} onClose={onClose} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start camera scanner' }))
      await Promise.resolve()
      jest.advanceTimersByTime(10)
      await Promise.resolve()
    })

    const video = document.querySelector('video')
    expect(video).toBeInTheDocument()
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })

    await act(async () => {
      jest.advanceTimersByTime(300)
      await Promise.resolve()
    })

    expect(onLookup).toHaveBeenCalledWith('0742365001502')

    fireEvent.click(screen.getByRole('button', { name: 'Close barcode' }))
    expect(stopTrack).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()

    playSpy.mockRestore()
    jest.useRealTimers()
  })
  test('uses Auto (from name) for manual barcode fallback and normalizes unit casing', async () => {
    const onLookup = jest.fn().mockResolvedValue(null)
    const onAdd = jest.fn().mockResolvedValue(undefined)

    render(<PantryBarcodeScan open onLookup={onLookup} onAdd={onAdd} onClose={jest.fn()} />)
    fireEvent.change(screen.getByLabelText('Barcode number'), { target: { value: '00000000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }))

    expect(await screen.findByLabelText('Location')).toHaveValue('auto')
    fireEvent.change(screen.getByLabelText('Ingredient'), { target: { value: 'VANILLA ICE CREAM' } })
    fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'Box' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to pantry' }))

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({
      name: 'Vanilla Ice Cream',
      quantity: null,
      unit: 'box',
      expiresOn: null,
      tags: [],
    }))
  })
})
