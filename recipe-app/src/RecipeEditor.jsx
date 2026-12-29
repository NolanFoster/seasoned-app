import React, { useEffect, useRef, useState } from 'react'
import { formatIngredientLine, parseIngredientHeader } from '../../shared/ingredient-sections.js'

function formatHeaderForEditor(header, rawValue) {
  if (rawValue && typeof rawValue === 'object' && typeof rawValue.raw === 'string' && parseIngredientHeader(rawValue.raw)) {
    return rawValue.raw
  }
  return header.label.length < 80 ? `${header.label}:` : `### ${header.label}`
}

/** The card renders ingredients and instructions as strings; edit them as strings. */
export function toEditableLines(values = []) {
  return values.map((value) => {
    if (value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'object' && !Array.isArray(value)) {
      const header = parseIngredientHeader(value)
      if (header) return formatHeaderForEditor(header, value)
      const hasReadableText = [value.raw, value.text, value.name, value.ingredient, value.item]
        .some((candidate) => typeof candidate === 'string' && candidate.trim())
      return hasReadableText ? formatIngredientLine(value) : ''
    }
    return String(value)
  })
}

function ingredientsToEditableLines(ingredients = []) {
  const lines = []
  let activeSection = null
  for (const item of ingredients) {
    const header = parseIngredientHeader(item)
    if (header) {
      activeSection = header.label
      lines.push(typeof item === 'string' ? item : formatHeaderForEditor(header, item))
      continue
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const sectionName = typeof item.section === 'string'
        ? item.section.trim()
        : typeof item.group === 'string'
          ? item.group.trim()
          : ''
      if (sectionName && sectionName !== activeSection) {
        activeSection = sectionName
        lines.push(sectionName.length < 80 ? `${sectionName}:` : `### ${sectionName}`)
      }
    }
    lines.push(...toEditableLines([item]))
  }
  return lines
}

export function recipeToForm(recipe = {}) {
  const ingredients = ingredientsToEditableLines(recipe.ingredients || [])
  const instructions = toEditableLines(recipe.instructions || [])
  return {
    name: recipe.name || '',
    description: recipe.description || '',
    image: recipe.image || '',
    prep_time: recipe.prep_time || '',
    cook_time: recipe.cook_time || '',
    recipe_yield: recipe.recipe_yield || '',
    ingredients: ingredients.length ? ingredients : [''],
    instructions: instructions.length ? instructions : [''],
  }
}

/** Drop rows the user blanked out rather than saving empty steps. */
function cleanLines(lines) {
  return lines.map((line) => line.trim()).filter(Boolean)
}

export function formToRecipePatch(form) {
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    image: form.image.trim(),
    prep_time: form.prep_time.trim(),
    cook_time: form.cook_time.trim(),
    recipe_yield: form.recipe_yield.trim(),
    ingredients: cleanLines(form.ingredients),
    instructions: cleanLines(form.instructions),
  }
}

function move(list, index, delta) {
  const target = index + delta
  if (target < 0 || target >= list.length) return list
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}

