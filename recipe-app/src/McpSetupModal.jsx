import React, { useEffect, useMemo, useRef, useState } from 'react'

export const DEFAULT_MCP_SERVER_URL = 'https://mcp.seasonedapp.com/mcp'
const TOKEN_PLACEHOLDER = '<YOUR_SEASONED_TOKEN>'

const CLIENT_TABS = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'json', label: 'JSON config' },
  { id: 'inspector', label: 'MCP Inspector' },
]

export function getMcpServerUrl() {
  const configured = import.meta.env.VITE_MCP_SERVER_URL
  if (typeof configured === 'string' && configured.trim()) return configured.trim()
  return DEFAULT_MCP_SERVER_URL
}

/**
 * Decode a JWT's payload without verifying signature (display-only metadata
 * such as token expiration). Returns null for non-JWT or malformed strings.
 */
export function parseJwtExpiration(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const decoded = JSON.parse(atob(padded))
    if (typeof decoded?.exp !== 'number' || !Number.isFinite(decoded.exp)) return null
    return new Date(decoded.exp * 1000)
  } catch {
    return null
  }
}

export function formatTokenMask(token) {
  if (typeof token !== 'string' || !token) return ''
  if (token.length <= 12) return '••••••••••••'
  return `${token.slice(0, 6)}••••••••••••••••••••${token.slice(-4)}`
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return true
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } finally {
    document.body.removeChild(textarea)
  }
  if (!copied) throw new Error('Clipboard copy failed')
  return true
}

const COPY_ANNOUNCEMENTS = {
  url: 'Copied MCP server URL to clipboard',
  token: 'Copied MCP token to clipboard',
  bearer: 'Copied Bearer authorization value to clipboard',
  'claude-code': 'Copied Claude Code command to clipboard',
  json: 'Copied JSON configuration to clipboard',
  inspector: 'Copied MCP Inspector command to clipboard',
}

