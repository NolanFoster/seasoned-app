import React, { useEffect, useState } from 'react'

const MAX_PHOTO_BYTES = 10 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const LOCATIONS = ['fridge', 'freezer', 'pantry', 'other']
const LOCATION_LABELS = {
  fridge: 'Fridge',
  freezer: 'Freezer',
  pantry: 'Pantry',
  other: 'Other',
}

export function validatePantryPhotoFile(file) {
  if (!file) return 'Choose a pantry photo first.'
  if (!file.size) return 'The pantry photo is empty.'
  if (file.size > MAX_PHOTO_BYTES) return 'Pantry photos must be 10 MB or smaller.'
  if (!IMAGE_TYPES.has(String(file.type || '').toLowerCase())) return 'Use a JPG, PNG, or WebP pantry photo.'
  return ''
}

function normalizedCandidate(item, index) {
  return {
    id: `${item.name || 'item'}-${index}`,
    name: String(item.name || '').trim(),
    quantity: item.quantity === null || item.quantity === undefined ? '' : item.quantity,
    unit: item.unit || '',
    location: LOCATIONS.includes(item.location) ? item.location : 'pantry',
    expiresOn: '',
    confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : 0.5,
    selected: true,
  }
}

export default function PantryPhotoScan({ open, onScan, onAdd, onClose, onDirtyChange }) {
  const [mode, setMode] = useState('photo')
  const [file, setFile] = useState(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [candidates, setCandidates] = useState([])
  const [status, setStatus] = useState('')
  const [working, setWorking] = useState(false)
  const [pendingModeSwitch, setPendingModeSwitch] = useState(null)

  useEffect(() => {
    if (!open) {
      setMode('photo')
      setFile(null)
      setCandidates([])
      setStatus('')
      setWorking(false)
      setPreviewUrl('')
      setPendingModeSwitch(null)
    }
  }, [open])

  useEffect(() => {
    onDirtyChange?.(candidates.length > 0)
  }, [candidates.length, onDirtyChange])

  useEffect(() => () => {
    if (previewUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(previewUrl)
  }, [previewUrl])

  if (!open) return null

  function selectFile(event) {
    const nextFile = event.target.files?.[0] || null
    const error = validatePantryPhotoFile(nextFile)
    setStatus(error)
    setCandidates([])
    if (error) {
      setFile(null)
      setPreviewUrl('')
      return
    }
    setFile(nextFile)
    setPreviewUrl(typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(nextFile) : '')
  }

  async function scan() {
    const error = validatePantryPhotoFile(file)
    if (error) {
      setStatus(error)
      return
    }
    setWorking(true)
    setStatus(mode === 'receipt' ? 'Reading items from this receipt…' : 'Scanning this photo…')
    try {
      const result = await onScan(file, mode)
      const nextCandidates = (Array.isArray(result) ? result : [])
        .map(normalizedCandidate)
        .filter((item) => item.name)
      setCandidates(nextCandidates)
      setStatus(nextCandidates.length
        ? 'Review each estimate before adding it to your pantry.'
        : mode === 'receipt'
          ? 'No food items were detected on that receipt. Try a flatter, well-lit photo.'
          : 'No food items were detected. Try a clearer photo.')
    } catch (scanError) {
      setStatus(scanError instanceof Error ? scanError.message : 'Could not scan that photo. Try another image.')
    } finally {
      setWorking(false)
    }
  }

  function updateCandidate(index, field, value) {
    setCandidates((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: value } : item))
  }

  async function addSelected() {
    const selectedIndices = candidates
      .map((item, index) => (item.selected && item.name.trim() ? index : -1))
      .filter((index) => index !== -1)
    if (!selectedIndices.length) {
      setStatus('Select at least one detected item to add.')
      return
    }
    setWorking(true)
    setStatus('Adding selected items…')
    const succeededIndices = new Set()
    let failedCount = 0
    try {
      for (const index of selectedIndices) {
        const item = candidates[index]
        try {
          await onAdd({
            name: item.name.trim(),
            quantity: item.quantity === '' ? null : Number(item.quantity),
            unit: item.unit.trim() || null,
            location: item.location,
            expiresOn: item.expiresOn || null,
            tags: [],
          })
          succeededIndices.add(index)
        } catch {
          failedCount += 1
        }
      }
      if (failedCount === 0) {
        setStatus(`${succeededIndices.size} item${succeededIndices.size === 1 ? '' : 's'} added to your pantry.`)
        setCandidates([])
        setFile(null)
        setPreviewUrl('')
      } else {
        setCandidates((current) => current.filter((_, index) => !succeededIndices.has(index)))
        if (succeededIndices.size > 0) {
          setStatus(`Added ${succeededIndices.size} of ${selectedIndices.length} items. Review the remaining ${failedCount} item${failedCount === 1 ? '' : 's'} and try again.`)
        } else {
          setStatus('Could not add selected items. Review the list and try again.')
        }
      }
    } finally {
      setWorking(false)
    }
  }

  const selectedCount = candidates.filter((item) => item.selected && item.name.trim()).length
  const allSelected = candidates.length > 0 && candidates.every((item) => item.selected)

  function applyModeSwitch(nextMode) {
    setMode(nextMode)
    setFile(null)
    setPreviewUrl('')
    setCandidates([])
    setStatus('')
    setPendingModeSwitch(null)
  }

  function requestModeSwitch(nextMode) {
    if (nextMode === mode) return
    if (candidates.length > 0) {
      setPendingModeSwitch(nextMode)
      return
    }
    applyModeSwitch(nextMode)
  }

  function toggleSelectAll() {
    const nextSelected = !allSelected
    setCandidates((current) => current.map((item) => ({ ...item, selected: nextSelected })))
  }

  function setAllLocations(nextLocation) {
    if (!nextLocation) return
    setCandidates((current) => current.map((item) => ({ ...item, location: nextLocation })))
  }

  return (
    <section className="pantry-scan" aria-labelledby="pantry-scan-title">
      <div className="pantry-scan-heading">
        <div>
          <h3 id="pantry-scan-title">{mode === 'receipt' ? 'Scan a grocery receipt' : 'Scan a pantry photo'}</h3>
          <p>
            {mode === 'receipt'
              ? 'Snap a photo of your grocery receipt to add your haul in one go. Photos are processed ephemerally and are not saved.'
              : 'We’ll suggest visible ingredients and quantities. Photos are processed ephemerally and are not saved.'}
          </p>
        </div>
        <button type="button" className="pantry-form-cancel" onClick={onClose} disabled={working}>Close scan</button>
      </div>

      <div className="pantry-scan-modes" role="group" aria-label="Photo scan mode">
        <button
          type="button"
          className={`pantry-scan-mode${mode === 'photo' ? ' pantry-scan-mode--active' : ''}`}
          aria-pressed={mode === 'photo'}
          disabled={working}
          onClick={() => requestModeSwitch('photo')}
        >
          Fridge / Pantry
        </button>
        <button
          type="button"
          className={`pantry-scan-mode${mode === 'receipt' ? ' pantry-scan-mode--active' : ''}`}
          aria-pressed={mode === 'receipt'}
          disabled={working}
          onClick={() => requestModeSwitch('receipt')}
        >
          Grocery Receipt
        </button>
      </div>

      {pendingModeSwitch && (
        <div className="pantry-scan-confirm" role="alert">
          <span>Switch scan mode and discard {candidates.length} detected item{candidates.length === 1 ? '' : 's'}?</span>
          <div className="pantry-scan-actions">
            <button type="button" className="pantry-primary" onClick={() => applyModeSwitch(pendingModeSwitch)}>
              Discard &amp; switch
            </button>
            <button type="button" className="pantry-form-cancel" onClick={() => setPendingModeSwitch(null)}>
              Keep items
            </button>
          </div>
        </div>
      )}

      <label className="pantry-scan-upload">
        <span>{mode === 'receipt' ? 'Choose a grocery receipt photo' : 'Choose a fridge, freezer, or pantry photo'}</span>
        <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={selectFile} disabled={working} />
      </label>
      {previewUrl && <img className="pantry-scan-preview" src={previewUrl} alt={mode === 'receipt' ? 'Selected grocery receipt preview' : 'Selected pantry photo preview'} />}
      {file && <p className="pantry-scan-file">{file.name} · {Math.ceil(file.size / 1024)} KB</p>}
      {status && <p className="pantry-status" role="status">{status}</p>}

      <div className="pantry-scan-actions">
        <button type="button" className="pantry-leftovers" onClick={scan} disabled={!file || working}>
          {working ? 'Working…' : mode === 'receipt' ? 'Scan receipt' : 'Scan photo'}
        </button>
        {candidates.length > 0 && (
          <button type="button" className="pantry-primary" onClick={addSelected} disabled={working || selectedCount === 0}>
            Add {selectedCount} item{selectedCount === 1 ? '' : 's'}
          </button>
        )}
      </div>

      {candidates.length > 0 && (
        <div className="pantry-scan-results">
          <div className="pantry-scan-results-header">
            <h4>Review detected items</h4>
            <div className="pantry-scan-bulk-controls">
              <button type="button" className="pantry-form-cancel" onClick={toggleSelectAll} disabled={working}>
                {allSelected ? 'Deselect all' : 'Select all'}
              </button>
              <label className="pantry-field pantry-scan-bulk-location">
                Set all locations
                <select defaultValue="" onChange={(event) => { setAllLocations(event.target.value); event.target.value = '' }} disabled={working}>
                  <option value="" disabled>Choose…</option>
                  {LOCATIONS.map((location) => <option key={location} value={location}>{LOCATION_LABELS[location]}</option>)}
                </select>
              </label>
            </div>
          </div>
          <p className="pantry-help">Every result is an estimate. Confirm names, quantities, and locations before saving.</p>
          <ul>
            {candidates.map((item, index) => (
              <li key={item.id} className="pantry-scan-result">
                <label className="pantry-scan-check">
                  <input type="checkbox" checked={item.selected} onChange={(event) => updateCandidate(index, 'selected', event.target.checked)} />
                  <span>Include</span>
                </label>
                <div className="pantry-scan-fields">
                  <label className="pantry-field">Ingredient
                    <input type="text" value={item.name} onChange={(event) => updateCandidate(index, 'name', event.target.value)} maxLength={200} />
                  </label>
                  <label className="pantry-field">Quantity
                    <input type="number" min="0" step="any" value={item.quantity} onChange={(event) => updateCandidate(index, 'quantity', event.target.value)} />
                  </label>
                  <label className="pantry-field">Unit
                    <input type="text" value={item.unit} onChange={(event) => updateCandidate(index, 'unit', event.target.value)} maxLength={40} />
                  </label>
                  <label className="pantry-field">Location
                    <select value={item.location} onChange={(event) => updateCandidate(index, 'location', event.target.value)}>
                      {LOCATIONS.map((location) => <option key={location} value={location}>{LOCATION_LABELS[location]}</option>)}
                    </select>
                  </label>
                  <label className="pantry-field">Use by
                    <input type="date" value={item.expiresOn} onChange={(event) => updateCandidate(index, 'expiresOn', event.target.value)} />
                  </label>
                </div>
                <span className="pantry-scan-confidence">Estimate confidence: {Math.round(Math.max(0, Math.min(1, item.confidence)) * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
