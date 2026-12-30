import { formatIngredientLine, isHttpUrl, parseIngredientHeader, renderRecipeCard } from './renderRecipeCard.js';

// Generate the HTML template for the recipe page
export function generateRecipeHTML(recipe) {
  // Normalise field aliases so RecipeCardDisplay always gets the canonical names
  const normalised = {
    ...recipe,
    name: recipe.name || recipe.title || 'Untitled Recipe',
    prep_time: recipe.prep_time || recipe.prepTime,
    cook_time: recipe.cook_time || recipe.cookTime,
    recipe_yield: recipe.recipe_yield || recipe.recipeYield || recipe.yield,
    image: recipe.image || recipe.image_url || recipe.imageUrl,
    source_url: recipe.source_url || recipe.sourceUrl || recipe.url,
  };

  const name = normalised.name;
  const description = normalised.description || '';
  const imageUrl = normalised.image || '';
  const prepTime = normalised.prep_time;
  const cookTime = normalised.cook_time;
  const ingredients = normalised.ingredients || [];
  const instructions = normalised.instructions || [];
  const rawVideoUrl = recipe.video_url || recipe.videoUrl || '';
  const videoUrl = isHttpUrl(rawVideoUrl) ? rawVideoUrl : '';

  // Compute total cook duration for wake lock auto-off
  const recipeDurationMins = parseDurationToMinutes(prepTime) + parseDurationToMinutes(cookTime);

  // SSR the recipe card using the shared React component
  const cardHTML = renderRecipeCard(normalised);

  // Generate the HTML
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(name)} - Recipe</title>
  <meta name="description" content="${escapeHtml(description || `View the recipe for ${name}`)}">

  <!-- Open Graph meta tags for social sharing -->
  <meta property="og:title" content="${escapeHtml(name)}">
  <meta property="og:description" content="${escapeHtml(description || `View the recipe for ${name}`)}">
  <meta property="og:type" content="website">
  ${imageUrl ? `<meta property="og:image" content="${escapeHtml(imageUrl)}">` : ''}

  <!-- Twitter Card meta tags -->
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(name)}">
  <meta name="twitter:description" content="${escapeHtml(description || `View the recipe for ${name}`)}">
  ${imageUrl ? `<meta name="twitter:image" content="${escapeHtml(imageUrl)}">` : ''}

  <style>${generateStyles()}</style>
