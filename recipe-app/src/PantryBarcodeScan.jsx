import React, { useCallback, useEffect, useRef, useState } from 'react'

const LOCATIONS = ['fridge', 'freezer', 'pantry', 'other']
const LOCATION_LABELS = {
  fridge: 'Fridge',
  freezer: 'Freezer',
  pantry: 'Pantry',
  other: 'Other',
}
const BARCODE_FORMATS = ['upc_a', 'upc_e', 'ean_13', 'ean_8', 'code_128']

export function normalizeBarcodeInput(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s-]+/g, '')
  return /^\d{8,14}$/.test(cleaned) ? cleaned : ''
}

function draftFromProduct(product, fallbackBarcode = '') {
  return {
    barcode: product?.barcode || fallbackBarcode,
    name: product?.name || '',
    brand: product?.brand || '',
    quantity: product?.quantity === null || product?.quantity === undefined ? '' : String(product.quantity),
    unit: product?.unit || '',
    location: LOCATIONS.includes(product?.location) ? product.location : 'pantry',
    expiresOn: '',
    imageUrl: product?.imageUrl || '',
    found: Boolean(product),
  }
}

export default function PantryBarcodeScan({ open, onLookup, onAdd, onClose, onDirtyChange }) {
  const [manualCode, setManualCode] = useState('')
  const [cameraActive, setCameraActive] = useState(false)
  const [lookingUp, setLookingUp] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const [draft, setDraft] = useState(null)
  const [imageError, setImageError] = useState(false)
  const [addedCount, setAddedCount] = useState(0)

  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const intervalRef = useRef(null)
  const zxingControlsRef = useRef(null)
  const busyRef = useRef(false)
  const draftRef = useRef(false)
  const lastScannedRef = useRef('')
  const lastIgnoredRawRef = useRef('')

  const stopCamera = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current)
      intervalRef.current = null
    }
    if (zxingControlsRef.current) {
      try { zxingControlsRef.current.stop() } catch { /* ignore cleanup errors */ }
      zxingControlsRef.current = null
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try { track.stop() } catch { /* ignore cleanup errors */ }
      })
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    setCameraActive(false)
  }, [])

  useEffect(() => {
    if (!open) {
      stopCamera()
      setManualCode('')
      setLookingUp(false)
      setSaving(false)
      setStatus('')
      setDraft(null)
      setAddedCount(0)
      busyRef.current = false
      draftRef.current = false
      lastScannedRef.current = ''
      lastIgnoredRawRef.current = ''
      setImageError(false)
    }
  }, [open, stopCamera])

  useEffect(() => stopCamera, [stopCamera])

  useEffect(() => {
    draftRef.current = Boolean(draft)
    setImageError(false)
    onDirtyChange?.(Boolean(draft))
  }, [draft, onDirtyChange])

  const performLookup = useCallback(async (rawCode) => {
    const code = normalizeBarcodeInput(rawCode)
    if (!code) {
      setStatus('Enter an 8 to 14 digit UPC or EAN barcode.')
      return
    }
    if (busyRef.current) return
    busyRef.current = true
    lastScannedRef.current = code
    setLookingUp(true)
    setStatus(`Looking up barcode ${code}…`)
    try {
      const product = await onLookup(code)
      if (product) {
        setDraft(draftFromProduct(product, code))
        setStatus(`Found ${product.name}. Review details and add to your pantry.`)
      } else {
        setDraft(draftFromProduct(null, code))
        setStatus(`No product found for ${code}. Enter the item name below to add it anyway.`)
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Barcode lookup failed. Try again or add manually.')
    } finally {
      setLookingUp(false)
      busyRef.current = false
    }
  }, [onLookup])

  const handleDetectedCode = useCallback((rawValue) => {
    if (busyRef.current || draftRef.current) return
    const raw = String(rawValue || '').trim()
    const code = normalizeBarcodeInput(raw)
    if (!code) {
      if (raw && raw !== lastIgnoredRawRef.current) {
        lastIgnoredRawRef.current = raw
        setStatus('Detected a non-UPC/EAN barcode. Point at an 8 to 14 digit product barcode.')
      }
      return
    }
    if (code === lastScannedRef.current) return
    lastIgnoredRawRef.current = ''
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(60) } catch { /* ignore vibration errors */ }
    }
    setManualCode(code)
    void performLookup(code)
  }, [performLookup])

  async function startCamera() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setStatus('Camera access is not available in this browser. Type a barcode below instead.')
      return
    }
    stopCamera()
    lastScannedRef.current = ''
    setStatus('Starting camera…')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      })
      streamRef.current = stream
      setCameraActive(true)
      setStatus('Point your camera at a grocery barcode.')
    } catch (error) {
      stopCamera()
      const denied = error && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')
      setStatus(denied
        ? 'Camera permission was denied. Allow camera access or type a barcode below.'
        : 'Could not start the camera. Type a barcode below instead.')
    }
  }

  useEffect(() => {
    if (!cameraActive || !streamRef.current || !videoRef.current) return undefined
    let cancelled = false
    const videoEl = videoRef.current
    const stream = streamRef.current
    videoEl.srcObject = stream
    Promise.resolve(videoEl.play()).catch(() => { /* autoplay may already be running */ })

    if (typeof window !== 'undefined' && typeof window.BarcodeDetector === 'function') {
      const detector = new window.BarcodeDetector({ formats: BARCODE_FORMATS })
      intervalRef.current = setInterval(async () => {
        if (cancelled || !videoRef.current || videoRef.current.readyState < 2 || busyRef.current || draftRef.current) return
        try {
          const barcodes = await detector.detect(videoRef.current)
          if (Array.isArray(barcodes) && barcodes.length > 0 && barcodes[0]?.rawValue) {
            handleDetectedCode(barcodes[0].rawValue)
          }
        } catch {
          // Ignore transient frame detection errors while camera focuses
        }
      }, 250)
    } else {
      import('@zxing/browser')
        .then(async ({ BrowserMultiFormatReader }) => {
          if (cancelled || !streamRef.current || !videoRef.current) return
          const reader = new BrowserMultiFormatReader()
          const controls = await reader.decodeFromStream(streamRef.current, videoRef.current, (result) => {
            if (result && !cancelled) {
              const text = typeof result.getText === 'function' ? result.getText() : String(result.text || '')
              if (text) handleDetectedCode(text)
            }
          })
          if (cancelled) {
            try { controls.stop() } catch { /* ignore cleanup errors */ }
          } else {
            zxingControlsRef.current = controls
          }
        })
        .catch(() => {
          if (!cancelled) {
            setStatus('Live barcode decoding could not load in this browser. Type a barcode below instead.')
          }
        })
    }

    return () => {
      cancelled = true
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
      if (zxingControlsRef.current) {
        try { zxingControlsRef.current.stop() } catch { /* ignore cleanup errors */ }
        zxingControlsRef.current = null
      }
    }
  }, [cameraActive, handleDetectedCode])

  async function handleManualSubmit(event) {
    event.preventDefault()
    lastScannedRef.current = ''
    await performLookup(manualCode)
  }

  function updateDraft(field, value) {
    setDraft((current) => (current ? { ...current, [field]: value } : current))
  }

  async function handleAddDraft(event) {
    event.preventDefault()
    if (!draft) return
    const name = draft.name.trim()
    if (!name) {
      setStatus('Enter an ingredient name before adding.')
      return
    }
    setSaving(true)
    setStatus(`Adding ${name}…`)
    try {
      await onAdd({
        name,
        quantity: draft.quantity === '' ? null : Number(draft.quantity),
        unit: draft.unit.trim() || null,
        location: draft.location,
        expiresOn: draft.expiresOn || null,
        tags: [],
      })
      setAddedCount((count) => count + 1)
      setDraft(null)
      setManualCode('')
      lastScannedRef.current = ''
      setStatus(cameraActive
        ? `${name} added to your pantry. Point at the next barcode to keep scanning.`
        : `${name} added to your pantry.`)
    } catch {
      setStatus('Could not add that item. Try again.')
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  const working = lookingUp || saving

  return (
    <section className="pantry-scan pantry-barcode" aria-labelledby="pantry-barcode-title">
      <div className="pantry-scan-heading">
        <div>
          <h3 id="pantry-barcode-title">Scan a barcode</h3>
          <p>Scan UPC/EAN codes with your camera or type the numbers to pull product details automatically.</p>
        </div>
        <button type="button" className="pantry-form-cancel" onClick={() => { stopCamera(); onClose() }} disabled={saving}>
          Close barcode
        </button>
      </div>

      <div className="pantry-scan-actions">
        {cameraActive ? (
          <button type="button" className="pantry-form-cancel" onClick={stopCamera} disabled={saving}>
            Stop camera
          </button>
        ) : (
          <button type="button" className="pantry-leftovers" onClick={startCamera} disabled={working}>
            Start camera scanner
          </button>
        )}
        {addedCount > 0 && (
          <span className="pantry-barcode-count" aria-live="polite">
            {addedCount} item{addedCount === 1 ? '' : 's'} added this session
          </span>
        )}
      </div>

      {cameraActive && (
        <div className="pantry-barcode-viewfinder">
          <video ref={videoRef} className="pantry-barcode-video" playsInline muted autoPlay />
          <div className="pantry-barcode-reticle" aria-hidden="true" />
        </div>
      )}

      <form className="pantry-barcode-manual" onSubmit={handleManualSubmit}>
        <label className="pantry-field pantry-barcode-input">
          Barcode number
          <input
            type="text"
            inputMode="numeric"
            value={manualCode}
            onChange={(event) => setManualCode(event.target.value)}
            placeholder="e.g. 0076808280098"
            maxLength={20}
            disabled={working}
          />
        </label>
        <button type="submit" className="pantry-leftovers" disabled={working || !manualCode.trim()}>
          {lookingUp ? 'Looking up…' : 'Look up'}
        </button>
      </form>

      {status && <p className="pantry-status" role="status">{status}</p>}

      {draft && (
        <form className="pantry-barcode-card" onSubmit={handleAddDraft}>
          <div className="pantry-barcode-product">
            {draft.imageUrl && !imageError && (
              <img
                className="pantry-barcode-thumb"
                src={draft.imageUrl}
                alt={draft.name || 'Scanned product'}
                onError={() => setImageError(true)}
              />
            )}
            <div className="pantry-barcode-meta">
              <strong>{draft.found ? 'Matched product' : 'Manual entry'}</strong>
              <span>
                {draft.brand ? `${draft.brand} · ` : ''}Barcode {draft.barcode}
              </span>
            </div>
          </div>

          <div className="pantry-scan-fields">
            <label className="pantry-field">
              Ingredient
              <input
                type="text"
                value={draft.name}
                onChange={(event) => updateDraft('name', event.target.value)}
                placeholder="e.g. Penne pasta"
                maxLength={200}
                disabled={saving}
              />
            </label>
            <label className="pantry-field">
              Quantity
              <input
                type="number"
                min="0"
                step="any"
                value={draft.quantity}
                onChange={(event) => updateDraft('quantity', event.target.value)}
                disabled={saving}
              />
            </label>
            <label className="pantry-field">
              Unit
              <input
                type="text"
                value={draft.unit}
                onChange={(event) => updateDraft('unit', event.target.value)}
                maxLength={40}
                disabled={saving}
              />
            </label>
            <label className="pantry-field">
              Location
              <select
                value={draft.location}
                onChange={(event) => updateDraft('location', event.target.value)}
                disabled={saving}
              >
                {LOCATIONS.map((location) => (
                  <option key={location} value={location}>{LOCATION_LABELS[location]}</option>
                ))}
              </select>
            </label>
          </div>

          <label className="pantry-field">
            Use by
            <input
              type="date"
              value={draft.expiresOn}
              onChange={(event) => updateDraft('expiresOn', event.target.value)}
              disabled={saving}
            />
          </label>

          <div className="pantry-scan-actions">
            <button type="submit" className="pantry-primary" disabled={saving}>
              {saving ? 'Adding…' : 'Add to pantry'}
            </button>
            <button
              type="button"
              className="pantry-form-cancel"
              onClick={() => { setDraft(null); lastScannedRef.current = '' }}
              disabled={saving}
            >
              Dismiss
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
