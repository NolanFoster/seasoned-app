import React, { useEffect, useState } from 'react'
import { Droppable, Draggable } from '@hello-pangea/dnd'
import EmptyDropZone from './EmptyDropZone.jsx'
import DragPortal from './DragPortal.jsx'
import MoveMealModal from './MoveMealModal.jsx'
import { useMealPlan } from './MealPlanContext.jsx'
import { MEAL_TYPES, MEAL_TYPE_DISPLAY } from './utils/mealPlanMigration.js'

function checkIsToday(dateStr) {
  const today = new Date()
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return dateStr === `${months[today.getMonth()]} ${today.getDate()}`
}

/**
 * Encodes a dateString and mealType into a single droppableId string.
 * Format: "${dateString}::${mealType}"
 * Parsed by MealPlanner's onDragEnd handler via split('::').
 */
/**
 * Small picture of a planned meal. Planner entries keep whatever image field
 * the recipe arrived with, and generated pictures can expire, so a missing or
 * broken image falls back to a plain placeholder instead of a broken icon.
 */
function MealThumb({ meal }) {
  const src = meal?.image || meal?.imageUrl || meal?.image_url || ''
  // Remember which address failed, so a new picture for the same entry
  // (after New image) is tried instead of staying on the placeholder.
  const [failedSrc, setFailedSrc] = useState(null)
  if (!src || failedSrc === src) {
    return (
      <span className="meal-item-thumb meal-item-thumb--empty" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="18" height="18">
          <path d="M3 2v7c0 1.1.9 2 2 2h2a2 2 0 002-2V2M6 2v20M21 15V2a5 5 0 00-5 5v6c0 1.1.9 2 2 2h3zm0 0v7"/>
        </svg>
      </span>
    )
  }
  return (
    <img
      className="meal-item-thumb"
      src={src}
      alt=""
      loading="lazy"
      draggable={false}
      onError={() => setFailedSrc(src)}
    />
  )
}

export function encodeDroppableId(dateString, mealType) {
  return `${dateString}::${mealType}`
}

/**
 * DayCard — renders a single day column in the meal planner.
 *
 * When all four meal-type slots are empty, a single card-level EmptyDropZone
 * is shown. Once at least one slot has recipes, the four named sections
 * (Breakfast, Lunch, Dinner, Snack) become visible, each with its own
 * Droppable zone.
 *
 * Each recipe item shows a Move button (↔) that opens MoveMealModal — a
 * two-step tap-to-move flow for mobile-friendly repositioning.
 *
 * @param {string}   day           - Display day name, e.g. "Monday"
 * @param {string}   date          - Display date, e.g. "Mar 25"
 * @param {string}   dateString    - ISO date string used as droppable key, e.g. "2026-03-25"
 * @param {Object}   meals         - Shape: { breakfast: [], lunch: [], dinner: [], snack: [] }
 * @param {function} onRemoveMeal  - Called with (mealType, recipeId) when a recipe is removed
 */
