import { useEffect } from 'react'

// Own focus for the lifetime of a modal, without recapturing the opener when
// its contents or callbacks change. Escape is handled by the modal itself.
export function useModalFocus(open, dialogRef, initialFocusRef) {
  useEffect(() => {
    if (!open) return undefined
    const dialog = dialogRef.current
    const opener = document.activeElement
    if (!dialog) return undefined

    const focusable = () => [...dialog.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((element) => !element.closest('[hidden], [inert], [aria-hidden="true"]'))

    const initialFocus = initialFocusRef?.current || focusable()[0] || dialog
    initialFocus.focus()
    function handleTab(event) {
      if (event.key !== 'Tab') return
      const items = focusable()
      if (!items.length) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleTab)
    return () => {
      document.removeEventListener('keydown', handleTab)
      if (opener && document.contains(opener)) opener.focus()
    }
  }, [open, dialogRef, initialFocusRef])
}
