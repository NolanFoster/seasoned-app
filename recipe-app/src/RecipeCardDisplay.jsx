import React from 'react'
import UncertaintyBanner from './UncertaintyBanner.jsx'

export function parseDuration(val) {
  if (!val) return null
  if (typeof val === 'number') return `${val} min`
  const str = String(val).trim().toUpperCase()
  if (!str.startsWith('PT') && !str.startsWith('P')) return val
  const hours = str.match(/(\d+)H/)?.[1]
  const minutes = str.match(/(\d+)M/)?.[1]
  const parts = []
  if (hours) parts.push(`${hours} hr`)
  if (minutes) parts.push(`${minutes} min`)
  return parts.length ? parts.join(' ') : val
}

const sourceBadgeMap = {
  clipped: { label: 'Clipped', color: '#5bb87a' },
  ai_generated: { label: 'AI Generated', color: '#c8a96e' },
  elevated: { label: 'Elevated', color: '#e8c87a' },
  adapted: { label: 'Adapted', color: '#7fbf91' },
  youtube: { label: 'YouTube', color: '#ff0000' },
}

import { estimateRecipeCost } from '../../shared/ingredient-cost-heuristics.js'
import { composeMealSides, pairSideToRecipeObject } from '../../shared/complete-meal.js'
import { computeTrafficLights, computeNutritionConfidence } from '../../shared/nutrition-friction.js'
import { suggestLeftoverTransforms, transformToRecipeObject } from '../../shared/leftover-transforms.js'
import { evaluateRatioIntegrity } from '../../shared/ratio-integrity.js'
import { groupIngredientsBySection } from '../../shared/ingredient-sections.js'
import { useFlag } from './flaggly.js'

function appliedConstraintLabels(constraints) {
  if (!constraints) return []
  const labels = []
  if (constraints.dietary?.length) labels.push(constraints.dietary.join(', '))
  if (constraints.cuisine) labels.push(constraints.cuisine)
  if (constraints.maxCookTime) labels.push(`${constraints.maxCookTime} min max`)
  if (constraints.servings) labels.push(`${constraints.servings} servings`)
  if (constraints.budgetBand && constraints.budgetBand !== 'flexible') {
    labels.push(constraints.budgetBand === 'low' ? 'Budget-friendly ($)' : 'Moderate budget ($$)')
  }
  if (constraints.mealBudgetUsd) labels.push(`≤$${constraints.mealBudgetUsd}`)
  return labels
}