function ListEditor({ label, field, singular, placeholder, rows, values, onChange, disabled = false }) {
  const nextIdRef = useRef(0)
  const allocId = () => `${field}-row-${nextIdRef.current++}`
  const [rowIds, setRowIds] = useState(() => values.map(() => allocId()))
  const controlRefs = useRef(new Map())
  const pendingFocusRef = useRef(null)

  const effectiveRowIds = rowIds.length === values.length
    ? rowIds
    : values.map((_, index) => rowIds[index] || allocId())

  useEffect(() => {
    if (rowIds.length !== values.length) {
      setRowIds(effectiveRowIds)
    }
  }, [values.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    pendingFocusRef.current = null
    const targetEl = controlRefs.current.get(`${pending.id}:${pending.target}`)
    if (targetEl && typeof targetEl.focus === 'function' && !targetEl.disabled) {
      targetEl.focus()
    }
  })

  function setControlRef(rowId, kind) {
    return (node) => {
      const key = `${rowId}:${kind}`
      if (node) controlRefs.current.set(key, node)
      else controlRefs.current.delete(key)
    }
  }

  function handleMove(index, delta) {
    const target = index + delta
    if (target < 0 || target >= values.length) return
    const movedId = effectiveRowIds[index]
    const nextIds = move(effectiveRowIds, index, delta)
    setRowIds(nextIds)
    onChange(move(values, index, delta))
    let focusTarget = delta < 0 ? 'up' : 'down'
    if (delta < 0 && target === 0) focusTarget = 'down'
    if (delta > 0 && target === values.length - 1) focusTarget = 'up'
    pendingFocusRef.current = { id: movedId, target: focusTarget }
  }

  function handleRemove(index) {
    if (values.length === 1) {
      const onlyId = effectiveRowIds[0]
      onChange([''])
      pendingFocusRef.current = { id: onlyId, target: 'input' }
      return
    }
    const nextIds = effectiveRowIds.filter((_, i) => i !== index)
    const nextValues = values.filter((_, i) => i !== index)
    const nextFocusId = nextIds[Math.min(index, nextIds.length - 1)]
    setRowIds(nextIds)
    onChange(nextValues)
    pendingFocusRef.current = { id: nextFocusId, target: 'input' }
  }

  function handleAdd() {
    const newId = allocId()
    setRowIds([...effectiveRowIds, newId])
    onChange([...values, ''])
    pendingFocusRef.current = { id: newId, target: 'input' }
  }

  function handleInputKeyDown(event, index) {
    if (rows !== 1 || event.key !== 'Enter') return
    event.preventDefault()
    if (disabled) return
    if (index < values.length - 1 && values[index + 1].trim() === '') {
      pendingFocusRef.current = { id: effectiveRowIds[index + 1], target: 'input' }
      setRowIds([...effectiveRowIds])
      return
    }
    const newId = allocId()
    const nextIds = [...effectiveRowIds]
    const nextValues = [...values]
    nextIds.splice(index + 1, 0, newId)
    nextValues.splice(index + 1, 0, '')
    setRowIds(nextIds)
    onChange(nextValues)
    pendingFocusRef.current = { id: newId, target: 'input' }
  }

  return (
    <fieldset className="recipe-editor-list" disabled={disabled}>
      <legend>{label}</legend>
      <ol>
        {values.map((value, index) => {
          const rowId = effectiveRowIds[index]
          return (
            <li key={rowId}>
              <label className="recipe-editor-visually-hidden" htmlFor={`${field}-${index}`}>
                {singular} {index + 1}
              </label>
              {rows > 1 ? (
                <textarea
                  ref={setControlRef(rowId, 'input')}
                  id={`${field}-${index}`}
                  value={value}
                  rows={rows}
                  placeholder={placeholder}
                  onChange={(event) => onChange(values.map((item, i) => i === index ? event.target.value : item))}
                />
              ) : (
                <input
                  ref={setControlRef(rowId, 'input')}
                  id={`${field}-${index}`}
                  type="text"
                  value={value}
                  placeholder={placeholder}
                  onKeyDown={(event) => handleInputKeyDown(event, index)}
                  onChange={(event) => onChange(values.map((item, i) => i === index ? event.target.value : item))}
                />
              )}
              <div className="recipe-editor-row-actions">
                <button
                  ref={setControlRef(rowId, 'up')}
                  type="button"
                  onClick={() => handleMove(index, -1)}
                  disabled={disabled || index === 0}
                  aria-label={`Move ${singular.toLowerCase()} ${index + 1} up`}
                >↑</button>
                <button
                  ref={setControlRef(rowId, 'down')}
                  type="button"
                  onClick={() => handleMove(index, 1)}
                  disabled={disabled || index === values.length - 1}
                  aria-label={`Move ${singular.toLowerCase()} ${index + 1} down`}
                >↓</button>
                <button
                  type="button"
                  onClick={() => handleRemove(index)}
                  disabled={disabled}
                  aria-label={`Remove ${singular.toLowerCase()} ${index + 1}`}
                >×</button>
              </div>
            </li>
          )
        })}
      </ol>
      <button type="button" className="recipe-editor-add" onClick={handleAdd} disabled={disabled}>
        Add {singular.toLowerCase()}
      </button>
    </fieldset>
  )
}

