import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import McpSetupModal, {
  DEFAULT_MCP_SERVER_URL,
  formatTokenMask,
  parseJwtExpiration,
} from '../McpSetupModal.jsx'

function makeTestJwt(expSeconds) {
  const encode = (obj) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: 'user-1', exp: expSeconds })}.sig1234567890`
}

describe('McpSetupModal', () => {
  const futureExp = Math.floor(Date.now() / 1000) + 7 * 24 * 3600
  const sampleToken = makeTestJwt(futureExp)
  let writeTextMock

  beforeEach(() => {
    writeTextMock = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })
  })

  test('renders nothing when closed', () => {
    const { container } = render(
      <McpSetupModal open={false} token={sampleToken} userEmail="chef@example.com" onClose={jest.fn()} />,
    )
    expect(container.firstChild).toBeNull()
  })

  test('masks token by default, reveals on toggle, and shows JWT expiration', () => {
    render(
      <McpSetupModal open token={sampleToken} userEmail="chef@example.com" onClose={jest.fn()} />,
    )

    expect(screen.getByRole('dialog', { name: 'Connect an AI agent (MCP)' })).toBeInTheDocument()
    expect(screen.getByTestId('mcp-server-url')).toHaveTextContent(DEFAULT_MCP_SERVER_URL)
    expect(screen.getByTestId('mcp-token-value')).toHaveTextContent(formatTokenMask(sampleToken))
    expect(screen.getByTestId('mcp-token-value')).not.toHaveTextContent(sampleToken)
    expect(screen.getByTestId('mcp-token-expiry').textContent).toMatch(/^Expires /)

    fireEvent.click(screen.getByRole('button', { name: 'Reveal' }))
    expect(screen.getByTestId('mcp-token-value')).toHaveTextContent(sampleToken)

    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.getByTestId('mcp-token-value')).toHaveTextContent(formatTokenMask(sampleToken))
  })

  test('copies server URL, token, and setup snippets to clipboard', async () => {
    render(
      <McpSetupModal open token={sampleToken} userEmail="chef@example.com" onClose={jest.fn()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(DEFAULT_MCP_SERVER_URL))

    fireEvent.click(screen.getByRole('button', { name: 'Copy Bearer value' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(`Bearer ${sampleToken}`))

    fireEvent.click(screen.getByRole('button', { name: 'Copy token' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(sampleToken))

    // Default snippet uses placeholder rather than embedding raw token
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await waitFor(() => {
      const copiedCmd = writeTextMock.mock.calls.at(-1)[0]
      expect(copiedCmd).toContain('claude mcp add --transport http seasoned')
      expect(copiedCmd).toContain('<YOUR_SEASONED_TOKEN>')
      expect(copiedCmd).not.toContain(sampleToken)
    })

    // Toggling "Include token in snippet" embeds the real token
    fireEvent.click(screen.getByRole('checkbox', { name: /include token in snippet/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await waitFor(() => {
      const copiedCmd = writeTextMock.mock.calls.at(-1)[0]
      expect(copiedCmd).toContain(`Authorization: Bearer ${sampleToken}`)
    })
  })

  test('switches between Claude Code, JSON config, and MCP Inspector tabs', async () => {
    render(
      <McpSetupModal open token={sampleToken} userEmail="chef@example.com" onClose={jest.fn()} />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'JSON config' }))
    expect(screen.getByRole('tabpanel')).toHaveTextContent('"mcpServers"')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('"seasoned"')

    fireEvent.click(screen.getByRole('button', { name: 'Copy JSON' }))
    await waitFor(() => {
      const parsed = JSON.parse(writeTextMock.mock.calls.at(-1)[0])
      expect(parsed.mcpServers.seasoned.url).toBe(DEFAULT_MCP_SERVER_URL)
      expect(parsed.mcpServers.seasoned.headers.Authorization).toBe('Bearer <YOUR_SEASONED_TOKEN>')
    })

    fireEvent.click(screen.getByRole('tab', { name: 'MCP Inspector' }))
    expect(screen.getByRole('tabpanel')).toHaveTextContent('npx @modelcontextprotocol/inspector')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Streamable HTTP')
  })

  test('closes on Escape, close button, and backdrop click', () => {
    const onClose = jest.fn()
    render(<McpSetupModal open token={sampleToken} onClose={onClose} />)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Close MCP setup' }))
    expect(onClose).toHaveBeenCalledTimes(2)

    fireEvent.mouseDown(screen.getByRole('presentation'))
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  test('parseJwtExpiration handles valid, expired, and non-JWT tokens safely', () => {
    expect(parseJwtExpiration(sampleToken)).toBeInstanceOf(Date)
    expect(parseJwtExpiration('not-a-jwt')).toBeNull()
    expect(parseJwtExpiration(null)).toBeNull()

    const expiredToken = makeTestJwt(Math.floor(Date.now() / 1000) - 60)
    render(<McpSetupModal open token={expiredToken} onClose={jest.fn()} />)
    expect(screen.getByTestId('mcp-token-expiry').textContent).toMatch(/^Expired on /)
  })

  test('disables expired token copy/embed actions, offers Sign in again, and announces copies', async () => {
    const expiredToken = makeTestJwt(Math.floor(Date.now() / 1000) - 60)
    const onSignInAgain = jest.fn()
    render(
      <McpSetupModal
        open
        token={expiredToken}
        onClose={jest.fn()}
        onSignInAgain={onSignInAgain}
      />,
    )

    expect(screen.getByTestId('mcp-token-expiry')).toHaveClass('mcp-setup-expiry--expired')
    expect(screen.getByRole('button', { name: 'Copy token' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy Bearer value' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: /include token in snippet/i })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }))
    expect(onSignInAgain).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }))
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Copied MCP server URL to clipboard')
    })
  })

  test('supports WAI-ARIA roving tabIndex and arrow/Home/End keyboard navigation on tabs and shows 30 tools', () => {
    render(<McpSetupModal open token={sampleToken} onClose={jest.fn()} />)

    const claudeTab = screen.getByRole('tab', { name: 'Claude Code' })
    const jsonTab = screen.getByRole('tab', { name: 'JSON config' })
    const inspectorTab = screen.getByRole('tab', { name: 'MCP Inspector' })

    expect(claudeTab).toHaveAttribute('tabindex', '0')
    expect(jsonTab).toHaveAttribute('tabindex', '-1')

    fireEvent.keyDown(claudeTab, { key: 'ArrowRight' })
    expect(jsonTab).toHaveAttribute('aria-selected', 'true')
    expect(jsonTab).toHaveAttribute('tabindex', '0')

    fireEvent.keyDown(jsonTab, { key: 'End' })
    expect(inspectorTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(inspectorTab, { key: 'Home' })
    expect(claudeTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(claudeTab, { key: 'ArrowLeft' })
    expect(inspectorTab).toHaveAttribute('aria-selected', 'true')

    expect(screen.getByText(/What your agent can do \(30 tools\)/)).toBeInTheDocument()
  })
})
