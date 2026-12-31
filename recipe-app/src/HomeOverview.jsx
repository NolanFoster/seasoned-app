import React from 'react'
import { parseDuration } from './RecipeCardDisplay.jsx'

const PREVIEW_COUNT = 6
const MEALS = [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snack', 'Snack']]

function RecipeButton({ recipe, meta, onOpen }) {
  return (
    <li>
      <button type="button" className="home-recipe" onClick={() => onOpen(recipe)}>
        {recipe.image
          ? <img className="home-recipe-image" src={recipe.image} alt="" loading="lazy" />
          : <span className="home-recipe-image" aria-hidden="true" />}
        <span className="home-recipe-text">
          <span className="home-recipe-name">{recipe.name}</span>
          {meta && <span className="home-recipe-meta">{meta}</span>}
        </span>
      </button>
    </li>
  )
}

function timing(recipe) {
  return [
    recipe.prep_time && `Prep ${parseDuration(recipe.prep_time)}`,
    recipe.cook_time && `Cook ${parseDuration(recipe.cook_time)}`,
  ].filter(Boolean).join(' · ')
}

/**
 * What the home screen shows when nothing is open: today's meals, pantry items
 * to use soon, and saved recipes. With `showAll` it is the full recipe list.
 */
export default function HomeOverview({
  today = {},
  expiringItems = [],
  library,
  showAll = false,
  onShowAllChange,
  onOpenPlanned,
  onOpenSaved,
  onOpenPlanner,
  onOpenPantry,
}) {
  const meals = MEALS.flatMap(([slot, label]) => (today?.[slot] || []).map((recipe) => ({ recipe, label })))
  const recipes = showAll ? library.recipes : library.recipes.slice(0, PREVIEW_COUNT)
  const canExpand = library.hasMore || library.recipes.length > PREVIEW_COUNT

  if (!library.available && meals.length === 0 && expiringItems.length === 0) return null

  return (
    <div className="home-overview">
      {!showAll && meals.length > 0 && (
        <section aria-labelledby="home-today-title">
          <div className="home-section-header">
            <h2 id="home-today-title">On today’s plan</h2>
            <button type="button" className="home-link-btn" onClick={onOpenPlanner}>See the week</button>
          </div>
          <ul className="home-recipe-list">
            {meals.map(({ recipe, label }, index) => (
              <RecipeButton key={`${label}-${recipe.id}-${index}`} recipe={recipe} meta={label} onOpen={onOpenPlanned} />
            ))}
          </ul>
        </section>
      )}

      {!showAll && expiringItems.length > 0 && (
        <section aria-labelledby="home-use-soon-title">
          <div className="home-section-header">
            <h2 id="home-use-soon-title">Use soon</h2>
            <button type="button" className="home-link-btn" onClick={onOpenPantry}>Open pantry</button>
          </div>
          <p className="home-section-note">
            {expiringItems.slice(0, 5).map((item) => item.name).join(' · ')}
            {expiringItems.length > 5 && ` and ${expiringItems.length - 5} more`}
          </p>
        </section>
      )}

      {library.available && (
        <section aria-labelledby="home-recipes-title" aria-busy={library.loading}>
          <div className="home-section-header">
            <h2 id="home-recipes-title">My recipes</h2>
            {(showAll || canExpand) && (
              <button type="button" className="home-link-btn" onClick={() => onShowAllChange(!showAll)}>
                {showAll ? 'Back to home' : 'See all'}
              </button>
            )}
          </div>
          {recipes.length > 0 && (
            <ul className="home-recipe-list">
              {recipes.map((recipe) => (
                <RecipeButton key={recipe.id} recipe={recipe} meta={timing(recipe)} onOpen={onOpenSaved} />
              ))}
            </ul>
          )}
          {library.loading && <p className="home-section-note" role="status">Loading your recipes…</p>}
          {library.error && (
            <p className="home-section-note" role="alert">
              {library.error}{' '}
              <button type="button" className="home-link-btn" onClick={library.refresh}>Try again</button>
            </p>
          )}
          {!library.loading && !library.error && recipes.length === 0 && (
            <p className="home-section-note">Recipes you save from now on will show up here.</p>
          )}
          {showAll && library.hasMore && !library.loading && (
            <button type="button" className="home-link-btn" onClick={library.loadMore}>Load more</button>
          )}
        </section>
      )}
    </div>
  )
}
