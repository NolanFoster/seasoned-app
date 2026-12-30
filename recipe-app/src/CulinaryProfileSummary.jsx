import React from 'react'

export default function CulinaryProfileSummary({ profile, loading, onOpen }) {
  const diet = profile?.diet_tags || []
  const allergens = profile?.hard_allergens || []
  const details = []
  if (profile?.nutrition_goals?.focus) details.push(profile.nutrition_goals.focus.replace(/_/g, ' '))
  if (profile?.max_cook_time_min && profile.max_cook_time_min !== 60) details.push(`${profile.max_cook_time_min} min`)
  if (profile?.budget_band === 'low') details.push('$ budget')
  if (profile?.budget_band === 'medium') details.push('$$ budget')
  if (profile?.units_pref === 'metric') details.push('Metric')

  return (
    <button type="button" className="culinary-profile-summary" disabled={loading} onClick={onOpen}>
      <span className="culinary-profile-summary-label">Kitchen profile</span>
      {loading ? <span>Loading…</span> : (
        <>
          {diet.slice(0, 3).map((tag) => <span key={tag} className="culinary-profile-chip">{tag.replace(/_/g, ' ')}</span>)}
          {allergens.length > 0 && <span className="culinary-profile-chip culinary-profile-chip--safety">{allergens.length} allergen{allergens.length === 1 ? '' : 's'} saved</span>}
          {details.map((detail) => <span key={detail} className="culinary-profile-chip">{detail}</span>)}
          <span className="culinary-profile-summary-edit">Edit</span>
        </>
      )}
    </button>
  )
}
