import { AuthorizationError } from '@cloudflare/workers-oauth-provider';
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { OAuthGrantProps } from './auth';
import type { Env } from './env';
import { MCP_SCOPES, normalizeScopes, SCOPE_DESCRIPTIONS, type McpScope } from './scopes';
import { normalizeTimeZone } from './text';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlResponse(body: string, status = 200, extraHeaders?: Headers): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  if (!headers.has('X-Frame-Options')) headers.set('X-Frame-Options', 'DENY');
  return new Response(body, { status, headers });
}

interface PageMeta {
  clientName: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  requestedScopes: McpScope[];
}

function metaFromDescription(desc: ConsentDescription): PageMeta {
  const requested = normalizeScopes(desc.scope);
  return {
    clientName: desc.clientDomain || desc.clientName || desc.clientId,
    redirectHost: desc.redirectHost,
    redirectIsLoopback: desc.redirectIsLoopback,
    requestedScopes: requested.length ? requested : [...MCP_SCOPES],
  };
}

function metaFromForm(form: FormData): PageMeta {
  const requestedRaw = String(form.get('requested_scopes') || '').split(/\s+/).filter(Boolean);
  const requested = normalizeScopes(requestedRaw);
  return {
    clientName: String(form.get('client_name') || 'MCP client').slice(0, 120),
    redirectHost: String(form.get('redirect_host') || '').slice(0, 200),
    redirectIsLoopback: form.get('redirect_loopback') === '1',
    requestedScopes: requested.length ? requested : [...MCP_SCOPES],
  };
}

function hiddenMetaFields(handle: string, meta: PageMeta): string {
  return [
    `<input type="hidden" name="handle" value="${escapeHtml(handle)}">`,
    `<input type="hidden" name="client_name" value="${escapeHtml(meta.clientName)}">`,
    `<input type="hidden" name="redirect_host" value="${escapeHtml(meta.redirectHost)}">`,
    `<input type="hidden" name="redirect_loopback" value="${meta.redirectIsLoopback ? '1' : '0'}">`,
    `<input type="hidden" name="requested_scopes" value="${escapeHtml(meta.requestedScopes.join(' '))}">`,
  ].join('\n');
}

function renderShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — Seasoned</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; background: #0d1a0f; color: #e8f0e4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; }
  .card { width: 100%; max-width: 460px; padding: 24px; border: 1px solid #2a3d2c; border-radius: 14px; background: #142016; box-shadow: 0 20px 60px rgba(0,0,0,.55); }
  .brand { font-size: .8rem; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #c8a96e; margin-bottom: 6px; }
  h1 { margin: 0 0 8px; font-size: 1.35rem; color: #e8f0e4; }
  p { margin: 0 0 14px; font-size: .9rem; color: #9bb59f; }
  .client { padding: 10px 12px; border: 1px solid #2a3d2c; border-radius: 10px; background: #1b2c1d; margin-bottom: 16px; font-size: .85rem; }
  .client strong { color: #e8f0e4; }
  .warn { padding: 10px 12px; border: 1px solid rgba(232,184,75,.45); border-radius: 10px; background: rgba(232,184,75,.1); color: #e8f0e4; font-size: .82rem; margin-bottom: 14px; }
  .error { padding: 10px 12px; border: 1px solid #d94f4f; border-radius: 10px; background: #3a1a1a; color: #f4a4a4; font-size: .85rem; margin-bottom: 14px; }
  label.field { display: block; margin-bottom: 14px; font-size: .85rem; font-weight: 600; color: #e8f0e4; }
  input[type=email], input[type=text] { width: 100%; margin-top: 6px; padding: 10px 12px; border: 1px solid #2a3d2c; border-radius: 8px; background: #0d1a0f; color: #e8f0e4; font-size: 1rem; }
  .notice { padding: 10px 12px; border: 1px solid #2e5d34; border-radius: 10px; background: #162b19; color: #bfe3c3; font-size: .85rem; margin-bottom: 14px; }
  fieldset.scopes { border: 0; padding: 0; display: grid; gap: 8px; margin: 12px 0 18px; min-width: 0; }
  fieldset.scopes legend { font-size: .85rem; font-weight: 600; color: #e8f0e4; margin-bottom: 6px; padding: 0; }
  .scope-helpers { display: flex; gap: 8px; margin-bottom: 4px; }
  .scope-helper-btn { flex: 0 0 auto; min-height: 36px; padding: 6px 10px; border-radius: 6px; font-size: .78rem; font-weight: 600; background: transparent; color: #c8a96e; border: 1px solid #2a3d2c; cursor: pointer; }
  .scope-helper-btn:hover { border-color: #c8a96e; }
  .scope-row { display: flex; gap: 10px; align-items: flex-start; min-height: 44px; padding: 10px 12px; border: 1px solid #2a3d2c; border-radius: 8px; background: #1b2c1d; cursor: pointer; font-size: .84rem; }
  .scope-row input { width: 18px; height: 18px; margin-top: 2px; accent-color: #c8a96e; flex-shrink: 0; }
  .scope-detail { display: block; font-size: .76rem; color: #9bb59f; }
  .actions { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
  button { flex: 1; min-height: 44px; padding: 10px 14px; border-radius: 8px; font-size: .92rem; font-weight: 600; cursor: pointer; border: 1px solid #2a3d2c; }
  button[disabled] { opacity: .65; cursor: wait; }
  .btn-primary { background: #c8a96e; border-color: #c8a96e; color: #1a1408; }
  .btn-primary:hover { background: #b8934e; }
  .btn-ghost { background: transparent; color: #9bb59f; }
  .btn-ghost:hover { color: #e8f0e4; border-color: #9bb59f; }
</style>
</head>
<body><main class="card">${body}</main></body>
</html>`;
}

function renderEmailStep(handle: string, meta: PageMeta, error = '', email = ''): string {
  const loopbackWarn = meta.redirectIsLoopback
    ? '<div class="warn"><strong>Local app notice:</strong> This client redirects to a local address on your machine. Only continue if you started this connection yourself.</div>'
    : '';
  const errorBox = error ? `<div id="form-error" class="error" role="alert">${escapeHtml(error)}</div>` : '';
  const emailAria = error ? ' aria-invalid="true" aria-describedby="form-error"' : '';
  return renderShell('Connect to Seasoned', `
    <div class="brand">Seasoned MCP</div>
    <h1>Sign in to connect</h1>
    <div class="client">
      <strong>${escapeHtml(meta.clientName)}</strong> wants to connect to your Seasoned kitchen.
      ${meta.redirectHost ? `<div>Redirect: <code>${escapeHtml(meta.redirectHost)}</code></div>` : ''}
    </div>
    ${loopbackWarn}
    ${errorBox}
    <p>Enter your Seasoned account email. We'll send a 6-digit verification code, then let you pick which permissions to grant.</p>
    <form method="POST" action="/authorize/otp" data-loading-text="Sending…">
      ${hiddenMetaFields(handle, meta)}
      <label class="field">Seasoned email
        <input type="email" name="email" required autocomplete="email" placeholder="you@example.com" value="${escapeHtml(email)}"${emailAria}>
      </label>
      <div class="actions">
        <button type="submit" class="btn-primary">Send verification code</button>
      </div>
    </form>
    <script>
      (function () {
        var form = document.querySelector('form[action="/authorize/otp"]');
        if (!form) return;
        form.addEventListener('submit', function () {
          var btn = form.querySelector('button[type="submit"]');
          if (btn) { btn.disabled = true; btn.textContent = form.getAttribute('data-loading-text') || 'Sending…'; }
        });
      })();
    </script>
    <form method="POST" action="/authorize/deny" style="margin-top:10px">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}">
      <div class="actions"><button type="submit" class="btn-ghost">Cancel</button></div>
    </form>
  `);
}

function renderConsentStep(
  handle: string,
  meta: PageMeta,
  email: string,
  selectedScopes: McpScope[],
  error = '',
  timeZone = '',
  otp = '',
  notice = '',
): string {
  const errorBox = error ? `<div id="form-error" class="error" role="alert">${escapeHtml(error)}</div>` : '';
  const noticeBox = notice ? `<div class="notice" role="status">${escapeHtml(notice)}</div>` : '';
  const otpAria = error ? ' aria-invalid="true" aria-describedby="form-error"' : '';
  const scopeRows = MCP_SCOPES.map((scope) => {
    const info = SCOPE_DESCRIPTIONS[scope];
    const checked = selectedScopes.includes(scope) ? ' checked' : '';
    return `<label class="scope-row">
      <input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checked}>
      <span><strong>${escapeHtml(info.label)}</strong> <code>${escapeHtml(scope)}</code>
      <span class="scope-detail">${escapeHtml(info.detail)}</span></span>
    </label>`;
  }).join('\n');

  return renderShell('Approve permissions', `
    <div class="brand">Seasoned MCP</div>
    <h1>Verify &amp; approve access</h1>
    <div class="client">
      Connecting <strong>${escapeHtml(meta.clientName)}</strong> as <strong>${escapeHtml(email)}</strong>.
    </div>
    ${noticeBox}
    ${errorBox}
    <p>Check your inbox for the 6-digit Seasoned verification code and select the permissions you want to grant.</p>
    <form id="consent-form" method="POST" action="/authorize/approve">
      ${hiddenMetaFields(handle, meta)}
      <input type="hidden" name="email" value="${escapeHtml(email)}">
      <input type="hidden" name="preserve_scopes" value="1">
      <label class="field">6-digit verification code
        <input type="text" id="otp" name="otp" required inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="123456" value="${escapeHtml(otp)}"${otpAria}>
      </label>
      <fieldset class="scopes">
        <legend>Permissions to grant</legend>
        <div class="scope-helpers">
          <button type="button" class="scope-helper-btn" data-scope-preset="all">Select all</button>
          <button type="button" class="scope-helper-btn" data-scope-preset="readonly">Read-only only</button>
        </div>
        ${scopeRows}
      </fieldset>
      <label class="field">Your time zone
        <input type="text" id="time_zone" name="time_zone" value="${escapeHtml(timeZone)}" maxlength="64" autocomplete="off" spellcheck="false" placeholder="America/New_York">
        <span class="scope-detail">Decides which day is &ldquo;today&rdquo; when your assistant reads or fills your meal plan. Filled in from this browser; reconnect to change it.</span>
      </label>
      <script>
        (function () {
          var tz = document.getElementById('time_zone');
          if (tz && !tz.value) {
            try { tz.value = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
          }
          var otpInput = document.getElementById('otp');
          if (otpInput) {
            var normalizeOtp = function () {
              var cleaned = otpInput.value.replace(/[\s-]+/g, '').slice(0, 6);
              if (otpInput.value !== cleaned) otpInput.value = cleaned;
            };
            otpInput.addEventListener('input', normalizeOtp);
            otpInput.addEventListener('paste', function () { setTimeout(normalizeOtp, 0); });
          }
          document.querySelectorAll('[data-scope-preset]').forEach(function (btn) {
            btn.addEventListener('click', function () {
              var mode = btn.getAttribute('data-scope-preset');
              document.querySelectorAll('#consent-form input[name="scope"]').forEach(function (cb) {
                cb.checked = mode === 'all' ? true : cb.value.endsWith(':read');
              });
            });
          });
          var form = document.getElementById('consent-form');
          if (form) {
            form.addEventListener('submit', function (e) {
              var submitter = e.submitter;
              if (submitter && submitter.getAttribute('formaction') === '/authorize/approve') {
                submitter.disabled = true;
                submitter.textContent = 'Verifying…';
              }
            });
          }
        })();
      </script>
      <div class="actions">
        <button type="submit" formaction="/authorize/approve" class="btn-primary">Approve &amp; connect</button>
      </div>
      <div class="actions" style="margin-top:10px">
        <button type="submit" formaction="/authorize/otp" formnovalidate name="resend" value="1" class="btn-ghost">Resend code</button>
        <button type="submit" formaction="/authorize/change-email" formnovalidate class="btn-ghost">Use a different email</button>
      </div>
    </form>
    <form method="POST" action="/authorize/deny" style="margin-top:10px">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}">
      <div class="actions"><button type="submit" class="btn-ghost">Deny</button></div>
    </form>
  `);
}

function renderErrorPage(message: string, status = 400): Response {
  return htmlResponse(renderShell('Authorization error', `
    <div class="brand">Seasoned MCP</div>
    <h1>Could not complete authorization</h1>
    <div class="error" role="alert">${escapeHtml(message)}</div>
    <p>Close this window and restart the connection from your MCP client.</p>
  `), status);
}

/** Handles interactive OAuth 2.1 authorization routes (/authorize, /authorize/otp, /authorize/approve, /authorize/deny). */
export async function handleOAuthRoute(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith('/authorize')) return null;

  const oauth = env.OAUTH_PROVIDER;
  if (!oauth) return renderErrorPage('OAuth is not configured on this deployment.', 503);

  try {
    if (pathname === '/authorize' && request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const description = await oauth.describeConsent(authRequest);
      const transaction = await oauth.beginConsent(authRequest);
      const meta = metaFromDescription(description);
      return htmlResponse(renderEmailStep(transaction.handle, meta), 200, transaction.headers);
    }

    if (pathname === '/authorize/otp' && request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') || '').trim();
      const email = String(form.get('email') || '').trim().toLowerCase();
      const meta = metaFromForm(form);
      if (!handle) return renderErrorPage('Missing authorization session. Start again from your MCP client.');
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return htmlResponse(renderEmailStep(handle, meta, 'Enter a valid email address.', email), 400);
      }
      if (!env.AUTH_WORKER) {
        return htmlResponse(renderEmailStep(handle, meta, 'Auth service is not configured on this deployment.', email), 503);
      }
      const otpRes = await env.AUTH_WORKER.fetch(new Request('https://auth-worker.internal/otp/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      }));
      const otpBody = await otpRes.json().catch(() => ({})) as { success?: boolean; message?: string };
      const isResend = form.get('resend') === '1' || form.get('preserve_scopes') === '1';
      const preservedScopes = isResend ? normalizeScopes(form.getAll('scope').map(String)) : meta.requestedScopes;
      const preservedTz = String(form.get('time_zone') || '').trim().slice(0, 64);
      if (!otpRes.ok || !otpBody.success) {
        if (isResend) {
          return htmlResponse(renderConsentStep(handle, meta, email, preservedScopes, otpBody.message || 'Could not resend verification code. Try again.', preservedTz), 400);
        }
        return htmlResponse(renderEmailStep(handle, meta, otpBody.message || 'Could not send verification code. Try again.', email), 400);
      }
      const notice = isResend ? `Sent a new 6-digit verification code to ${email}.` : '';
      return htmlResponse(renderConsentStep(handle, meta, email, preservedScopes, '', preservedTz, '', notice), 200);
    }

    if (pathname === '/authorize/change-email' && request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') || '').trim();
      const email = String(form.get('email') || '').trim().toLowerCase();
      const meta = metaFromForm(form);
      if (!handle) return renderErrorPage('Missing authorization session. Start again from your MCP client.');
      return htmlResponse(renderEmailStep(handle, meta, '', email), 200);
    }

    if (pathname === '/authorize/approve' && request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') || '').trim();
      const email = String(form.get('email') || '').trim().toLowerCase();
      const otp = String(form.get('otp') || '').replace(/[\s-]+/g, '').trim();
      const meta = metaFromForm(form);
      const chosenScopes = normalizeScopes(form.getAll('scope').map(String));
      const rawTimeZone = String(form.get('time_zone') || '').trim().slice(0, 64);
      const timeZone = rawTimeZone ? normalizeTimeZone(rawTimeZone) : null;

      if (!handle) return renderErrorPage('Missing authorization session. Start again from your MCP client.');
      if (chosenScopes.length === 0) {
        return htmlResponse(renderConsentStep(handle, meta, email, chosenScopes, 'Select at least one permission to grant.', rawTimeZone, otp), 400);
      }
      if (rawTimeZone && !timeZone) {
        return htmlResponse(renderConsentStep(
          handle, meta, email, chosenScopes,
          `Unknown time zone "${rawTimeZone}". Use a name like America/New_York, or leave it empty for UTC.`, rawTimeZone, otp,
        ), 400);
      }
      if (!/^\d{6}$/.test(otp)) {
        return htmlResponse(renderConsentStep(handle, meta, email, chosenScopes, 'Enter the 6-digit verification code from your email.', rawTimeZone, otp), 400);
      }
      if (!env.AUTH_WORKER) {
        return htmlResponse(renderConsentStep(handle, meta, email, chosenScopes, 'Auth service is not configured.', rawTimeZone), 503);
      }

      const verifyRes = await env.AUTH_WORKER.fetch(new Request('https://auth-worker.internal/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, otp }),
      }));
      const verifyBody = await verifyRes.json().catch(() => ({})) as {
        success?: boolean;
        message?: string;
        user?: { id?: string; email?: string };
      };
      if (!verifyRes.ok || !verifyBody.success || !verifyBody.user?.id) {
        return htmlResponse(renderConsentStep(handle, meta, email, chosenScopes, verifyBody.message || 'Invalid or expired verification code.', rawTimeZone), 400);
      }

      const approved = await oauth.approveConsent(request, handle, { scope: chosenScopes });
      const userId = verifyBody.user.id;
      const verifiedEmail = verifyBody.user.email || email;
      const props: OAuthGrantProps = {
        kind: 'oauth',
        userId,
        email: verifiedEmail,
        clientId: approved.request.clientId,
        scopes: chosenScopes,
        ...(timeZone ? { timeZone } : {}),
      };
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: encodeURIComponent(userId),
        metadata: { email: verifiedEmail, clientName: meta.clientName },
        scope: chosenScopes,
        props,
      });

      const headers = new Headers(approved.headers);
      headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers });
    }

    if (pathname === '/authorize/deny' && request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') || '').trim();
      if (!handle) return renderErrorPage('Missing authorization session.');
      const denied = await oauth.denyConsent(request, handle, { description: 'The user declined access.' });
      const headers = new Headers(denied.headers);
      headers.set('Location', denied.redirectTo);
      return new Response(null, { status: 302, headers });
    }

    return renderErrorPage('Method not allowed.', 405);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return renderErrorPage(error.description || error.message, 400);
    }
    console.error('OAuth authorize error:', error);
    return renderErrorPage(error instanceof Error ? error.message : 'Authorization failed.', 400);
  }
}