</head>
<body>
  <div class="page-wrapper">
    ${cardHTML}
    ${videoUrl ? `<div class="page-video-link"><a href="${escapeHtml(videoUrl)}" target="_blank" rel="noopener noreferrer">Watch Video ↗</a></div>` : ''}
    <!-- Wake lock: floating button, touch devices only (CSS media query) -->
    <button class="wake-lock-float" id="wake-lock-btn" title="Keep screen on while cooking" aria-label="Keep screen on">
      <span id="wake-lock-icon">🌙</span>
    </button>
  </div>
  
  <script>
    // Share / copy — human action on this page; agents only hand out the URL.
    (function() {
      var btn = document.getElementById('share-btn');
      if (!btn) return;
      var status = document.createElement('span');
      status.className = 'share-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      btn.insertAdjacentElement('afterend', status);

      function announce(message) {
        status.textContent = message;
        window.setTimeout(function() {
          if (status.textContent === message) status.textContent = '';
        }, 2000);
      }

      function copyLink(url) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(url).then(function() {
            announce('Link copied');
          });
        }
        return new Promise(function(resolve, reject) {
          try {
            var input = document.createElement('textarea');
            input.value = url;
            input.setAttribute('readonly', '');
            input.style.position = 'fixed';
            input.style.left = '-9999px';
            document.body.appendChild(input);
            input.select();
            var ok = document.execCommand('copy');
            document.body.removeChild(input);
            if (ok) {
              announce('Link copied');
              resolve();
            } else {
              reject(new Error('copy failed'));
            }
          } catch (err) {
            reject(err);
          }
        });
      }

      btn.addEventListener('click', function() {
        var url = window.location.href;
        var title = ${scriptJson(name)};
        if (navigator.share) {
          navigator.share({ title: title, url: url }).catch(function(err) {
            // Closing the share sheet is a decision not to share, not a failure.
            if (err && err.name === 'AbortError') return;
            copyLink(url).catch(function() {
              announce('Could not copy link');
            });
          });
          return;
        }
        copyLink(url).catch(function() {
          announce('Could not copy link');
        });
      });
    })();

    // Wake Lock
    (function() {
      var btn = document.getElementById('wake-lock-btn');
      var icon = document.getElementById('wake-lock-icon');
      if (!btn) return;

      if (!('wakeLock' in navigator)) {
        btn.style.display = 'none';
        return;
      }

      var wakeLock = null;
      var wakeLockTimer = null;
      var recipeDurationMins = ${recipeDurationMins};

      function setActive(active) {
        if (active) {
          btn.classList.add('active');
          btn.title = 'Screen is staying on – tap to disable';
          icon.textContent = '☀️';
        } else {
          btn.classList.remove('active');
          btn.title = 'Keep screen on while cooking';
          icon.textContent = '🌙';
        }
      }

      function releaseWakeLock() {
        clearTimeout(wakeLockTimer);
        wakeLockTimer = null;
        if (wakeLock) { wakeLock.release(); wakeLock = null; }
        setActive(false);
      }

      async function acquireWakeLock() {
        try {
          wakeLock = await navigator.wakeLock.request('screen');
          setActive(true);
          var autoOff = recipeDurationMins > 0 ? recipeDurationMins + 15 : 0;
          if (autoOff > 0) {
            wakeLockTimer = setTimeout(releaseWakeLock, autoOff * 60 * 1000);
          }
          wakeLock.addEventListener('release', function() {
            wakeLock = null;
            setActive(false);
          });
        } catch(e) {
          console.error('Wake Lock failed:', e);
          setActive(false);
        }
      }

      btn.addEventListener('click', function() {
        if (wakeLock) { releaseWakeLock(); } else { acquireWakeLock(); }
      });

      document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible' && !wakeLock && btn.classList.contains('active')) {
          acquireWakeLock();
        }
      });
    })();

    // ── Cooking Navigator ──────────────────────────────────────────────────────
    (function() {
      var cookBtn = document.getElementById('cook-btn');
      if (!cookBtn) return;

      var rawIngredients = ${scriptJson(
        ingredients
          .filter(ing => ing != null && !parseIngredientHeader(ing))
          .map(ing => formatIngredientLine(ing))
      )};
      var rawInstructions = ${scriptJson(
        instructions.map(inst => typeof inst === 'string' ? inst : (inst.text || inst.name || String(inst)))
      )};

      var currentStep = 0;
      var cnTimers = {};
      var cnSoundIntervals = {};
      var cnSoundTimeouts = {};
      var cnAudioCtx = null;
      var originalTitle = document.title;

      function getOrUnlockAudioContext() {
        try {
          var AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (!AudioCtx) return null;
          if (!cnAudioCtx || cnAudioCtx.state === 'closed') {
            cnAudioCtx = new AudioCtx();
          }
          if (cnAudioCtx.state === 'suspended' && typeof cnAudioCtx.resume === 'function') {
            var res = cnAudioCtx.resume();
            if (res && typeof res.catch === 'function') res.catch(function() {});
          }
          return cnAudioCtx;
        } catch(e) {
          return null;
        }
      }

      function closeAudioContext() {
        if (cnAudioCtx && cnAudioCtx.state !== 'closed' && typeof cnAudioCtx.close === 'function') {
          try {
            var res = cnAudioCtx.close();
            if (res && typeof res.catch === 'function') res.catch(function() {});
          } catch(e) {}
        }
        cnAudioCtx = null;
      }

      function playBeep() {
        try {
          var ctx = getOrUnlockAudioContext();
          if (!ctx) return;
          var osc = ctx.createOscillator();
          var gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.frequency.value = 800;
          osc.type = 'sine';
          gain.gain.setValueAtTime(0.3, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.6);
          osc.start(ctx.currentTime);
          osc.stop(ctx.currentTime + 0.6);
        } catch(e) {}
      }

      function startRepeatingSound(id) {
        clearInterval(cnSoundIntervals[id]);
        clearTimeout(cnSoundTimeouts[id]);
        playBeep();
        cnSoundIntervals[id] = setInterval(playBeep, 2000);
        cnSoundTimeouts[id] = setTimeout(function() {
          clearInterval(cnSoundIntervals[id]);
          delete cnSoundIntervals[id];
          delete cnSoundTimeouts[id];
        }, 120000);
      }

      function stopSound(id) {
        clearInterval(cnSoundIntervals[id]);
        delete cnSoundIntervals[id];
        clearTimeout(cnSoundTimeouts[id]);
        delete cnSoundTimeouts[id];
      }

      function syncDocumentTitle() {
        var ids = Object.keys(cnTimers);
        if (!ids.length) {
          document.title = originalTitle;
          return;
        }
        var doneTimer = null;
        var runningFeatured = null;
        var fallbackTimer = null;
        ids.forEach(function(id) {
          var t = cnTimers[id];
          if (!t) return;
          if (!fallbackTimer) fallbackTimer = t;
          if (t.isDone && !doneTimer) doneTimer = t;
          if (!t.isDone && !t.isPaused) {
            if (!runningFeatured || t.remainingSeconds < runningFeatured.remainingSeconds) {
              runningFeatured = t;
            }
          }
        });
        if (doneTimer) {
          document.title = originalTitle ? ('⏰ ' + doneTimer.label + ' done — ' + originalTitle) : ('⏰ ' + doneTimer.label + ' done');
          return;
        }
        var featured = runningFeatured || fallbackTimer;
        if (featured) {
          var prefix = (featured.isPaused ? '⏸ ' : '⏱ ') + fmtTime(featured.remainingSeconds) + ' ' + featured.label;
          document.title = originalTitle ? (prefix + ' — ' + originalTitle) : prefix;
        }
      }

      // Use [0-9] instead of \d and space literals instead of \s —
      // template-literal escape processing strips backslashes in the output.
      var TIME_RE = /([0-9]+)(?:-([0-9]+))? *(second|minute|min|hour|hr)s?/gi;
      var QTY_RE = /^([0-9][0-9/.,]*|[¼½¾⅓⅔⅛⅜⅝⅞]|tbsp|tsp|cup|oz|lb|g|kg|ml|l|liter|litre|tablespoon|teaspoon|pinch|handful|bunch|clove|cloves|can|cans|slice|slices|piece|pieces|sprig|sprigs)s?$/i;

      function parseTimers(text) {
        TIME_RE.lastIndex = 0;
        var out = [], m;
        while ((m = TIME_RE.exec(text)) !== null) {
          var n = m[2] != null ? parseInt(m[2]) : parseInt(m[1]);
          var u = m[3].toLowerCase();
          var secs = u === 'second' ? n : (u === 'hour' || u === 'hr') ? n * 3600 : n * 60;
          out.push({ start: m.index, end: m.index + m[0].length, label: m[0], seconds: secs });
        }
        return out;
      }

      function matchIngredients(stepText) {
        var lower = stepText.toLowerCase();
        return rawIngredients.map(function(ing) {
          var tokens = ing.toLowerCase().split(' ');
          var nameTokens = tokens.filter(function(t) { return !QTY_RE.test(t); });
          var relevant = nameTokens.length > 0 && nameTokens.some(function(t) { return t.length > 2 && lower.indexOf(t) !== -1; });
          return { text: ing, relevant: relevant };
        });
      }

      function esc(s) {
        return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }

      function fmtTime(secs) {
        var m = Math.floor(secs / 60), s = secs % 60;
        return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
      }

      function buildStepHTML(stepText, stepIdx) {
        var timers = parseTimers(stepText);
        if (!timers.length) return esc(stepText);
        var html = '', cursor = 0;
        timers.forEach(function(t, mi) {
          if (t.start > cursor) html += esc(stepText.slice(cursor, t.start));
          var id = 'cn-t-' + stepIdx + '-' + mi;
          var active = !!cnTimers[id];
          // Use data-cn-action — no quoted string args needed in event handlers
          html += '<button class="cn-timer-btn' + (active ? ' cn-timer-btn--active' : '') + '"' +
            ' data-cn-action="timer-start" data-cn-id="' + id +
            '" data-label="' + esc(t.label) + '" data-secs="' + t.seconds + '"' +
            (active ? ' disabled' : '') + '>&#9201; ' + esc(t.label) + '</button>';
          cursor = t.end;
        });
        if (cursor < stepText.length) html += esc(stepText.slice(cursor));
        return html;
      }

      function buildTimerAlert() {
        var doneLabels = [];
        Object.keys(cnTimers).forEach(function(id) {
          var t = cnTimers[id];
          if (t && t.isDone) doneLabels.push(t.label + ' timer finished');
        });
        if (!doneLabels.length) return '';
        return '<div class="sr-only" role="alert" aria-live="assertive" aria-atomic="true">' + esc(doneLabels.join('. ')) + '</div>';
      }

      function buildTimerStrip() {
        var ids = Object.keys(cnTimers);
        if (!ids.length) return '';
        var html = buildTimerAlert() + '<div class="cn-timer-strip">';
        ids.forEach(function(id) {
          var t = cnTimers[id];
          var cls = 'cn-timer-pill' + (t.isPaused ? ' cn-timer-pill--paused' : '') + (t.isDone ? ' cn-timer-pill--done' : '');
          html += '<div class="' + cls + '">';
          html += '<span class="cn-timer-pill-label">' + esc(t.label) + '</span>';
          html += '<span class="cn-timer-pill-time" id="cn-pt-' + id + '">' + fmtTime(t.remainingSeconds) + '</span>';
          if (t.isDone) {
            html += '<button class="cn-timer-pill-action" data-cn-action="timer-stop" data-cn-id="' + id + '" aria-label="Dismiss ' + esc(t.label) + ' timer">&#10003;</button>';
          } else if (t.isPaused) {
            html += '<button class="cn-timer-pill-action" data-cn-action="timer-resume" data-cn-id="' + id + '" aria-label="Resume ' + esc(t.label) + ' timer">&#9654;&#xFE0E;</button>';
          } else {
            html += '<button class="cn-timer-pill-action" data-cn-action="timer-pause" data-cn-id="' + id + '" aria-label="Pause ' + esc(t.label) + ' timer">&#9208;&#xFE0E;</button>';
          }
          html += '<button class="cn-timer-pill-stop" data-cn-action="timer-stop" data-cn-id="' + id + '" aria-label="Stop ' + esc(t.label) + ' timer">&#10005;</button>';
          html += '</div>';
        });
        return html + '</div>';
      }

      function render() {
        var overlay = document.getElementById('cn-overlay');
        if (!overlay) return;
        var total = rawInstructions.length;
        var stepText = rawInstructions[currentStep] || '';
        var chips = matchIngredients(stepText);
        var pct = ((currentStep + 1) / total * 100).toFixed(1);
        var html = buildTimerStrip();
        html += '<div class="cn-progress-bar"><div class="cn-progress-fill" style="width:' + pct + '%"></div></div>';
        html += '<div class="cn-header"><span class="cn-step-counter">Step ' + (currentStep + 1) + ' of ' + total + '</span>' +
          '<button class="cn-close-btn" data-cn-action="close">&#10005;</button></div>';
        html += '<div class="cn-step-body"><p class="cn-step-text">' + buildStepHTML(stepText, currentStep) + '</p></div>';
        if (chips.length) {
          html += '<div class="cn-ingredients"><span class="cn-ingredients-label">Ingredients this step</span><div class="cn-ingredient-chips">';
          chips.forEach(function(c) {
            html += '<span class="cn-ingredient-chip' + (c.relevant ? ' cn-ingredient-chip--active' : '') + '">' + esc(c.text) + '</span>';
          });
          html += '</div></div>';
        }
        html += '<div class="cn-nav">' +
          '<button class="cn-nav-btn cn-nav-btn--prev" data-cn-action="prev"' + (currentStep === 0 ? ' disabled' : '') + '>&#8592; Prev</button>' +
          '<button class="cn-nav-btn cn-nav-btn--next" data-cn-action="next"' + (currentStep === total - 1 ? ' disabled' : '') + '>Next &#8594;</button>' +
          '</div>';
        overlay.innerHTML = html;
      }

      function syncTimer(id) {
        var t = cnTimers[id];
        if (!t || t.isPaused || t.isDone) return false;
        var now = Date.now();
        var endsAt = t.endsAt != null ? t.endsAt : (now + t.remainingSeconds * 1000);
        t.endsAt = endsAt;
        var rem = Math.max(0, Math.ceil((endsAt - now) / 1000));
        t.remainingSeconds = rem;
        var el = document.getElementById('cn-pt-' + id);
        if (el) el.textContent = fmtTime(rem);
        if (rem <= 0) {
          clearInterval(t.intervalId);
          t.intervalId = null;
          t.isDone = true;
          startRepeatingSound(id);
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate([200, 100, 200]); } catch(e) {}
          }
          syncDocumentTitle();
          render();
          return true;
        }
        syncDocumentTitle();
        return false;
      }

      function syncAllTimers() {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        Object.keys(cnTimers).forEach(function(id) {
          syncTimer(id);
        });
      }

      function startCnTimerInterval(id) {
        var t = cnTimers[id];
        if (!t) return;
        clearInterval(t.intervalId);
        t.intervalId = setInterval(function() {
          syncTimer(id);
        }, 1000);
      }

      document.addEventListener('visibilitychange', syncAllTimers);
      window.addEventListener('focus', syncAllTimers);

      // Single delegated listener on overlay — avoids inline onclick with quoted args
      function handleOverlayClick(e) {
        var btn = e.target.closest('[data-cn-action]');
        if (!btn || btn.disabled) return;
        var action = btn.getAttribute('data-cn-action');
        var id = btn.getAttribute('data-cn-id');
        if (action === 'close') {
          Object.keys(cnTimers).forEach(function(tid) { clearInterval(cnTimers[tid].intervalId); stopSound(tid); });
          cnTimers = {};
          closeAudioContext();
          syncDocumentTitle();
          var ov = document.getElementById('cn-overlay');
          if (ov) ov.remove();
        } else if (action === 'prev') {
          if (currentStep > 0) { currentStep--; render(); }
        } else if (action === 'next') {
          if (currentStep < rawInstructions.length - 1) { currentStep++; render(); }
        } else if (action === 'timer-start') {
          if (cnTimers[id]) return;
          getOrUnlockAudioContext();
          var label = btn.getAttribute('data-label');
          var secs = Math.max(0, parseInt(btn.getAttribute('data-secs')) || 0);
          var endsAt = Date.now() + secs * 1000;
          cnTimers[id] = { label: label, remainingSeconds: secs, endsAt: endsAt, isPaused: false, isDone: secs <= 0, intervalId: null };
          if (secs <= 0) {
            startRepeatingSound(id);
            if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
              try { navigator.vibrate([200, 100, 200]); } catch(err) {}
            }
          } else {
            startCnTimerInterval(id);
          }
          syncDocumentTitle();
          render();
        } else if (action === 'timer-pause') {
          if (cnTimers[id]) {
            var pt = cnTimers[id];
            clearInterval(pt.intervalId);
            pt.intervalId = null;
            if (pt.endsAt != null) {
              pt.remainingSeconds = Math.max(0, Math.ceil((pt.endsAt - Date.now()) / 1000));
            }
            pt.endsAt = null;
            pt.isPaused = true;
            syncDocumentTitle();
            render();
          }
        } else if (action === 'timer-resume') {
          var t = cnTimers[id];
          if (!t) return;
          getOrUnlockAudioContext();
          t.isPaused = false;
          if (t.remainingSeconds <= 0) {
            t.remainingSeconds = 0;
            t.endsAt = null;
            t.isDone = true;
            startRepeatingSound(id);
            if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
              try { navigator.vibrate([200, 100, 200]); } catch(err) {}
            }
          } else {
            t.endsAt = Date.now() + t.remainingSeconds * 1000;
            startCnTimerInterval(id);
          }
          syncDocumentTitle();
          render();
        } else if (action === 'timer-stop') {
          if (cnTimers[id]) { clearInterval(cnTimers[id].intervalId); delete cnTimers[id]; stopSound(id); syncDocumentTitle(); render(); }
        }
      }

      cookBtn.addEventListener('click', function() {
        currentStep = 0;
        var existing = document.getElementById('cn-overlay');
        if (existing) existing.remove();
        var overlay = document.createElement('div');
        overlay.className = 'cn-overlay';
        overlay.id = 'cn-overlay';
        overlay.addEventListener('click', handleOverlayClick);
        document.querySelector('.recipe-card').appendChild(overlay);
        render();
      });
    })();
  </script>
