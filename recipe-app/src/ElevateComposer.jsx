import React, { useEffect, useRef, useState } from 'react'

export const ELEVATION_STYLES = [
  {
    id: 'chef_polish',
    label: "Chef's Polish",
    summary: 'Flavor Bible balance + refined technique in roughly the same cook time.',
  },
  {
    id: 'faster_smarter',
    label: 'Faster & Smarter',
    summary: 'Time-saving methods like 60-min Instant Pot broth, air fryer & gelatin pan sauces.',
  },
  {
    id: 'modern_precision',
    label: 'Modern Precision',
    summary: 'Food science & precision gear — sous-vide, reverse sear, emulsions & temp targets.',
  },
  {
    id: 'restaurant_depth',
    label: 'Restaurant Project',
    summary: 'Weekend-level craft: dry brining, roasted-bone stocks, Dutch oven & layered finishes.',
  },
]

export const ELEVATE_EQUIPMENT_OPTIONS = [
  ['stovetop', 'Stovetop'],
  ['oven', 'Oven'],
  ['instant_pot', 'Instant Pot'],
  ['air_fryer', 'Air fryer'],
  ['cast_iron', 'Cast iron'],
  ['dutch_oven', 'Dutch oven'],
  ['sous_vide', 'Sous vide'],
  ['instant_read_thermometer', 'Thermometer'],
  ['grill', 'Grill'],
  ['slow_cooker', 'Slow cooker'],
  ['blender', 'Blender'],
]

function initialEquipment(profile) {
  const fromProfile = Array.isArray(profile?.equipment) ? profile.equipment.filter(Boolean) : []
  return fromProfile.length > 0 ? [...fromProfile] : ['stovetop', 'oven']
}

function toggleValue(values, value) {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value]
}

export default function ElevateComposer({
  open,
  recipe,
  profile,
  pantryCount = 0,
  busy = false,
  onClose,
  onElevate,
}) {
  const [style, setStyle] = useState('chef_polish')
  const [equipment, setEquipment] = useState(() => initialEquipment(profile))
  const [focus, setFocus] = useState('')
  const firstActionRef = useRef(null)

  useEffect(() => {
    if (!open) return
    setStyle('chef_polish')
    setEquipment(initialEquipment(profile))
    setFocus('')
    const focusFirst = () => firstActionRef.current?.focus()
    if (typeof window !== 'undefined' && window.requestAnimationFrame) {
      window.requestAnimationFrame(focusFirst)
    } else {
      focusFirst()
    }
  }, [open, profile, recipe])

  useEffect(() => {
    if (!open) return undefined
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  if (!open || !recipe) return null

  function handleSubmit(event) {
    event.preventDefault()
    onElevate({
      elevationStyle: style,
      equipment,
      elevationFocus: focus.trim(),
    })
  }

  return (
    <div
      className="generation-composer-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="generation-composer-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="elevate-composer-title"
      >
        <div className="generation-composer-header">
          <div>
            <p className="generation-composer-eyebrow">Culinary Elevation</p>
            <h2 id="elevate-composer-title">Elevate {recipe.name}</h2>
            <p>Upgrade this recipe with targeted flavor pairings, culinary-school technique, and your kitchen gear.</p>
          </div>
          <button
            type="button"
            className="generation-composer-close"
            aria-label="Close culinary elevation"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {(profile?.hard_allergens?.length > 0 || pantryCount > 0) && (
          <div className="generation-composer-profile" role="status">
            {pantryCount > 0 && (
              <span>
                Pantry-aware: prioritizes flavor boosters already in your pantry ({pantryCount} item{pantryCount === 1 ? '' : 's'}).
              </span>
            )}
            {profile?.hard_allergens?.length > 0 && (
              <span className="generation-composer-safety">
                Hard allergens protected: {profile.hard_allergens.join(', ')}
              </span>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <fieldset>
            <legend>Elevation style</legend>
            <div className="elevate-style-grid" role="group" aria-label="Elevation style">
              {ELEVATION_STYLES.map((option, index) => {
                const active = style === option.id
                return (
                  <button
                    key={option.id}
                    ref={index === 0 ? firstActionRef : undefined}
                    type="button"
                    className={`elevate-style-card${active ? ' elevate-style-card--active' : ''}`}
                    aria-pressed={active}
                    onClick={() => setStyle(option.id)}
                  >
                    <strong>{option.label}</strong>
                    <span>{option.summary}</span>
                  </button>
                )
              })}
            </div>
          </fieldset>

          <fieldset>
            <legend>Kitchen equipment to use</legend>
            <div className="generation-composer-options">
              {ELEVATE_EQUIPMENT_OPTIONS.map(([value, label]) => (
                <label key={value} className="generation-composer-check">
                  <input
                    type="checkbox"
                    checked={equipment.includes(value)}
                    onChange={() => setEquipment((current) => toggleValue(current, value))}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          <label className="generation-composer-field">
            Optional focus
            <input
              type="text"
              value={focus}
              onChange={(event) => setFocus(event.target.value)}
              placeholder="e.g. 60-min Instant Pot broth, brighter finish, crispier crust…"
              maxLength={300}
            />
          </label>

          <p className="generation-composer-disclaimer">
            Elevates your current recipe directly and shows every flavor &amp; technique upgrade with a 1-tap option to restore the original.
          </p>

          <div className="generation-composer-actions">
            <button type="button" className="generation-composer-secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="generation-composer-primary" disabled={busy}>
              {busy ? 'Elevating…' : 'Elevate recipe'}
            </button>
          </div>
        </form>
      </section>
    </div>
  )
}
