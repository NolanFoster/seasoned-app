import React from 'react';
import { render, screen } from '@testing-library/react';
import UncertaintyBanner from '../UncertaintyBanner.jsx';

function summaryWith(dimensions, level = 'high') {
  return { checked: true, level, dimensions };
}

describe('UncertaintyBanner accessibility', () => {
  it('does not use an assertive alert for a safety review banner', () => {
    render(
      <UncertaintyBanner
        summary={summaryWith({
          allergen_coverage: { level: 'low', reasons: ['allergen_coverage_partial'] },
        })}
      />
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Safety review recommended' })
    ).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveAccessibleName('Safety review recommended');
  });

  it('labels a non-safety banner by its real heading', () => {
    render(
      <UncertaintyBanner
        summary={summaryWith({
          nutrition: { level: 'medium', reasons: ['nutrition_is_estimated'] },
        })}
      />
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveAccessibleName('Some recipe details need review');
  });

  it('never shows a Checked badge while concerns are listed', () => {
    render(
      <UncertaintyBanner
        summary={summaryWith(
          {
            nutrition: { level: 'medium', reasons: ['nutrition_is_estimated'] },
            authenticity: { level: 'low', reasons: ['generated_content_not_independently_verified'] },
          },
          'high'
        )}
      />
    );

    expect(screen.queryByText('Checked')).not.toBeInTheDocument();
    expect(screen.getByText('Needs verification')).toBeInTheDocument();
  });
});