</body>
</html>`;
}

// Server-side duration parser (minutes) for wake lock auto-off
function parseDurationToMinutes(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  const str = String(val).trim().toUpperCase();
  if (!str.startsWith('PT') && !str.startsWith('P')) return 0;
  let mins = 0;
  const h = str.match(/(\d+)H/); if (h) mins += parseInt(h[1]) * 60;
  const m = str.match(/(\d+)M/); if (m) mins += parseInt(m[1]);
  return mins;
}

// JSON for an inline <script>. The HTML parser ends the script at "</script>"
// even inside a string literal, so "<" must never appear in the output.
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Server-side HTML escaping
function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Generate the complete CSS styles
function generateStyles() {
  return `
    /* Reset and Base Styles */
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    :root {
      --bg: #0d1a0f;
      --surface: #142016;
      --surface2: #1b2c1d;
      --border: #2a3d2c;
      --text: #e8f0e4;
      --text-muted: #7a9b80;
      --accent: #c8a96e;
      --radius: 14px;
      --radius-sm: 8px;
    }

    html, body {
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 15px;
      line-height: 1.5;
    }

    /* Page wrapper — centers the card like the recipe-app */
    .page-wrapper {
      min-height: 100vh;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 40px 16px 60px;
      background:
        radial-gradient(ellipse 60% 40% at 50% -10%, rgba(91,184,122,0.08) 0%, transparent 70%),
        var(--bg);
    }

    /* Recipe Card */
    .recipe-card {
      width: 100%;
      max-width: 720px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      position: relative;
    }

    /* Card Header */
    .recipe-card-header {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 20px 20px 16px;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }

    /* Title row — matches RecipeCardDisplay structure */
    .recipe-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 1;
      min-width: 0;
      flex-wrap: wrap;
    }

    .recipe-title {
      font-size: 1.375rem;
      font-weight: 700;
      line-height: 1.3;
      color: var(--text);
      min-width: 0;
    }

    .recipe-source-badge {
      flex-shrink: 0;
      padding: 2px 10px;
      border-radius: 99px;
      font-size: 0.75rem;
      font-weight: 600;
      color: #fff;
      white-space: nowrap;
    }

    /* Source link inside recipe-meta */
    .recipe-meta a {
      color: var(--accent);
      text-decoration: none;
      font-size: 0.875rem;
      font-weight: 500;
      padding: 3px 8px;
    }
    .recipe-meta a:hover {
      text-decoration: underline;
    }

    /* Page-level video link */
    .page-video-link {
      max-width: 720px;
      margin: 8px auto 0;
      padding: 0 16px;
      text-align: right;
    }
    .page-video-link a {
      color: var(--accent);
      text-decoration: none;
      font-size: 0.875rem;
    }
    .page-video-link a:hover { text-decoration: underline; }

    /* Recipe Image */
    .recipe-image {
      width: 100%;
      max-height: 300px;
      object-fit: cover;
      display: block;
    }

    /* Description */
    .recipe-description {
      padding: 16px 20px 0;
      font-size: 0.9375rem;
      color: var(--text-muted);
      line-height: 1.6;
    }

    /* Calibrated uncertainty notice */
    .recipe-uncertainty-banner {
      margin: 12px 20px;
      padding: 12px 14px;
      border: 1px solid rgba(232, 200, 122, 0.7);
      border-radius: 10px;
      color: var(--text);
      background: rgba(232, 200, 122, 0.1);
      font-size: 0.85rem;
      line-height: 1.45;
    }
    .recipe-uncertainty-banner--safety {
      border-color: rgba(235, 126, 126, 0.75);
      background: rgba(180, 54, 54, 0.18);
    }
    .recipe-uncertainty-banner p { margin: 5px 0 0; }

    /* Meta pills */
    .recipe-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
      padding: 14px 20px;
      font-size: 0.875rem;
      color: var(--text-muted);
      border-bottom: 1px solid var(--border);
    }

    .recipe-meta-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--surface2);
      border-radius: 99px;
      padding: 3px 10px;
      font-size: 0.85rem;
    }

    .recipe-meta-pill strong {
      color: var(--text);
    }

    .meta-link {
      color: var(--accent);
      text-decoration: none;
      padding: 3px 10px;
    }
    .meta-link:hover {
      text-decoration: underline;
    }

    /* Recipe Body — two-column grid */
    .recipe-body {
      display: grid;
      grid-template-columns: 1fr 2fr;
    }

    @media (max-width: 560px) {
      .recipe-body {
        grid-template-columns: 1fr;
      }
    }

    .recipe-section {
      padding: 20px;
    }
    .recipe-section + .recipe-section {
      border-left: 1px solid var(--border);
    }

    @media (max-width: 560px) {
      .recipe-section + .recipe-section {
        border-left: none;
        border-top: 1px solid var(--border);
      }
    }

    .recipe-section h3 {
      font-size: 0.75rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--text-muted);
      margin-bottom: 12px;
      border-top: 1px solid var(--border);
      padding-top: 12px;
    }

    .recipe-section:first-child h3 {
      border-top: none;
      padding-top: 0;
    }

    .recipe-section ul,
    .recipe-section ol {
      padding-left: 18px;
    }

    .recipe-section li {
      font-size: 0.9rem;
      line-height: 1.75;
      color: var(--text);
      margin-bottom: 6px;
    }

    .recipe-ingredient-group {
      margin-top: 16px;
    }

    .recipe-ingredient-group:first-of-type {
      margin-top: 0;
    }

    .recipe-section ul + .recipe-ingredient-group {
      margin-top: 16px;
    }

    .recipe-ingredient-subheading {
      font-size: 0.875rem;
      font-weight: 700;
      color: var(--text);
      margin-bottom: 8px;
      padding-bottom: 4px;
      border-bottom: 1px solid var(--border);
    }

    /* Wake Lock — floating button, touch devices only */
    .wake-lock-float {
      display: none;
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 50;
      width: 44px;
      height: 44px;
      align-items: center;
      justify-content: center;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 50%;
      cursor: pointer;
      font-size: 1.25rem;
      box-shadow: 0 2px 12px rgba(0,0,0,0.4);
      transition: background 0.2s, box-shadow 0.2s;
    }
    @media (hover: none) and (pointer: coarse) {
      .wake-lock-float { display: flex; }
    }
    .wake-lock-float.active {
      background: rgba(255, 200, 0, 0.15);
      border-color: rgba(255, 200, 0, 0.4);
      box-shadow: 0 0 12px rgba(255, 200, 0, 0.4);
    }

    /* ── Share / Cook ── */
    .share-btn,
    .cook-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-left: auto;
      padding: 7px 14px;
      border-radius: var(--radius-sm);
      font-size: 0.875rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    .share-btn {
      background: rgba(122, 162, 200, 0.12);
      border: 1px solid rgba(122, 162, 200, 0.35);
      color: #7aa2c8;
    }
    .share-btn:hover {
      background: rgba(122, 162, 200, 0.22);
    }
    .share-btn:focus-visible,
    .cook-btn:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 2px;
    }
    .share-btn ~ .cook-btn {
      margin-left: 0;
    }
    .share-status {
      align-self: center;
      font-size: 0.8rem;
      color: var(--text-muted);
      min-width: 4.5rem;
    }
    .cook-btn {
      background: rgba(91,184,122,0.12);
      border: 1px solid rgba(91,184,122,0.3);
      color: #5bb87a;
    }
    .cook-btn:hover {
      background: rgba(91,184,122,0.22);
    }

    /* ── CookingNavigator ── */
    @keyframes cn-slide-up {
      from { opacity: 0; transform: translateY(24px) scale(0.98); }
      to   { opacity: 1; transform: translateY(0) scale(1); }
    }

    .cn-overlay {
      position: fixed;
      inset: 0;
      background: var(--surface);
      z-index: 200;
      display: flex;
      flex-direction: column;
      animation: cn-slide-up 0.28s ease;
    }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    .cn-timer-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding: 12px 16px;
      background: var(--surface2);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .cn-timer-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      background: rgba(200,169,110,0.12);
      border: 1px solid rgba(200,169,110,0.35);
      border-radius: 99px;
      font-size: 0.8rem;
      color: var(--accent);
      animation: cn-timer-pulse 2s ease-in-out infinite;
    }

    @keyframes cn-timer-pulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(200,169,110,0); }
      50%       { box-shadow: 0 0 0 3px rgba(200,169,110,0.25); }
    }

    .cn-timer-pill.cn-timer-pill--paused {
      animation: none;
      opacity: 0.65;
    }

    .cn-timer-pill.cn-timer-pill--done {
      border-color: #5bb87a;
      color: #5bb87a;
      background: rgba(91,184,122,0.1);
      animation: none;
    }

    .cn-timer-pill-label { font-weight: 500; }

    .cn-timer-pill-time {
      font-variant-numeric: tabular-nums;
      font-weight: 700;
      letter-spacing: 0.03em;
    }

    .cn-timer-pill-action,
    .cn-timer-pill-stop {
      background: none;
      border: none;
      cursor: pointer;
      color: inherit;
      font-size: 0.75rem;
      padding: 0 2px;
      line-height: 1;
      opacity: 0.8;
      transition: opacity 0.15s;
    }
    .cn-timer-pill-action:hover,
    .cn-timer-pill-stop:hover { opacity: 1; }

    .cn-progress-bar {
      height: 3px;
      background: var(--border);
      flex-shrink: 0;
    }
    .cn-progress-fill {
      height: 100%;
      background: var(--accent);
      transition: width 0.3s ease;
    }

    .cn-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 20px 8px;
      flex-shrink: 0;
    }

    .cn-step-counter {
      font-size: 0.75rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--text-muted);
    }

    .cn-close-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      color: var(--text-muted);
      cursor: pointer;
      font-size: 0.8rem;
      transition: background 0.15s, color 0.15s;
    }
    .cn-close-btn:hover {
      background: var(--border);
      color: var(--text);
    }

    .cn-step-body {
      flex: 1;
      padding: 16px 24px 8px;
      overflow-y: auto;
    }

    .cn-step-text {
      font-size: 1.1rem;
      line-height: 1.75;
      color: var(--text);
    }

    .cn-timer-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 8px;
      margin: 0 2px;
      background: rgba(200,169,110,0.12);
      border: 1px solid rgba(200,169,110,0.4);
      border-radius: 99px;
      color: var(--accent);
      font-size: inherit;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    .cn-timer-btn:hover:not([disabled]) {
      background: rgba(200,169,110,0.22);
    }
    .cn-timer-btn.cn-timer-btn--active {
      opacity: 0.5;
      cursor: default;
    }

    .cn-ingredients {
      padding: 8px 24px 12px;
      border-top: 1px solid var(--border);
      flex-shrink: 0;
    }

    .cn-ingredients-label {
      display: block;
      font-size: 0.7rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--text-muted);
      margin-bottom: 8px;
    }

    .cn-ingredient-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .cn-ingredient-chip {
      font-size: 0.8rem;
      padding: 3px 10px;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 99px;
      color: var(--text-muted);
    }

    .cn-ingredient-chip.cn-ingredient-chip--active {
      border-color: var(--accent);
      background: rgba(200,169,110,0.1);
      color: var(--text);
    }

    .cn-nav {
      display: flex;
      gap: 12px;
      padding: 16px 24px;
      border-top: 1px solid var(--border);
      flex-shrink: 0;
    }

    .cn-nav-btn {
      flex: 1;
      padding: 12px 16px;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      color: var(--text-muted);
      font-size: 0.9rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s, color 0.15s, border-color 0.15s;
    }
    .cn-nav-btn:disabled {
      opacity: 0.3;
      cursor: not-allowed;
    }
    .cn-nav-btn:not(:disabled):hover {
      background: var(--border);
      color: var(--text);
    }
    .cn-nav-btn.cn-nav-btn--next {
      color: var(--accent);
      border-color: rgba(200,169,110,0.4);
    }
    .cn-nav-btn.cn-nav-btn--next:not(:disabled):hover {
      background: rgba(200,169,110,0.1);
      color: var(--accent);
      border-color: var(--accent);
    }
  `;
}