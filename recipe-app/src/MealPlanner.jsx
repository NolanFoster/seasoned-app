import React from 'react'
import { DragDropContext } from '@hello-pangea/dnd'
import MealPlannerDrawer from './MealPlannerDrawer.jsx'
import DayCard from './DayCard.jsx'
import UpNextCard from './UpNextCard.jsx'
import { useMealPlan } from './MealPlanContext.jsx'
import { DragProvider } from './DragContext.jsx'
import { useDragContext } from './useDragContext.js'
import { createEmptyDay } from './utils/mealPlanMigration.js'
import { toLocalDateString } from './utils/localDate.js'
import './MealPlanner.css'

// --- Inline SVG Icons ---
// No external icon library; all icons are defined here as lightweight SVG components.

const CalendarIcon = ({ size = 24, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
    <line x1="16" y1="2" x2="16" y2="6" />
    <line x1="8" y1="2" x2="8" y2="6" />
    <line x1="3" y1="10" x2="21" y2="10" />
  </svg>
)

const ChevronRightIcon = ({ size = 20, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <polyline points="9 18 15 12 9 6" />
  </svg>
)

const PlusIcon = ({ size = 20, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
)

// Export icons so child components (MealPlannerDrawer, DayCard) can reuse them
export { CalendarIcon, ChevronRightIcon, PlusIcon }

// --- Week data ---
// Builds a 7-day scaffold starting from today.
// Returns both a display date and an ISO dateString used to key into mealPlan context.
function buildWeekDays() {
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const today = new Date()
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(today)
    date.setDate(today.getDate() + i)
    return {
      day: dayNames[date.getDay()],
      date: `${months[date.getMonth()]} ${date.getDate()}`,
      dateString: toLocalDateString(date),
    }
  })
}

/**
 * MealPlanner
 *
 * Thin shell component. Receives drawer open/close state from App.jsx
 * as props and provides the DragProvider context to the entire subtree.
 * Delegates all drag-aware logic to MealPlannerContent so that
 * useDragContext() can be called inside the provider boundary.
 *
 * @component
 * @param {boolean} isOpen - Whether the drawer is currently open
 * @param {() => void} onToggle - Toggle drawer open/closed
 * @param {() => void} onClose - Close the drawer
 */
export default function MealPlanner({
  isOpen,
  onToggle,
  onClose,
  pantryItems = [],
  pantryPlannerEnabled = false,
  onOpenPantry,
  autofillEnabled = false,
  onOpenAutofill,
  bulkScheduleEnabled = false,
  onOpenBulkSchedule,
  recentRecipes = [],
  planMigrationEnabled = false,
  hardAllergens = [],
  stackedModalOpen = false,
}) {
  return (
    <DragProvider>
      <MealPlannerContent
        isOpen={isOpen}
        onToggle={onToggle}
        onClose={onClose}
        pantryItems={pantryItems}
        pantryPlannerEnabled={pantryPlannerEnabled}
        onOpenPantry={onOpenPantry}
        autofillEnabled={autofillEnabled}
        onOpenAutofill={onOpenAutofill}
        bulkScheduleEnabled={bulkScheduleEnabled}
        onOpenBulkSchedule={onOpenBulkSchedule}
        recentRecipes={recentRecipes}
        planMigrationEnabled={planMigrationEnabled}
        hardAllergens={hardAllergens}
        stackedModalOpen={stackedModalOpen}
      />
    </DragProvider>
  )
}

/**
 * MealPlannerContent
 *
 * Inner component that runs inside the DragProvider boundary.
 * Consumes useDragContext to wire up DragDropContext callbacks
 * without prop drilling through intermediate components.
 */
function MealPlannerContent({
  isOpen,
  onToggle,
  onClose,
  pantryItems,
  pantryPlannerEnabled,
  onOpenPantry,
  autofillEnabled,
  onOpenAutofill,
  bulkScheduleEnabled,
  onOpenBulkSchedule,
  recentRecipes,
  planMigrationEnabled,
  hardAllergens,
  stackedModalOpen,
}) {
  const [moveModalOpen, setMoveModalOpen] = React.useState(false)
  const { setDragging, clearDrag } = useDragContext()
  const { mealPlan, removeMeal, moveMeal } = useMealPlan()
  const weekDays = buildWeekDays()
  
  const [opacity, setOpacity] = React.useState(1)

  React.useEffect(() => {
    function handleScroll() {
      const y = window.scrollY
      setOpacity(Math.max(0, 1 - y / 150))
    }
    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => window.removeEventListener('scroll', handleScroll)
  }, [])

  // While the drawer is open the toggle would float over the drawer's own
  // header buttons (it sat right on top of "Move week"), so it steps aside and
  // the drawer's X button closes the planner instead.
  const resolvedOpacity = isOpen ? 0 : opacity
  const hidden = resolvedOpacity === 0

  const handleDragStart = (start) => {
    // Signal drag start; pass the draggable ID so context-aware consumers
    // (e.g. portals, visual overlays) know which item is being dragged.
    setDragging(true, start.draggableId)
  }

  const handleDragEnd = (result) => {
    clearDrag()

    const { source, destination } = result

    // Guard: dropped outside any droppable zone
    if (!destination) return

    // Delegate all routing (including upNext ↔ slot) to moveMeal in context
    moveMeal(source, destination, source.index, destination.index)
  }

  return (
    <>
      {/* Calendar toggle button — fixed top-right by MealPlanner.css.
          aria-expanded drives the accent-border open-state style. */}
      <button
        type="button"
        className="meal-planner-toggle"
        onClick={onToggle}
        aria-label={isOpen ? 'Close meal planner' : 'Open meal planner'}
        aria-expanded={isOpen}
        data-testid="open-meal-planner-btn"
        style={{
          opacity: resolvedOpacity,
          pointerEvents: hidden ? 'none' : undefined,
          visibility: isOpen ? 'hidden' : undefined,
        }}
        tabIndex={isOpen ? -1 : undefined}
      >
        <CalendarIcon size={20} />
      </button>

      {/* Slide-over drawer — MealPlannerDrawer reads isDragging from context */}
      <MealPlannerDrawer
        isOpen={isOpen}
        onClose={onClose}
        pantryItems={pantryItems}
        pantryPlannerEnabled={pantryPlannerEnabled}
        onOpenPantry={onOpenPantry}
        autofillEnabled={autofillEnabled}
        onOpenAutofill={onOpenAutofill}
        bulkScheduleEnabled={bulkScheduleEnabled}
        onOpenBulkSchedule={onOpenBulkSchedule}
        recentRecipes={recentRecipes}
        planMigrationEnabled={planMigrationEnabled}
        hardAllergens={hardAllergens}
        stackedModalOpen={stackedModalOpen || moveModalOpen}
      >
        {/* Single DragDropContext covers both UpNextCard and DayCards so recipes
            can be dragged between the staging area and any date/meal slot. */}
        <DragDropContext onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
          {/* Staging area — rendered first so it appears above the week grid */}
          <UpNextCard />

          {/* Weekly meal grid */}
          <div className="day-cards-grid">
            {weekDays.map(({ day, date, dateString }) => (
              <DayCard
                key={dateString}
                day={day}
                date={date}
                dateString={dateString}
                meals={mealPlan[dateString] || createEmptyDay()}
                onMovingChange={setMoveModalOpen}
                onRemoveMeal={(mealType, recipeId) => {
                  if (mealType && recipeId) removeMeal(dateString, mealType, recipeId)
                }}
              />
            ))}
          </div>
        </DragDropContext>
      </MealPlannerDrawer>
    </>
  )
}