function allergenLabel(value) {
  return String(value || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

/**
 * An allergen check only needs the cook's verification when there is a saved
 * hard allergen to verify against. The generation worker attaches an
 * allergen summary to every recipe, and opaque terms such as "chicken stock"
 * set `needs_review` even when the cook has no hard allergens; with nothing
 * to check those terms against, that is information, not a verification
 * demand, so it must not pin a "Needs verification" card.
 */
export function allergenNeedsReview(summary, hardAllergens = []) {
  if (!summary || hardAllergens.length === 0) return false
  const blocked = summary.blocked || []
  return Boolean(
    summary.needs_review
      || (summary.safe === false && blocked.length === 0)
      || summary.ingredient_data_available === false
  )
}

/**
 * Classify an allergen check for layout/placement decisions without duplicating
 * the rendering logic in <AllergenSafetyNotice>. Keep these branches in sync
 * with that component. Returns 'blocked' | 'review' | 'info' | null.
 */
export function allergenNoticeSeverity(summary, hardAllergens = []) {
  if (!summary && hardAllergens.length === 0) return null
  const blocked = summary?.blocked || []
  const needsReview = allergenNeedsReview(summary, hardAllergens)
  if (blocked.length > 0) return 'blocked'
  if (needsReview) return 'review'
  return 'info'
}

/**
 * Classify a food-process gate for layout/placement decisions without
 * duplicating the rendering logic in <ProcessSafetyNotice>. Returns
 * 'blocked' | 'template' | 'warning' | null.
 */
export function processNoticeSeverity(summary) {
  if (!summary || !summary.checked) return null
  const blocked = summary.blocked || []
  const requiresTemplate = summary.requires_template || []
  const warnings = summary.warnings || []
  if (blocked.length > 0) return 'blocked'
  if (requiresTemplate.length > 0) return 'template'
  if (warnings.length > 0) return 'warning'
  return null
}

/**
 * Explain the graph result without claiming that a recipe is medically safe.
 * The same notice is rendered in the recipe card and cooking navigator so the
 * warning remains visible when a user moves from browsing to cooking.
 */
export function AllergenSafetyNotice({ summary, hardAllergens = [], className = '' }) {
  if (!summary && hardAllergens.length === 0) return null

  const blocked = summary?.blocked || []
  const contains = summary?.contains || []
  const uncertain = summary?.may_contain_uncertain || []
  const needsReview = allergenNeedsReview(summary, hardAllergens)
  const noticeClass = [
    'recipe-allergen-notice',
    blocked.length > 0 ? 'recipe-allergen-notice--blocked' : '',
    needsReview ? 'recipe-allergen-notice--review' : '',
    className,
  ].filter(Boolean).join(' ')

  return (
    <div className={noticeClass} role={blocked.length > 0 ? 'alert' : 'note'}>
      <strong>
        {blocked.length > 0
          ? 'Allergen conflict detected'
          : needsReview
            ? 'Needs verification'
            : 'Allergen check'}
      </strong>
      <p>
        {blocked.length > 0
          ? `This recipe includes ${blocked.map(allergenLabel).join(', ')}. Do not use it for those saved hard allergens.`
          : needsReview
            ? 'The recipe could not be fully verified from its available ingredient information.'
            : hardAllergens.length > 0
              ? 'No mapped conflict was found for the saved hard allergens.'
              : 'No hard allergens are saved, so this recipe was not checked against an allergy profile.'}
      </p>
      {contains.length > 0 && (
        <p>Detected allergens: {contains.map(allergenLabel).join(', ')}.</p>
      )}
      {uncertain.length > 0 && (
        <p>Review these ingredients or preparation notes: {uncertain.join('; ')}.</p>
      )}
      <p>AI can miss allergens and cross-contact; verify labels and preparation conditions.</p>
    </div>
  )
}

/**
 * Explain a food-process gate decision. Rendered in the recipe card and at
 * cooking-mode entry so the warning follows a user from browsing to cooking,
 * exactly as the allergen notice does.
 */
export function ProcessSafetyNotice({ summary, className = '' }) {
  if (!summary || !summary.checked) return null

  const blocked = summary.blocked || []
  const requiresTemplate = summary.requires_template || []
  const warnings = summary.warnings || []
  const sources = summary.sources || []
  if (blocked.length === 0 && requiresTemplate.length === 0 && warnings.length === 0) return null

  const gated = blocked.length > 0 || requiresTemplate.length > 0
  const noticeClass = [
    'recipe-process-notice',
    blocked.length > 0 ? 'recipe-process-notice--blocked' : '',
    requiresTemplate.length > 0 ? 'recipe-process-notice--template' : '',
    warnings.length > 0 && !gated ? 'recipe-process-notice--review' : '',
    className,
  ].filter(Boolean).join(' ')

  const labelsFor = (tags) => tags
    .map((tag) => summary.policyActions?.find((action) => action.tag === tag)?.label || allergenLabel(tag))
    .join(', ')

  return (
    <div className={noticeClass} role={gated ? 'alert' : 'note'}>
      <strong>
        {blocked.length > 0
          ? 'Unsafe technique blocked'
          : requiresTemplate.length > 0
            ? 'Use a tested process'
            : 'Check this technique'}
      </strong>
      {blocked.length > 0 && (
        <p>
          Seasoned will not generate instructions for {labelsFor(blocked)}. Follow a lab-tested
          process from the sources below instead.
        </p>
      )}
      {requiresTemplate.length > 0 && (
        <p>
          The {labelsFor(requiresTemplate)} steps were removed. Use a tested schedule for your food,
          jar size, and altitude rather than an improvised one.
        </p>
      )}
      {warnings.map((warning) => (
        <p key={warning.tag}>
          <strong>{warning.label}:</strong> {warning.reason} {warning.guidance}
        </p>
      ))}
      {sources.length > 0 && (
        <ul className="recipe-process-notice-sources">
          {sources.map((source) => (
            <li key={source.id}>
              <a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>
            </li>
          ))}
        </ul>
      )}
      <p>{summary.disclaimer}</p>
    </div>
  )
}

const provenanceMethodLabels = {
  'llama-ai': 'LLaMA generation',
  'llama-ai-elevate': 'AI elevated',
  'llama-ai-recipe-adapt': 'AI adapted',
  'mock-ai': 'Local adaptation preview',
  mock: 'Local generation preview',
  'leftover-transform': 'Leftover remix',
}

function provenanceMethodLabel(value, source) {
  if (provenanceMethodLabels[value]) return provenanceMethodLabels[value]
  if (sourceBadgeMap[source]) return sourceBadgeMap[source].label
  return value ? String(value).replace(/[-_]/g, ' ') : 'AI generated'
}

function qualityStatusLabel(value) {
  return {
    passed: 'Checks passed',
    needs_review: 'Review recommended',
    blocked: 'Blocked',
    abstain: 'Review required',
    low: 'Review required',
    not_checked: 'Not checked',
  }[value] || 'Not checked'
}

/**
 * Explain the origin and deterministic checks behind an AI recipe without
 * exposing retrieved recipe payloads or presenting a score as a guarantee.
 */
export function RecipeProvenance({ recipe }) {
  const ratioIntegrityEnabled = useFlag('ratio-integrity')
  const kitchenPhysicsEnabled = useFlag('kitchen-physics-packs')
  const provenance = recipe.provenance || recipe.provenance_metadata
  const qualityBar = recipe.qualityBar || recipe.quality_bar
  const isAiRecipe = Boolean(
    provenance
      || recipe.source === 'ai_generated'
      || recipe.source === 'adapted'
      || recipe.generationMethod
  )
  if (!isAiRecipe) return null

  const source = provenance?.source || recipe.source
  const method = provenance?.generationMethod || recipe.generationMethod
  const methodLabel = method ? provenanceMethodLabel(method, source) : null
  const qualityScore = qualityBar?.score ?? provenance?.qualityScore
  const similarRecipeIds = provenance?.similarRecipeIds || []
  const nutritionCoverage = provenance?.nutritionCoverage
  const allergenUncertaintyLevel = recipe.uncertaintySummary?.dimensions?.allergen_coverage?.level
  const allergenCheck = allergenUncertaintyLevel && allergenUncertaintyLevel !== 'high'
    ? (allergenUncertaintyLevel === 'abstain' ? 'abstain' : 'needs_review')
    : qualityBar?.allergenCheck
      || (recipe.allergenSummary?.blocked?.length > 0
        ? 'blocked'
        : recipe.allergenSummary?.needs_review ? 'needs_review' : recipe.allergenSummary ? 'passed' : 'not_checked')
  const effectiveQualityStatus = recipe.uncertaintySummary?.level === 'abstain'
    ? 'needs_review'
    : qualityBar?.status
  const nutritionUncertaintyLevel = recipe.uncertaintySummary?.dimensions?.nutrition?.level
  const nutritionLabel = nutritionUncertaintyLevel === 'abstain'
    ? 'Needs verification'
    : nutritionUncertaintyLevel && nutritionUncertaintyLevel !== 'high'
      ? 'Estimated — review'
      : typeof nutritionCoverage === 'number' ? `${Math.round(nutritionCoverage)}% ingredient coverage` : 'Not calculated'
  const constraintCount = Object.values(provenance?.appliedConstraints || recipe.appliedConstraints || {})
    .filter((value) => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '')).length

  return (
    <section className="recipe-provenance" aria-label="How this was made">
      <div className="recipe-provenance-heading">
        <h3>How this was made</h3>
        {methodLabel && (
          <span className="recipe-provenance-method">{methodLabel}</span>
        )}
      </div>
      <div className="recipe-provenance-grid">
        {qualityScore !== null && qualityScore !== undefined && (
          <span className={`recipe-provenance-item recipe-provenance-item--${effectiveQualityStatus || 'passed'}`}>
            <strong>Quality</strong> {Math.round(Number(qualityScore))}/100
          </span>
        )}
        <span className={`recipe-provenance-item recipe-provenance-item--${allergenCheck}`}>
          <strong>Safety</strong> {qualityStatusLabel(allergenCheck)}
        </span>
        {provenance?.model && (
          <span className="recipe-provenance-item">
            <strong>Model</strong> {provenance.model}
          </span>
        )}
        {similarRecipeIds.length > 0 && (
          <span className="recipe-provenance-item">
            <strong>Recipe context</strong> {similarRecipeIds.length} similar recipe{similarRecipeIds.length === 1 ? '' : 's'}
          </span>
        )}
        {constraintCount > 0 && (
          <span className="recipe-provenance-item">
            <strong>Constraints</strong> {constraintCount} applied
          </span>
        )}
        <span className="recipe-provenance-item">
          <strong>Nutrition</strong> {nutritionLabel}
        </span>
        {ratioIntegrityEnabled && (() => {
          const ratioReport = evaluateRatioIntegrity(recipe)
          return (
            <span className={`recipe-provenance-item recipe-provenance-item--${ratioReport.status}`}>
              <strong>Ratio check</strong> {ratioReport.status.replace('_', ' ')}
            </span>
          )
        })()}
        {kitchenPhysicsEnabled && (
          <span className="recipe-provenance-item">
            <strong>Physics</strong> Density & heat adjusted
          </span>
        )}
      </div>
      <p className="recipe-provenance-disclaimer">
        Quality checks are automated signals, not a guarantee. Verify ingredients, labels, and preparation conditions.
      </p>
    </section>
  )
}

/**
 * Nutrition panel showing per-serving macros, USDA coverage/confidence indicator,
 * expandable micronutrients when available, and clear honest non-medical disclaimers.
 */
export function NutritionPanel({ recipe, onGoalAdaptClick }) {
  const overtrustFrictionEnabled = useFlag('nutrition-overtrust-friction')
  const nutrition = recipe?.nutrition
  const nutritionProvenance = recipe?.nutritionProvenance || recipe?.nutrition_provenance
  const coveragePct = typeof nutritionProvenance?.coverage_pct === 'number'
    ? Math.round(nutritionProvenance.coverage_pct)
    : typeof recipe?.provenance?.nutritionCoverage === 'number'
      ? Math.round(recipe.provenance.nutritionCoverage)
      : null
  const isEstimated = nutritionProvenance?.estimated ?? (coveragePct !== null && coveragePct < 80)
  const uncertainIngredients = nutritionProvenance?.uncertain_ingredients || []
  const groundedIngredients = nutritionProvenance?.grounded_ingredients || []
  const filledIngredients = nutritionProvenance?.filled_ingredients || []
  const ingredientTotal = recipe?.ingredients?.length
    || (groundedIngredients.length + filledIngredients.length + uncertainIngredients.length)
  const omittedIngredientCount = Math.max(0, ingredientTotal - groundedIngredients.length - filledIngredients.length)

  if (!nutrition && coveragePct === null) return null

  const calories = nutrition?.calories || nutrition?.energy || null
  const protein = nutrition?.proteinContent || nutrition?.protein || null
  const carbs = nutrition?.carbohydrateContent || nutrition?.carbohydrates || null
  const fat = nutrition?.fatContent || nutrition?.fat || null
  const fiber = nutrition?.fiberContent || nutrition?.fiber || null
  const sugar = nutrition?.sugarContent || nutrition?.sugar || null
  const sodium = nutrition?.sodiumContent || nutrition?.sodium || null

  const hasMacros = Boolean(calories || protein || carbs || fat)

  return (
    <section className="recipe-nutrition-panel" aria-label="Nutritional facts per serving">
      <div className="recipe-nutrition-header">
        <div>
          <h3>Estimated nutrition (per serving)</h3>
          <p className="recipe-nutrition-source">
            {filledIngredients.length > 0
              ? 'USDA FoodData Central matches + model estimates · Not medical or dietary advice'
              : 'Estimated from USDA FoodData Central matches · Not medical or dietary advice'}
          </p>
        </div>
        {coveragePct !== null && (
          <span className={`recipe-nutrition-coverage ${isEstimated ? 'recipe-nutrition-coverage--estimated' : 'recipe-nutrition-coverage--good'}`}>
            {coveragePct}% matched
          </span>
        )}
      </div>

      {filledIngredients.length > 0 && (
        <p className="recipe-nutrition-fill-summary">
          {groundedIngredients.length} of {ingredientTotal} ingredients from a food database. {filledIngredients.length} estimated. {omittedIngredientCount} omitted.
        </p>
      )}

      {(groundedIngredients.length > 0 || filledIngredients.length > 0) && (
        <ul className="recipe-nutrition-sources" aria-label="Nutrition ingredient sources">
          {groundedIngredients.map((ingredient) => (
            <li key={`grounded-${ingredient.index}-${ingredient.name}`}>
              <span>{ingredient.name}</span>
              <span className="recipe-nutrition-source-chip">USDA FoodData Central</span>
            </li>
          ))}
          {filledIngredients.map((ingredient) => (
            <li key={`filled-${ingredient.index}-${ingredient.name}`}>
              <span>{ingredient.name}</span>
              <span className="recipe-nutrition-source-chip recipe-nutrition-source-chip--estimate">
                Model estimate · not a lab value
              </span>
            </li>
          ))}
        </ul>
      )}

      {hasMacros && (
        <div className="recipe-nutrition-macros">
          {calories && (
            <div className="nutrition-macro-item">
              <span className="nutrition-macro-value">{calories}</span>
              <span className="nutrition-macro-label">Calories</span>
            </div>
          )}
          {protein && (
            <div className="nutrition-macro-item">
              <span className="nutrition-macro-value">{protein}</span>
              <span className="nutrition-macro-label">Protein</span>
            </div>
          )}
          {carbs && (
            <div className="nutrition-macro-item">
              <span className="nutrition-macro-value">{carbs}</span>
              <span className="nutrition-macro-label">Carbs</span>
            </div>
          )}
          {fat && (
            <div className="nutrition-macro-item">
              <span className="nutrition-macro-value">{fat}</span>
              <span className="nutrition-macro-label">Fat</span>
            </div>
          )}
        </div>
      )}

      {overtrustFrictionEnabled && (() => {
        const lights = computeTrafficLights(nutrition, nutritionProvenance)
        const confidence = computeNutritionConfidence(nutritionProvenance)
        return (
          <div className="recipe-nutrition-trust-wrap" aria-label="Nutrition trust indicators">
            <div className="recipe-nutrition-traffic-lights">
              <span className="nutrition-traffic-title">Traffic Lights (FSA{lights.estimated ? ' · estimated inputs' : ''}):</span>
              <span className={`nutrition-traffic-badge nutrition-traffic--${lights.fat.level}`}>
                Fat: {lights.fat.value}
              </span>
              <span className={`nutrition-traffic-badge nutrition-traffic--${lights.saturates.level}`}>
                Sat Fat: {lights.saturates.value}
              </span>
              <span className={`nutrition-traffic-badge nutrition-traffic--${lights.sugars.level}`}>
                Sugar: {lights.sugars.value}
              </span>
              <span className={`nutrition-traffic-badge nutrition-traffic--${lights.salt.level}`}>
                Salt: {lights.salt.value}
              </span>
            </div>
            {lights.hasRedLight && (
              <div className="nutrition-overtrust-warning" role="alert">
                <strong>Attention:</strong> One or more nutrients exceed daily guideline benchmarks. Review ingredient quantities carefully.
              </div>
            )}
            <div className="nutrition-confidence-pill">
              Confidence: <strong>{confidence.toUpperCase()}</strong>
            </div>
          </div>
        )
      })()}

      {(fiber || sugar || sodium) && (
        <div className="recipe-nutrition-micros">
          {fiber && <span><strong>Fiber:</strong> {fiber}</span>}
          {sugar && <span><strong>Sugar:</strong> {sugar}</span>}
          {sodium && <span><strong>Sodium:</strong> {sodium}</span>}
        </div>
      )}

      {uncertainIngredients.length > 0 && (
        <p className="recipe-nutrition-uncertain">
          Unmatched ingredients: {uncertainIngredients.map((u) => u.name).join(', ')}
        </p>
      )}

      {onGoalAdaptClick && (
        <button
          type="button"
          className="recipe-nutrition-adapt-btn"
          onClick={onGoalAdaptClick}
        >
          Align closer to nutrition goals
        </button>
      )}
    </section>
  )
}



export function AppetiteFriendlyTips({ constraints }) {
  const modes = constraints?.lifestyleModes || constraints?.lifestyle_modes || []
  if (!modes.includes('appetite_gentle')) return null

  return (
    <div className="process-safety-notice" style={{ backgroundColor: '#eaf4eb', borderLeftColor: '#7fbf91' }}>
      <strong>Appetite-friendly tips</strong>
      <p style={{ margin: '4px 0 0', fontSize: '0.9em' }}>
        • Pause if full; this recipe is designed to reheat well later.<br/>
        • Eat the protein components first if you have a smaller appetite.<br/>
        • <em>Not medical advice.</em>
      </p>
    </div>
  )
}

const dietStyleLabels = {
  vegan: 'Vegan',
  vegetarian: 'Vegetarian',
  pescatarian: 'Pescatarian',
  non_vegetarian: 'Non-vegetarian',
}

const provenanceSourceLabels = {
  user_set: 'from you',
  request_brief: 'from your request',
  clip_host_map: 'from the source host',
}

const forbiddenProvenanceCopy = /\b(?:authentic|traditional|real|original|certified)\b/i

function safeProvenanceLabel(value) {
  if (typeof value !== 'string') return ''
  const label = value.trim()
  return label && !forbiddenProvenanceCopy.test(label) ? label : ''
}

function requestedDietLabel(value) {
  const values = Array.isArray(value) ? value : value ? [value] : []
  return values
    .filter((item) => typeof item === 'string')
    .map((item) => (dietStyleLabels[item] || item.replace(/_/g, ' ')).toLocaleLowerCase('en-US'))
    .join(', ')
}

function IngredientEntityEvidence({ recipe }) {
  const styles = Array.isArray(recipe.derivedDietaryStyles) ? recipe.derivedDietaryStyles : []
  const comparison = recipe.dietaryComparison || {}
  const provenance = recipe.geoCultural
  const passingStyles = styles.filter((style) => dietStyleLabels[style])
  const primaryStyle = ['vegan', 'vegetarian', 'pescatarian', 'non_vegetarian']
    .find((style) => passingStyles.includes(style))
  const requestedLabel = requestedDietLabel(comparison.requestedDietary)
  const contextValues = [safeProvenanceLabel(provenance?.region), safeProvenanceLabel(provenance?.country)].filter(Boolean)
  const sourceLabel = provenanceSourceLabels[provenance?.source]
  const showContext = provenance?.source !== 'absent' && sourceLabel && contextValues.length > 0

  if (!primaryStyle && comparison.status !== 'not_verified' && !showContext) return null

  return (
    <div className="ingredient-entity-evidence" role="group" aria-label="Ingredient evidence">
      {primaryStyle && (
        <details className="ingredient-entity-disclosure">
          <summary className="ingredient-entity-chip">
            {dietStyleLabels[primaryStyle]} · derived from ingredients
          </summary>
          <p>
            Derived from ingredient categories using conservative culinary rules.
            {passingStyles.length > 1 && ` Also: ${passingStyles.filter((style) => style !== primaryStyle).map((style) => dietStyleLabels[style]).join(', ')}.`}
          </p>
          <p>Culinary label only; not an allergen certificate or medical advice.</p>
        </details>
      )}
      {comparison.status === 'not_verified' && requestedLabel && (
        <details className="ingredient-entity-disclosure">
          <summary className="ingredient-entity-chip">
            Requested {requestedLabel} · not verified
          </summary>
          {comparison.blockingLines?.length > 0 ? (
            <p>Needs review: {comparison.blockingLines.map((line) => line.name).filter(Boolean).join(', ')}.</p>
          ) : (
            <p>Ingredient evidence does not verify the requested culinary style.</p>
          )}
        </details>
      )}
      {showContext && (
        <span className="ingredient-entity-chip">
          Context: {contextValues.join(' · ')} · {sourceLabel}
        </span>
      )}
    </div>
  )
}

function IngredientEntityDisclosure({ entity }) {
  const attributes = entity?.attributes
  if (!attributes || typeof attributes !== 'object') return null
  const labels = {
    name: 'Name',
    state: 'State',
    quantity: 'Quantity',
    unit: 'Unit',
    size: 'Size',
    temperature: 'Temperature',
    dryFresh: 'Dry/fresh',
  }
  const values = Object.entries(labels)
    .filter(([key]) => attributes[key] !== null && attributes[key] !== undefined && attributes[key] !== '')
  if (values.length === 0) return null

  return (
    <details className="ingredient-entity-line-details">
      <summary>Ingredient details</summary>
      <dl>
        {values.map(([key, label]) => (
          <React.Fragment key={key}>
            <dt>{label}</dt>
            <dd>{String(attributes[key])}</dd>
          </React.Fragment>
        ))}
      </dl>
      {entity.parseStatus !== 'parsed' && <span>Some details remain unparsed.</span>}
    </details>
  )
}

// Pure display component — no state, no browser APIs.
// Safe to use with ReactDOMServer.renderToStaticMarkup.
// Props:
//   recipe       — recipe data object
//   onCookClick  — click handler for the Cook button (omitted in SSR)
//   cookBtnId    — optional id attr on the Cook button (for vanilla-JS hooks)
/**
 * Hero image. A URL that fails to load is dropped rather than left as a broken
 * image, and a generated recipe whose image failed says so instead of
 * silently showing nothing.
 */
export function RecipeImage({ recipe }) {
  const [failedSrc, setFailedSrc] = React.useState(null)
  const src = recipe.image || ''
  const loadFailed = Boolean(src) && failedSrc === src

  if (src && !loadFailed) {
    return (
      <img
        className="recipe-image"
        src={src}
        alt={recipe.name}
        onError={() => {
          console.warn('Recipe image failed to load:', src)
          setFailedSrc(src)
        }}
      />
    )
  }
  if (recipe.imageGenerationError || loadFailed) {
    return (
      <p className="recipe-image-unavailable" role="status">
        {recipe.imageGenerationError ? 'Image could not be generated for this recipe.' : 'Image unavailable.'}
      </p>
    )
  }
  return null
}

const ELEVATION_STYLE_LABELS = {
  chef_polish: "Chef's Polish",
  faster_smarter: 'Faster & Smarter',
  modern_fast: 'Faster & Smarter',
  modern_precision: 'Modern Precision',
  restaurant_depth: 'Restaurant Project',
}

const ELEVATION_CATEGORY_LABELS = {
  flavor_pairing: 'Flavor Pairing',
  technique: 'Technique',
  modern_equipment: 'Modern Gear',
  texture_finish: 'Texture Finish',
}

export function ElevationHighlights({ recipe, onRevertElevation }) {
  const changes = Array.isArray(recipe?.elevationChanges) ? recipe.elevationChanges : []
  const summary = typeof recipe?.elevationSummary === 'string' ? recipe.elevationSummary.trim() : ''
  if (!summary && changes.length === 0) return null

  const styleLabel = ELEVATION_STYLE_LABELS[recipe.elevationStyle] || 'Elevated'

  return (
    <details className="elevation-highlights" open>
      <summary className="elevation-highlights-summary">
        <span className="elevation-highlights-heading">
          <strong>What was elevated</strong>
          <span className="elevation-style-pill">{styleLabel}</span>
          {changes.length > 0 && (
            <span className="elevation-count-pill">
              {changes.length} upgrade{changes.length === 1 ? '' : 's'}
            </span>
          )}
        </span>
      </summary>
      <div className="elevation-highlights-body">
        {summary && <p className="elevation-highlights-lead">{summary}</p>}
        {changes.length > 0 && (
          <ul className="elevation-changes-list">
            {changes.map((change, idx) => (
              <li key={`${change.title || 'change'}-${idx}`} className="elevation-change-item">
                <div className="elevation-change-header">
                  <span className={`elevation-cat-badge elevation-cat-badge--${change.category || 'technique'}`}>
                    {ELEVATION_CATEGORY_LABELS[change.category] || 'Technique'}
                  </span>
                  {change.pantryMatch && (
                    <span className="elevation-pantry-badge">In your pantry</span>
                  )}
                  <strong>{change.title}</strong>
                </div>
                {change.whatChanged && <p className="elevation-change-what">{change.whatChanged}</p>}
                {change.whyItWorks && <p className="elevation-change-why"><em>Why:</em> {change.whyItWorks}</p>}
              </li>
            ))}
          </ul>
        )}
        {onRevertElevation && (
          <div className="elevation-highlights-actions">
            <button type="button" className="elevation-revert-btn" onClick={onRevertElevation}>
              Restore original recipe
            </button>
          </div>
        )}
      </div>
    </details>
  )
}

export default function RecipeCardDisplay({
  recipe,
  onCookClick,
  onRevertElevation,
  cookBtnId,
  primaryActions = null,
  utilityActions = null,
  onSelectSide,
  onCookTogether,
  pairedSides,
  pairingsPending = false,
  pairingsSectionRef,
  onGoalAdaptClick,
  profileDietary = [],
  onSelectTransform,
  onPlanTransform,
  plannedTransformIds = [],
}) {
  const completeMealComposerEnabled = useFlag('complete-meal-composer')
  const leftoverTransformCascadeEnabled = useFlag('leftover-transform-cascade')
  const instructions = (recipe.instructions || []).map((inst) => {
    if (typeof inst === 'string') return inst
    return inst.text || inst.name || JSON.stringify(inst)
  })

  const sourceBadge = sourceBadgeMap[recipe.source]
  const allergenSummary = recipe.allergenSummary
  const hardAllergens = recipe.appliedConstraints?.hardAllergens
    || recipe.appliedConstraints?.hard_allergens
    || []

  // ── Layout: classify checks so the recipe can lead and the checks collapse ──
  const allergenSeverity = allergenNoticeSeverity(allergenSummary, hardAllergens)
  const processSeverity = processNoticeSeverity(recipe.processSafetySummary)
  const pinAllergen = allergenSeverity === 'blocked' || allergenSeverity === 'review'
  const pinProcess = processSeverity === 'blocked' || processSeverity === 'template'
  const showAllergenInfo = allergenSeverity === 'info'
  const showProcessWarning = processSeverity === 'warning'

  const provenance = recipe.provenance || recipe.provenance_metadata
  const qualityBar = recipe.qualityBar || recipe.quality_bar
  const nutritionProvenance = recipe?.nutritionProvenance || recipe?.nutrition_provenance
  const coveragePct = typeof nutritionProvenance?.coverage_pct === 'number'
    ? Math.round(nutritionProvenance.coverage_pct)
    : typeof recipe?.provenance?.nutritionCoverage === 'number'
      ? Math.round(recipe.provenance.nutritionCoverage)
      : null

  const isAiRecipe = Boolean(
    provenance
      || recipe.source === 'ai_generated'
      || recipe.source === 'adapted'
      || recipe.generationMethod
  )
  const appetiteModes = recipe.appliedConstraints?.lifestyleModes
    || recipe.appliedConstraints?.lifestyle_modes
    || []
  const hasAppetiteTips = appetiteModes.includes('appetite_gentle')
  const hasAppliedConstraints = appliedConstraintLabels(recipe.appliedConstraints).length > 0
  const hasAdaptation = Boolean(recipe.substitutions?.length > 0 || recipe.adaptationNotes?.length > 0)
  const hasNutrition = Boolean(recipe.nutrition) || coveragePct !== null

  const hasChecks = showAllergenInfo || showProcessWarning || isAiRecipe
    || hasAppetiteTips || hasAppliedConstraints || hasAdaptation || hasNutrition

  const qualityScore = qualityBar?.score ?? provenance?.qualityScore
  const safetyFlagged = pinAllergen || pinProcess || showProcessWarning
  const ingredientSections = groupIngredientsBySection(recipe.ingredients || [])
  const hasIngredients = ingredientSections.length > 0
  const showCookAction = Boolean(onCookClick && instructions.length > 0)
  const hasPrimaryActions = showCookAction || Boolean(primaryActions)
  const hasHeaderActions = hasPrimaryActions || Boolean(utilityActions)
  const hasMeta = Boolean(
    recipe.prep_time
      || recipe.cook_time
      || recipe.recipe_yield
      || hasIngredients
      || (recipe.source_url && recipe.source !== 'ai_generated')
  )

  return (
    <>
      <div className="recipe-card-header">
        <div className="recipe-title-row">
          <h2 className="recipe-title">{recipe.name}</h2>
          {sourceBadge && (
            <span className="recipe-source-badge" style={{ backgroundColor: sourceBadge.color }}>
              {sourceBadge.label}
            </span>
          )}
        </div>
        {hasHeaderActions && (
          <div className="recipe-header-actions">
            {hasPrimaryActions && (
              <div className="recipe-primary-actions">
                {showCookAction && (
                  <button
                    id={cookBtnId}
                    type="button"
                    className="cook-btn"
                    onClick={onCookClick}
                    title="Step-by-step cooking mode"
                    aria-label="Start step-by-step cooking mode"
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M7 4v16l13-8L7 4z"/>
                    </svg>
                    Cook
                  </button>
                )}
                {primaryActions}
              </div>
            )}
            {utilityActions && (
              <div className="recipe-utility-actions">
                {utilityActions}
              </div>
            )}
          </div>
        )}
      </div>

      <RecipeImage recipe={recipe} />

      {recipe.description && (
        <p className="recipe-description">{recipe.description}</p>
      )}

      {/* Blocking / needs-review safety states stay pinned above the fold so a
          dangerous recipe is never hidden behind the collapsed checks. */}
      {pinAllergen && (
        <AllergenSafetyNotice summary={allergenSummary} hardAllergens={hardAllergens} />
      )}
      {pinProcess && (
        <ProcessSafetyNotice summary={recipe.processSafetySummary} />
      )}
      <UncertaintyBanner summary={recipe.uncertaintySummary} />

      {hasMeta && (
        <div className="recipe-meta">
          {recipe.prep_time && (
            <span className="recipe-meta-pill"><strong>Prep</strong> {parseDuration(recipe.prep_time)}</span>
          )}
          {recipe.cook_time && (
            <span className="recipe-meta-pill"><strong>Cook</strong> {parseDuration(recipe.cook_time)}</span>
          )}
          {recipe.recipe_yield && (
            <span className="recipe-meta-pill"><strong>Serves</strong> {recipe.recipe_yield}</span>
          )}
          {hasIngredients && (() => {
            const costInfo = estimateRecipeCost(recipe)
            return (
              <details className="recipe-meta-cost-disclosure">
                <summary className="recipe-meta-pill recipe-meta-pill--cost">
                  <strong>Est. Cost</strong> ${costInfo.estimatedCostPerServingUsd.toFixed(2)}/serving ({costInfo.costBand === 'low' ? '$' : costInfo.costBand === 'medium' ? '$$' : '$$$'})
                </summary>
                <p className="recipe-meta-cost-disclaimer">{costInfo.disclaimer}</p>
              </details>
            )
          })()}
          {recipe.source_url && recipe.source !== 'ai_generated' && (
            <a className="source-link" href={recipe.source_url} target="_blank" rel="noopener noreferrer">Source ↗</a>
          )}
        </div>
      )}

      <ElevationHighlights recipe={recipe} onRevertElevation={onRevertElevation} />

      {/* The recipe itself — ingredients and instructions lead the card. */}
      <div className="recipe-body">
        {hasIngredients && (
          <div className="recipe-section">
            <h3>Ingredients</h3>
            <IngredientEntityEvidence recipe={recipe} />
            {ingredientSections.map((section, sectionIdx) => {
              const list = (
                <ul>
                  {section.items.map(({ index, text }) => {
                    const entity = recipe.ingredientEntities?.find((item) => item.index === index)
                    return (
                      <li key={index}>
                        {text}
                        <IngredientEntityDisclosure entity={entity} />
                      </li>
                    )
                  })}
                </ul>
              )
              if (!section.title) {
                return <React.Fragment key={`section-${sectionIdx}`}>{list}</React.Fragment>
              }
              return (
                <div key={`section-${sectionIdx}`} className="recipe-ingredient-group">
                  <h4 className="recipe-ingredient-subheading">{section.title}</h4>
                  {list}
                </div>
              )
            })}
          </div>
        )}

        {instructions.length > 0 && (
          <div className="recipe-section">
            <h3>Instructions</h3>
            <ol>
              {instructions.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>
        )}
      </div>

      {/* Secondary checks collapse into a one-line summary so they don't crowd
          the recipe; expand for the full details. */}
      {hasChecks && (
        <details className="recipe-checks">
          <summary className="recipe-checks-summary">
            <span className="recipe-checks-title">Details &amp; checks</span>
            <span className="recipe-checks-chips">
              {(allergenSummary || recipe.processSafetySummary) && (
                <span className={`check-chip ${safetyFlagged ? 'check-chip--warn' : 'check-chip--ok'}`}>
                  Safety {safetyFlagged ? '⚠' : '✓'}
                </span>
              )}
              {typeof qualityScore === 'number' && (
                <span className="check-chip">Quality {Math.round(Number(qualityScore))}/100</span>
              )}
              {hasNutrition && (
                <span className="check-chip check-chip--ok">Nutrition ✓</span>
              )}
            </span>
          </summary>
          <div className="recipe-checks-body">
            {showAllergenInfo && (
              <AllergenSafetyNotice summary={allergenSummary} hardAllergens={hardAllergens} />
            )}
            {showProcessWarning && (
              <ProcessSafetyNotice summary={recipe.processSafetySummary} />
            )}
            <RecipeProvenance recipe={recipe} />
            <AppetiteFriendlyTips constraints={recipe.appliedConstraints} />
            {hasAppliedConstraints && (
              <div className="applied-constraints" aria-label="Applied generation constraints">
                <span className="applied-constraints-label">Personalized</span>
                {appliedConstraintLabels(recipe.appliedConstraints).map((label) => (
                  <span key={label} className="applied-constraint-chip">{label}</span>
                ))}
              </div>
            )}
            {hasAdaptation && (
              <section className="adaptation-summary" aria-label="Recipe adaptation details">
                <h3>What changed</h3>
                {recipe.substitutions?.length > 0 && (
                  <ul className="adaptation-substitutions">
                    {recipe.substitutions.map((change, index) => (
                      <li key={`${change.from || 'change'}-${index}`}>
                        <strong>{change.from}</strong> → {change.to}
                        {change.reason && <span>{change.reason}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {recipe.adaptationNotes?.length > 0 && (
                  <ul className="adaptation-notes">
                    {recipe.adaptationNotes.map((note, index) => <li key={`${note}-${index}`}>{note}</li>)}
                  </ul>
                )}
                {recipe.adapted_from && (
                  <div className="adaptation-lineage" style={{ margin: '8px 0', padding: '6px 10px', background: '#f5f5f5', borderRadius: '4px', fontSize: '0.85em' }}>
                    <span>🌱 <strong>Lineage:</strong> Adapted from original <em>{recipe.original_name || recipe.parent_recipe_name || 'recipe'}</em></span>
                    {recipe.adaptation_timestamp && (
                      <small style={{ display: 'block', color: '#666', marginTop: '2px' }}>
                        Variant generated on {new Date(recipe.adaptation_timestamp).toLocaleDateString()}
                      </small>
                    )}
                  </div>
                )}
              </section>
            )}
            <NutritionPanel recipe={recipe} onGoalAdaptClick={onGoalAdaptClick} />
          </div>
        </details>
      )}

      {completeMealComposerEnabled && recipe.generationMethod !== 'complete-meal-composer' && (() => {
        if (pairingsPending) {
          return (
            <section
              ref={pairingsSectionRef}
              className="complete-meal-section"
              aria-label="Complete the meal recommendations"
              aria-busy="true"
            >
              <div className="complete-meal-header">
                <div>
                  <h3>🍽️ Complete the Meal</h3>
                  <span className="complete-meal-tagline" role="status">
                    Creating a side, starch, and sauce for {recipe.name}…
                  </span>
                </div>
              </div>
            </section>
          )
        }
        const sides = pairedSides?.length > 0 ? pairedSides : composeMealSides(recipe, { hardAllergens })
        if (sides.length === 0) return null
        const allMealRecipes = [recipe, ...sides.map((s) => pairSideToRecipeObject(s, recipe))]

        return (
          <section ref={pairingsSectionRef} className="complete-meal-section" aria-label="Complete the meal recommendations">
            <div className="complete-meal-header">
              <div>
                <h3>🍽️ Complete the Meal</h3>
                <span className="complete-meal-tagline">Pairings & sides tailored to this dish</span>
              </div>
              {onCookTogether && (
                <button
                  type="button"
                  className="complete-meal-cook-all-btn"
                  onClick={() => onCookTogether(allMealRecipes)}
                  title="Prep and cook hero dish and paired sides together in multi-dish Navigator"
                >
                  🍳 Cook Entire Meal Together ({allMealRecipes.length} Dishes)
                </button>
              )}
            </div>
            <div className="complete-meal-grid">
              {sides.map((side) => {
                const sideRecipe = pairSideToRecipeObject(side, recipe)
                return (
                  <div key={side.id} className="complete-meal-card">
                    <div className="complete-meal-card-title">
                      <strong>{side.name}</strong>
                      <span className="complete-meal-pill">{side.type.replace('_', ' ')} · ~{(side.prepMinutes || 0) + (side.cookMinutes || 0)}m</span>
                    </div>
                    <p className="complete-meal-card-instruction">{side.description}</p>
                    <p className="complete-meal-card-ingredients">
                      <strong>{side.ingredients.length} ingredients · {side.instructions.length} steps</strong>
                    </p>
                    <div className="complete-meal-card-actions">
                      {onSelectSide && (
                        <button
                          type="button"
                          className="complete-meal-view-btn"
                          onClick={() => onSelectSide(sideRecipe)}
                        >
                          View Pairing Recipe ↗
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )
      })()}

      {leftoverTransformCascadeEnabled && recipe.generationMethod !== 'leftover-transform' && (() => {
        const dietary = Array.from(new Set([
          ...(Array.isArray(recipe.appliedConstraints?.dietary) ? recipe.appliedConstraints.dietary : []),
          ...(Array.isArray(profileDietary) ? profileDietary : []),
        ]))
        const transforms = suggestLeftoverTransforms(recipe, { hardAllergens, dietary })
        if (transforms.length === 0) return null
        return (
          <section className="leftover-cascade-section" aria-label="Next-day remix cascade">
            <div className="leftover-cascade-header">
              <h3>🔄 Transform Tomorrow</h3>
              <span className="leftover-cascade-tagline">Intentional next-day meals from these cooked components (not "leftovers again")</span>
            </div>
            <div className="leftover-cascade-grid">
              {transforms.map((t) => {
                const remixRecipe = transformToRecipeObject(t, recipe)
                const isPlanned = plannedTransformIds.includes(t.id)
                return (
                  <div key={t.id} className="leftover-cascade-card">
                    <div className="leftover-cascade-card-header">
                      <strong>{t.title}</strong>
                      <span className="leftover-cascade-pill">
                        ~{t.effortMin}m{t.yieldServings ? ` · ${t.yieldServings} servings` : ' effort'}
                      </span>
                    </div>
                    <p className="leftover-cascade-fresh">
                      <strong>Fresh finishers needed:</strong> {t.requiresFresh.join(', ')}
                    </p>
                    {Array.isArray(t.instructions) && t.instructions.length > 0 && (
                      <ol className="leftover-cascade-steps">
                        {t.instructions.map((step, idx) => (
                          <li key={idx}>{step}</li>
                        ))}
                      </ol>
                    )}
                    {(onSelectTransform || onPlanTransform) && (
                      <div className="leftover-cascade-actions">
                        {onSelectTransform && (
                          <button
                            type="button"
                            className="leftover-cascade-btn"
                            onClick={() => onSelectTransform(remixRecipe)}
                          >
                            View Remix Recipe ↗
                          </button>
                        )}
                        {onPlanTransform && (
                          <button
                            type="button"
                            className={`leftover-cascade-btn leftover-cascade-btn--plan${isPlanned ? ' is-planned' : ''}`}
                            onClick={() => onPlanTransform(remixRecipe, t.id)}
                          >
                            {isPlanned ? 'Planned for Tomorrow ✓' : 'Plan for Tomorrow'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )
      })()}
    </>
  )
}