/**
 * Edit a saved recipe in place. The recipe record is shared, so this is only
 * offered for recipes already in the store — the save worker merges the patch
 * onto the stored version and re-indexes it for search.
 */
export default function RecipeEditor({ recipe, onSave, onClose }) {
  const [form, setForm] = useState(() => recipeToForm(recipe))
  const [initialForm] = useState(() => JSON.stringify(recipeToForm(recipe)))
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')

  function handleClose() {
    if (saving) return
    if (JSON.stringify(form) !== initialForm) {
      if (!window.confirm('You have unsaved changes. Discard them?')) return
    }
    onClose()
  }

  function updateField(field, value) {
    setForm((current) => ({ ...current, [field]: value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    const patch = formToRecipePatch(form)
    if (!patch.name) {
      setMessage('A recipe needs a title.')
      return
    }
    const hasNonHeaderIngredient = patch.ingredients.some((line) => !parseIngredientHeader(line))
    if (!hasNonHeaderIngredient) {
      setMessage('Add at least one ingredient.')
      return
    }
    if (patch.instructions.length === 0) {
      setMessage('Add at least one instruction step.')
      return
    }
    setSaving(true)
    setMessage('')
    try {
      await onSave(patch)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save your changes.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="recipe-editor-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (!saving && event.target === event.currentTarget) handleClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') handleClose()
      }}
    >
      <section className="recipe-editor-sheet" role="dialog" aria-modal="true" aria-labelledby="recipe-editor-title">
        <div className="recipe-editor-header">
          <div>
            <h2 id="recipe-editor-title">Edit recipe</h2>
            <p>Changes are saved to this recipe for everyone who opens it.</p>
          </div>
          <button
            type="button"
            className="recipe-editor-close"
            aria-label="Close editor"
            onClick={handleClose}
            disabled={saving}
          >×</button>
        </div>

        {message && <p className="recipe-editor-status" role="alert">{message}</p>}

        <form className="recipe-editor-form" onSubmit={handleSubmit}>
          <label className="recipe-editor-field recipe-editor-field--wide">Title
            <input
              type="text"
              value={form.name}
              onChange={(event) => updateField('name', event.target.value)}
              maxLength={300}
              disabled={saving}
              autoFocus
            />
          </label>

          <label className="recipe-editor-field recipe-editor-field--wide">Description
            <textarea
              value={form.description}
              rows={3}
              disabled={saving}
              onChange={(event) => updateField('description', event.target.value)}
            />
          </label>

          <div className="recipe-editor-grid">
            <label className="recipe-editor-field">Prep time
              <input
                type="text"
                value={form.prep_time}
                placeholder="PT20M or 20 min"
                disabled={saving}
                onChange={(event) => updateField('prep_time', event.target.value)}
              />
            </label>
            <label className="recipe-editor-field">Cook time
              <input
                type="text"
                value={form.cook_time}
                placeholder="PT45M or 45 min"
                disabled={saving}
                onChange={(event) => updateField('cook_time', event.target.value)}
              />
            </label>
            <label className="recipe-editor-field">Serves
              <input
                type="text"
                value={form.recipe_yield}
                placeholder="4"
                disabled={saving}
                onChange={(event) => updateField('recipe_yield', event.target.value)}
              />
            </label>
          </div>

          <label className="recipe-editor-field recipe-editor-field--wide">Image URL
            <input
              type="url"
              value={form.image}
              placeholder="https://…"
              disabled={saving}
              onChange={(event) => updateField('image', event.target.value)}
            />
          </label>

          <ListEditor
            label="Ingredients"
            field="recipe-editor-ingredient"
            singular="Ingredient"
            placeholder="2 cups flour"
            rows={1}
            values={form.ingredients}
            onChange={(values) => updateField('ingredients', values)}
            disabled={saving}
          />

          <ListEditor
            label="Instructions"
            field="recipe-editor-instruction"
            singular="Step"
            placeholder="Preheat the oven to 200°C."
            rows={2}
            values={form.instructions}
            onChange={(values) => updateField('instructions', values)}
            disabled={saving}
          />

          <div className="recipe-editor-actions">
            <button type="button" onClick={handleClose} disabled={saving}>Cancel</button>
            <button type="submit" className="recipe-editor-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </form>
      </section>
    </div>
  )
}
