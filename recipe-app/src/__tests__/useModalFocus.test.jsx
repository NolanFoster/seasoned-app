import React, { useRef, useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { useModalFocus } from '../useModalFocus.js'

function DialogFixture({ empty = false, attach = true }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useModalFocus(open, ref)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      {open && attach && (
        <div ref={ref} role="dialog" tabIndex={-1}>
          {!empty && <button onClick={() => setOpen(false)}>Close</button>}
          {!empty && <button hidden>Hidden</button>}
        </div>
      )}
    </>
  )
}

test('focuses an empty dialog and traps Tab there', () => {
  render(<DialogFixture empty />)
  const opener = screen.getByRole('button', { name: 'Open' })
  opener.focus()
  fireEvent.click(opener)
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveFocus()
  fireEvent.keyDown(dialog, { key: 'Tab' })
  expect(dialog).toHaveFocus()
})

test('recaptures backward Tab from outside, ignores non-Tab keys and hidden controls, and restores opener', () => {
  render(<DialogFixture />)
  const opener = screen.getByRole('button', { name: 'Open' })
  opener.focus()
  fireEvent.click(opener)
  const close = screen.getByRole('button', { name: 'Close' })
  expect(close).toHaveFocus()
  opener.focus()
  fireEvent.keyDown(opener, { key: 'x' })
  expect(opener).toHaveFocus()
  fireEvent.keyDown(opener, { key: 'Tab', shiftKey: true })
  expect(close).toHaveFocus()
  fireEvent.click(close)
  expect(opener).toHaveFocus()
})

test('does not register a trap when no dialog element exists', () => {
  render(<DialogFixture attach={false} />)
  const opener = screen.getByRole('button', { name: 'Open' })
  opener.focus()
  fireEvent.click(opener)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fireEvent.keyDown(opener, { key: 'Tab' })).toBe(true)
})