export default function McpSetupModal({ open, token, userEmail, onClose, onSignInAgain, serverUrl }) {
  const [revealed, setRevealed] = useState(false)
  const [includeTokenInSnippets, setIncludeTokenInSnippets] = useState(false)
  const [activeClient, setActiveClient] = useState('claude-code')
  const [copiedKey, setCopiedKey] = useState('')
  const [copyError, setCopyError] = useState('')
  const dialogRef = useRef(null)
  const closeButtonRef = useRef(null)
  const previousFocusRef = useRef(null)
  const copyTimerRef = useRef(null)
  const onCloseRef = useRef(onClose)

  useEffect(() => { onCloseRef.current = onClose }, [onClose])

  useEffect(() => {
    if (!open) return undefined
    setRevealed(false)
    setIncludeTokenInSnippets(false)
    setCopiedKey('')
    setCopyError('')

    previousFocusRef.current = document.activeElement
    closeButtonRef.current?.focus()

    const getFocusable = () => [...(dialogRef.current?.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
    ) || [])]

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current?.()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = getFocusable()
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      clearTimeout(copyTimerRef.current)
      const previous = previousFocusRef.current
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [open])

  const tabRefs = useRef({})
  const mcpUrl = serverUrl || getMcpServerUrl()
  const expiresAt = useMemo(() => parseJwtExpiration(token), [token])
  const isExpired = useMemo(
    () => Boolean(expiresAt && expiresAt.getTime() <= Date.now()),
    [expiresAt],
  )
  const expiresLabel = useMemo(() => {
    if (!expiresAt) return 'Expires with your current session (up to 7 days)'
    const formatted = expiresAt.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
    return isExpired
      ? `Expired on ${formatted} — sign in again for a fresh token`
      : `Expires ${formatted}`
  }, [expiresAt, isExpired])

  const snippetToken = includeTokenInSnippets && token && !isExpired ? token : TOKEN_PLACEHOLDER

  const claudeCodeCommand = [
    'claude mcp add --transport http seasoned \\',
    `  ${mcpUrl} \\`,
    `  --header "Authorization: Bearer ${snippetToken}"`,
  ].join('\n')

  const jsonConfig = JSON.stringify(
    {
      mcpServers: {
        seasoned: {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${snippetToken}`,
          },
        },
      },
    },
    null,
    2,
  )

  const inspectorCommand = 'npx @modelcontextprotocol/inspector'

  if (!open) return null

  async function handleCopy(key, value) {
    setCopyError('')
    try {
      await copyText(value)
      setCopiedKey(key)
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedKey(''), 2200)
    } catch {
      setCopyError('Could not copy automatically. Reveal and select the text manually.')
    }
  }

  return (
    <div
      className="culinary-profile-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      <section
        ref={dialogRef}
        className="culinary-profile-sheet mcp-setup-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-setup-title"
      >
        <div className="culinary-profile-header">
          <div>
            <h2 id="mcp-setup-title">Connect an AI agent (MCP)</h2>
            <p>
              Let Claude or another MCP client read and manage your Seasoned pantry, meal plan, grocery list, and recipe notes.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="culinary-profile-close"
            aria-label="Close MCP setup"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="mcp-setup-section">
          <div className="mcp-setup-label-row">
            <span className="mcp-setup-label">MCP server URL</span>
            <span className="mcp-setup-badge">OAuth 2.1 · Streamable HTTP</span>
          </div>
          <div className="mcp-setup-field-row">
            <code className="mcp-setup-code-inline" data-testid="mcp-server-url">{mcpUrl}</code>
            <button
              type="button"
              className="mcp-setup-btn mcp-setup-btn--primary"
              onClick={() => handleCopy('url', mcpUrl)}
            >
              {copiedKey === 'url' ? 'Copied!' : 'Copy URL'}
            </button>
          </div>
          <p className="mcp-setup-footnote">
            <strong>Recommended (OAuth 2.1):</strong> Paste this URL in Claude, Cursor, or any OAuth-enabled MCP client — no manual token needed. You&apos;ll sign in with your Seasoned email code and pick which permissions to grant.
          </p>
        </div>

        <div className="mcp-setup-section">
          <div className="mcp-setup-label-row">
            <span className="mcp-setup-label">Manual Bearer token (fallback)</span>
            <span
              className={`mcp-setup-expiry ${isExpired ? 'mcp-setup-expiry--expired' : ''}`}
              data-testid="mcp-token-expiry"
            >
              {expiresLabel}
            </span>
          </div>

          {token ? (
            <>
              <div className="mcp-setup-field-row">
                <code className="mcp-setup-code-inline mcp-setup-token" data-testid="mcp-token-value">
                  {revealed ? token : formatTokenMask(token)}
                </code>
                <div className="mcp-setup-btn-group">
                  <button
                    type="button"
                    className="mcp-setup-btn mcp-setup-btn--ghost"
                    onClick={() => setRevealed((prev) => !prev)}
                  >
                    {revealed ? 'Hide' : 'Reveal'}
                  </button>
                  <button
                    type="button"
                    className="mcp-setup-btn"
                    disabled={isExpired}
                    onClick={() => handleCopy('token', token)}
                  >
                    {copiedKey === 'token' ? 'Copied!' : 'Copy token'}
                  </button>
                  <button
                    type="button"
                    className="mcp-setup-btn"
                    disabled={isExpired}
                    onClick={() => handleCopy('bearer', `Bearer ${token}`)}
                  >
                    {copiedKey === 'bearer' ? 'Copied!' : 'Copy Bearer value'}
                  </button>
                  {isExpired && (
                    <button
                      type="button"
                      className="mcp-setup-btn mcp-setup-btn--primary"
                      onClick={() => (onSignInAgain ? onSignInAgain() : onClose?.())}
                    >
                      Sign in again
                    </button>
                  )}
                </div>
              </div>
              <p className="mcp-setup-footnote">
                For clients without OAuth support, add header <code>Authorization</code> with value <code>Bearer &lt;your token&gt;</code>.
              </p>
              <div className="mcp-setup-warning" role="note">
                <strong>Keep this private:</strong> This is your active Seasoned session token{userEmail ? ` for ${userEmail}` : ''}.
                It grants full access to your kitchen data until it expires. Prefer OAuth 2.1 above when your client supports it.
              </div>
            </>
          ) : (
            <p className="mcp-setup-empty">Sign in to generate an MCP access token.</p>
          )}
        </div>

        <div className="mcp-setup-section">
          <div className="mcp-setup-label-row">
            <span className="mcp-setup-label">Setup instructions</span>
            {token && (
              <label className="mcp-setup-toggle">
                <input
                  type="checkbox"
                  disabled={isExpired}
                  checked={includeTokenInSnippets && !isExpired}
                  onChange={(event) => {
                    setIncludeTokenInSnippets(event.target.checked)
                    setCopiedKey('')
                  }}
                />
                Include token in snippet
              </label>
            )}
          </div>

          <div
            className="mcp-setup-tabs"
            role="tablist"
            aria-label="MCP client setup"
            onKeyDown={(event) => {
              const currentIndex = CLIENT_TABS.findIndex((t) => t.id === activeClient)
              if (currentIndex === -1) return
              let nextIndex = null
              if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % CLIENT_TABS.length
              else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + CLIENT_TABS.length) % CLIENT_TABS.length
              else if (event.key === 'Home') nextIndex = 0
              else if (event.key === 'End') nextIndex = CLIENT_TABS.length - 1
              if (nextIndex === null) return
              event.preventDefault()
              const nextTab = CLIENT_TABS[nextIndex]
              setActiveClient(nextTab.id)
              tabRefs.current[nextTab.id]?.focus()
            }}
          >
            {CLIENT_TABS.map((tab) => (
              <button
                key={tab.id}
                ref={(el) => { tabRefs.current[tab.id] = el }}
                type="button"
                role="tab"
                id={`mcp-tab-${tab.id}`}
                tabIndex={activeClient === tab.id ? 0 : -1}
                aria-selected={activeClient === tab.id}
                aria-controls={`mcp-panel-${tab.id}`}
                className={`mcp-setup-tab ${activeClient === tab.id ? 'is-active' : ''}`}
                onClick={() => setActiveClient(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {activeClient === 'claude-code' && (
            <div role="tabpanel" id="mcp-panel-claude-code" aria-labelledby="mcp-tab-claude-code" className="mcp-setup-panel">
              <p className="mcp-setup-hint">
                Run this command in your terminal to register Seasoned in Claude Code:
              </p>
              <pre className="mcp-setup-code-block"><code>{claudeCodeCommand}</code></pre>
              <div className="mcp-setup-panel-actions">
                <button
                  type="button"
                  className="mcp-setup-btn"
                  onClick={() => handleCopy('claude-code', claudeCodeCommand)}
                >
                  {copiedKey === 'claude-code' ? 'Copied!' : 'Copy command'}
                </button>
              </div>
            </div>
          )}

          {activeClient === 'json' && (
            <div role="tabpanel" id="mcp-panel-json" aria-labelledby="mcp-tab-json" className="mcp-setup-panel">
              <p className="mcp-setup-hint">
                Add this entry to your MCP client configuration (Claude Desktop, Cursor, Windsurf, or any Streamable HTTP MCP client):
              </p>
              <pre className="mcp-setup-code-block"><code>{jsonConfig}</code></pre>
              <div className="mcp-setup-panel-actions">
                <button
                  type="button"
                  className="mcp-setup-btn"
                  onClick={() => handleCopy('json', jsonConfig)}
                >
                  {copiedKey === 'json' ? 'Copied!' : 'Copy JSON'}
                </button>
              </div>
            </div>
          )}

          {activeClient === 'inspector' && (
            <div role="tabpanel" id="mcp-panel-inspector" aria-labelledby="mcp-tab-inspector" className="mcp-setup-panel">
              <ol className="mcp-setup-steps">
                <li>
                  Launch MCP Inspector:
                  <pre className="mcp-setup-code-block"><code>{inspectorCommand}</code></pre>
                </li>
                <li>Set Transport Type to <strong>Streamable HTTP</strong> and paste the server URL above.</li>
                <li>Add a custom header: <code>Authorization: Bearer {snippetToken}</code>.</li>
                <li>Click <strong>Connect</strong> and list tools to verify your pantry and meal plan tools appear.</li>
              </ol>
              <div className="mcp-setup-panel-actions">
                <button
                  type="button"
                  className="mcp-setup-btn"
                  onClick={() => handleCopy('inspector', inspectorCommand)}
                >
                  {copiedKey === 'inspector' ? 'Copied!' : 'Copy inspector command'}
                </button>
              </div>
            </div>
          )}

          <div className="sr-only" role="status" aria-live="polite">
            {copiedKey ? COPY_ANNOUNCEMENTS[copiedKey] || 'Copied to clipboard' : ''}
          </div>
          {copyError && (
            <p className="mcp-setup-error" role="alert">{copyError}</p>
          )}
        </div>

        <div className="mcp-setup-section mcp-setup-capabilities">
          <span className="mcp-setup-label">What your agent can do (30 tools)</span>
          <ul className="mcp-setup-list">
            <li><strong>Pantry:</strong> list items, check expiring food, add, edit, or delete mistakes, and confirm cook/waste debits in two steps.</li>
            <li><strong>Grocery list:</strong> view with live pantry coverage, add, build from your meal plan, edit, check off, and mark purchases to restock your pantry.</li>
            <li><strong>Meal plan:</strong> read upcoming days, auto-fill empty slots, and add, move, or remove planned meals.</li>
            <li><strong>Recipes &amp; AI:</strong> search or browse the catalog, find cookable-from-pantry recipes, generate custom recipes, adapt or chef-elevate dishes, suggest side pairings, save generated recipes, and manage private recipe notes.</li>
            <li><strong>Allergy &amp; profile safety:</strong> <code>profile:read</code> applies your saved allergies, diet, and kitchen preferences when generating or adapting recipes.</li>
          </ul>
          <p className="mcp-setup-footnote">
            When your token expires, sign in to Seasoned again and return here to copy a fresh one.
          </p>
        </div>
      </section>
    </div>
  )
}