export default function DayCard({ day, date, dateString, meals, onRemoveMeal, onMovingChange }) {
  const { setActiveRecipe, moveMeal } = useMealPlan()
  const [movingMeal, setMovingMeal] = useState(null) // { recipe, mealType, index } | null

  // Let the drawer yield keyboard ownership to the nested move dialog.
  useEffect(() => {
    if (!movingMeal || !onMovingChange) return undefined
    onMovingChange(true)
    return () => onMovingChange(false)
  }, [movingMeal, onMovingChange])

  const todayCard = checkIsToday(date)

  // Defensive: if meals is missing or a slot key is absent, treat as empty array
  const safeMeals = meals || { breakfast: [], lunch: [], dinner: [], snack: [] }

  const isAllEmpty = MEAL_TYPES.every(
    (type) => !safeMeals[type] || safeMeals[type].length === 0
  )

  let className = 'day-card'
  if (todayCard) className += ' day-card--today'

  function handleMoveClick(e, meal, mealType, index) {
    e.stopPropagation()
    setMovingMeal({ recipe: meal, mealType, index })
  }

  function handleMoveConfirm(destDate, destMealType, destIndex) {
    const source = { droppableId: encodeDroppableId(dateString, movingMeal.mealType), index: movingMeal.index }
    const destination = { droppableId: encodeDroppableId(destDate, destMealType), index: destIndex }
    moveMeal(source, destination, movingMeal.index, destIndex)
    setMovingMeal(null)
  }

  // Compute daily estimated macro totals across all planned meals
  const allDayMeals = MEAL_TYPES.flatMap((type) => safeMeals[type] || [])
  let totalKcal = 0
  let totalProteinG = 0
  let hasNutritionData = false

  for (const m of allDayMeals) {
    const caloriesVal = parseFloat(String(m?.nutrition?.calories || m?.nutrition?.energy || '0'))
    const proteinVal = parseFloat(String(m?.nutrition?.proteinContent || m?.nutrition?.protein || '0'))
    if (!isNaN(caloriesVal) && caloriesVal > 0) {
      totalKcal += caloriesVal
      hasNutritionData = true
    }
    if (!isNaN(proteinVal) && proteinVal > 0) {
      totalProteinG += proteinVal
      hasNutritionData = true
    }
  }

  return (
    <div className={className}>
      <div className="day-card-header">
        <span className="day-name">{day}</span>
        <span className="day-date">{date}</span>
        {hasNutritionData && (
          <span className="day-card-nutrition-totals" title="Estimated planned totals for the day (not medical advice)">
            {totalKcal > 0 && `${Math.round(totalKcal)} kcal`}
            {totalKcal > 0 && totalProteinG > 0 && ' · '}
            {totalProteinG > 0 && `${Math.round(totalProteinG)}g protein`}
          </span>
        )}
      </div>

      {MEAL_TYPES.map((mealType) => {
        const slotMeals = safeMeals[mealType] ?? []
        const droppableId = encodeDroppableId(dateString, mealType)

        return (
          <div
            key={mealType}
            className={`day-card-meal-section meal-zone-${mealType}`}
            role="region"
            aria-label={MEAL_TYPE_DISPLAY[mealType]}
          >
            <span className="meal-type-label">{MEAL_TYPE_DISPLAY[mealType]}</span>

            <Droppable droppableId={droppableId} type="MEAL">
              {(provided, snapshot) => (
                <div
                  ref={provided.innerRef}
                  {...provided.droppableProps}
                  className={`day-card-meals${snapshot.isDraggingOver ? ' day-card--drag-over' : ''}`}
                >
                  {slotMeals.length === 0 && (
                    <p className="meal-slot-empty" aria-label="No meals planned for this slot">
                      No meals
                    </p>
                  )}

                  {slotMeals.map((meal, index) => (
                    <Draggable
                      key={meal.id}
                      draggableId={meal.id}
                      index={index}
                    >
                      {(provided, snapshot) => (
                        <DragPortal isActive={snapshot.isDragging}>
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            {...provided.dragHandleProps}
                            className={`meal-item${snapshot.isDragging ? ' meal-item--dragging' : ''}`}
                            data-testid={`meal-item-${meal.id}`}
                            onClick={() => setActiveRecipe(meal)}
                          >
                            <span
                              className="drag-handle"
                              title="Drag to reorder"
                              aria-label="Drag handle"
                            >
                              ⠿
                            </span>
                            <MealThumb meal={meal} />
                            {meal.isLeftover && <span style={{ fontSize: '0.7em', padding: '0 4px', borderRadius: '4px', background: '#eaf4eb', color: '#1a5f2e', marginRight: '4px' }} title="Leftovers">🥡</span>}
                            <span
                              className="meal-item-name"
                              aria-label={`View ${meal.name}`}
                            >
                              {meal.name}
                            </span>
                            <div className="meal-item-actions">
                              <button
                                type="button"
                                className="meal-item-action-btn meal-item-view"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setActiveRecipe(meal)
                                }}
                                aria-label={`View ${meal.name}`}
                                title="View recipe"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16" aria-hidden="true">
                                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                  <circle cx="12" cy="12" r="3"/>
                                </svg>
                              </button>
                              <button
                                type="button"
                                className="meal-item-action-btn meal-item-move"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleMoveClick(e, meal, mealType, index)
                                }}
                                aria-label={`Move ${meal.name}`}
                                title="Move to another slot"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16" aria-hidden="true">
                                  <path d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4"/>
                                </svg>
                              </button>
                              <button
                                type="button"
                                className="meal-item-action-btn meal-item-remove"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onRemoveMeal(mealType, meal.id)
                                }}
                                aria-label={`Remove ${meal.name}`}
                                title="Remove recipe"
                              >
                                ×
                              </button>
                            </div>
                          </div>
                        </DragPortal>
                      )}
                    </Draggable>
                  ))}
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </div>
        )
      })}

      {movingMeal && (
        <MoveMealModal
          isOpen={true}
          onClose={() => setMovingMeal(null)}
          sourceDate={dateString}
          sourceMealType={movingMeal.mealType}
          sourceIndex={movingMeal.index}
          sourceRecipe={movingMeal.recipe}
          onMove={handleMoveConfirm}
        />
      )}
    </div>
  )
}
