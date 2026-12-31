/**
 * Design-token regression guard (#287).
 *
 * Ensures stylesheets in `recipe-app/src` consume shared custom properties for
 * stacking (`--z-*`), elevation (`--elev-*`), and semantic color/shape roles
 * rather than leaking raw magic numbers or referencing undefined variables.
 */
const fs = require('fs');
const path = require('path');

const srcDir = path.join(__dirname, '..');
const cssFiles = ['index.css', 'MealPlanner.css', 'PlanInterchange.css'];

function readCss(file) {
  return fs.readFileSync(path.join(srcDir, file), 'utf8');
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('design tokens in stylesheets (#287)', () => {
  const contents = Object.fromEntries(cssFiles.map((f) => [f, stripComments(readCss(f))]));

  const definedTokens = new Set();
  for (const css of Object.values(contents)) {
    for (const match of css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedTokens.add(match[1]);
    }
  }

  // An unclosed rule is valid nested CSS, so the build accepts it and silently
  // scopes every later rule to it. That once disabled Elevate and print styles.
  it.each(cssFiles)('%s closes every rule before the next top-level one', (file) => {
    let depth = 0;
    const nestedAtLineStart = [];
    contents[file].split('\n').forEach((line, index) => {
      if (depth > 0 && /^[.#@:a-z*][^;]*\{\s*$/.test(line)) nestedAtLineStart.push(`${index + 1}: ${line}`);
      for (const char of line) {
        if (char === '{') depth += 1;
        if (char === '}') depth -= 1;
      }
    });
    expect(nestedAtLineStart).toEqual([]);
    expect(depth).toBe(0);
  });

  it('defines core color, elevation, spacing, typography, radius, and z-index tokens in index.css', () => {
    const indexCss = contents['index.css'];
    const requiredTokens = [
      '--color-bg',
      '--color-surface',
      '--color-surface-container',
      '--color-surface-raised',
      '--color-on-surface',
      '--color-on-surface-variant',
      '--color-primary',
      '--color-on-primary',
      '--color-secondary',
      '--color-warning',
      '--color-error',
      '--elev-1',
      '--elev-2',
      '--elev-3',
      '--elev-4',
      '--radius-sm',
      '--radius-md',
      '--radius',
      '--radius-lg',
      '--z-content',
      '--z-content-raised',
      '--z-content-overlay',
      '--z-dropdown',
      '--z-sticky',
      '--z-drawer',
      '--z-modal',
      '--z-toast',
      '--z-system',
      '--z-system-elevated',
    ];
    for (const token of requiredTokens) {
      expect(indexCss).toContain(`${token}:`);
    }
  });

  it('has no undefined CSS custom property references across stylesheets', () => {
    const undefinedRefs = [];
    for (const [file, css] of Object.entries(contents)) {
      const lines = css.split('\n');
      lines.forEach((line, idx) => {
        for (const match of line.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
          if (!definedTokens.has(match[1])) {
            undefinedRefs.push(`${file}:${idx + 1} -> ${match[1]}`);
          }
        }
      });
    }
    expect(undefinedRefs).toEqual([]);
  });

  it('uses z-index tokens only (no magic numbers or hardcoded numeric fallbacks)', () => {
    const violations = [];
    for (const [file, css] of Object.entries(contents)) {
      const lines = css.split('\n');
      lines.forEach((line, idx) => {
        const match = line.match(/z-index\s*:\s*([^;]+);/);
        if (match) {
          const val = match[1].trim();
          if (!/^var\(--[a-zA-Z0-9_-]+\)$/.test(val)) {
            violations.push(`${file}:${idx + 1} -> z-index: ${val}`);
          }
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('uses elevation tokens (--elev-*) for all non-ring drop shadows', () => {
    const violations = [];
    for (const [file, css] of Object.entries(contents)) {
      const lines = css.split('\n');
      lines.forEach((line, idx) => {
        const match = line.match(/box-shadow\s*:\s*([^;]+);/);
        if (!match) return;
        const val = match[1].trim();
        const isAllowed =
          val === 'none' ||
          val === 'none !important' ||
          /^var\(--elev-[a-z0-9-]+\)$/.test(val) ||
          // Focus rings, inset hairlines, and keyframe glows
          val.startsWith('inset ') ||
          /^0 0 0 /.test(val);
        if (!isAllowed) {
          violations.push(`${file}:${idx + 1} -> box-shadow: ${val}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
