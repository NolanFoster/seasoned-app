import userEvent from '@testing-library/user-event'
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
})

describe('PantryBarcodeScan #718 regressions', () => {
  test('does not overwrite an open draft when another barcode is detected, and hides broken thumbnails', async () => {
    const user = userEvent.setup()
    const onLookup = jest.fn()
      .mockResolvedValueOnce({
        barcode: '0076808280098',
        name: 'Penne pasta',
        brand: 'Barilla',
        quantity: 16,
        unit: 'oz',
        location: 'pantry',
        imageUrl: 'https://example.com/broken.jpg',
      })
      .mockResolvedValueOnce({
        barcode: '0011111111111',
        name: 'Other item',
        brand: 'Other',
        quantity: 1,
        unit: 'can',
        location: 'pantry',
        imageUrl: '',
      })

    let detectCall = 0
    const origDetector = window.BarcodeDetector
    const origMedia = navigator.mediaDevices
    window.BarcodeDetector = class {
      async detect() {
        detectCall += 1
        if (detectCall === 1) return [{ rawValue: '0076808280098' }]
        return [{ rawValue: '0011111111111' }]
      }
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: jest.fn().mockResolvedValue({
          getTracks: () => [{ stop: jest.fn() }],
        }),
      },
    })

    try {
      render(<PantryBarcodeScan open onLookup={onLookup} onAdd={jest.fn()} onClose={jest.fn()} />)
      await user.click(screen.getByRole('button', { name: /start camera scanner/i }))

      const video = document.querySelector('video')
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })
      video.play = jest.fn().mockResolvedValue()

      await waitFor(() => expect(screen.getByDisplayValue('Penne pasta')).toBeInTheDocument(), { timeout: 2000 })

      // Broken thumbnail hides on error
      const img = screen.getByRole('img', { name: 'Penne pasta' })
      fireEvent.error(img)
      expect(screen.queryByRole('img', { name: 'Penne pasta' })).not.toBeInTheDocument()

      // Wait another tick to ensure second barcode is not looked up while draft is open
      await new Promise((r) => setTimeout(r, 350))
      expect(onLookup).toHaveBeenCalledTimes(1)
      expect(screen.getByDisplayValue('Penne pasta')).toBeInTheDocument()
    } finally {
      window.BarcodeDetector = origDetector
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia })
    }
  })

  test('surfaces status feedback when a non-UPC/EAN barcode is detected', async () => {
    const user = userEvent.setup()
    const origDetector = window.BarcodeDetector
    const origMedia = navigator.mediaDevices
    window.BarcodeDetector = class {
      async detect() {
        return [{ rawValue: 'LOT-ABC-123456789' }]
      }
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: jest.fn().mockResolvedValue({
          getTracks: () => [{ stop: jest.fn() }],
        }),
      },
    })

    try {
      render(<PantryBarcodeScan open onLookup={jest.fn()} onAdd={jest.fn()} onClose={jest.fn()} />)
      await user.click(screen.getByRole('button', { name: /start camera scanner/i }))
      const video = document.querySelector('video')
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })
      video.play = jest.fn().mockResolvedValue()

      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/non-UPC\/EAN/i), { timeout: 2000 })
    } finally {
      window.BarcodeDetector = origDetector
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia })
    }
  })
})

describe('PantryBarcodeScan coverage for #777 diff', () => {
  test('hides a broken product thumbnail and resets state when closed', async () => {
    const onLookup = jest.fn().mockResolvedValue({
      barcode: '0076808280098',
      name: 'Penne Rigate',
      brand: 'Barilla',
      quantity: 454,
      unit: 'g',
      location: 'pantry',
      imageUrl: 'https://images.openfoodfacts.org/broken.jpg',
    })
    const { container, rerender } = render(
      <PantryBarcodeScan open onLookup={onLookup} onAdd={jest.fn()} onClose={jest.fn()} />
    )

    fireEvent.change(screen.getByLabelText('Barcode number'), { target: { value: '0076808280098' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }))
    await screen.findByDisplayValue('Penne Rigate')

    const thumb = container.querySelector('img.pantry-barcode-thumb')
    expect(thumb).toBeInTheDocument()
    fireEvent.error(thumb)
    expect(container.querySelector('img.pantry-barcode-thumb')).not.toBeInTheDocument()

    // Closing the scanner clears the draft and its refs/flags.
    rerender(<PantryBarcodeScan open={false} onLookup={onLookup} onAdd={jest.fn()} onClose={jest.fn()} />)
    rerender(<PantryBarcodeScan open onLookup={onLookup} onAdd={jest.fn()} onClose={jest.fn()} />)
    expect(screen.queryByDisplayValue('Penne Rigate')).not.toBeInTheDocument()
  })
})
