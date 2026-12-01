import React, { useState, useEffect, useRef } from 'react'
import { useMealPlan } from './MealPlanContext.jsx'

/**
 * PWAInstallPrompt
 *
 * Displays a dismissible install banner when the browser fires
 * `beforeinstallprompt` (Chrome/Edge/Android), a reassuring offline
 * indicator whenever `navigator.onLine` is false, and a brief reconnection
 * status notice when connectivity returns.
 */
export default function PWAInstallPrompt() {
  const mealPlanCtx = useMealPlan()
  const hasPendingSync = Boolean(mealPlanCtx?.hasPendingSync)
  const syncStatus = mealPlanCtx?.syncStatus || 'idle'

  const [deferredPrompt, setDeferredPrompt] = useState(null)
  const [showInstallBanner, setShowInstallBanner] = useState(false)
  const [isOnline, setIsOnline] = useState(() => (
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  ))
  const [offlineDismissed, setOfflineDismissed] = useState(false)
  const [reconnectedNotice, setReconnectedNotice] = useState(false)
  const wasOfflineRef = useRef(typeof navigator !== 'undefined' && navigator.onLine === false)
  const reconnectTimerRef = useRef(null)

  useEffect(() => {
    const handleBeforeInstallPrompt = (e) => {
      e.preventDefault()
      setDeferredPrompt(e)
      // Don't show banner if already running as installed standalone PWA
      if (!window.matchMedia('(display-mode: standalone)').matches) {
        setShowInstallBanner(true)
      }
    }

    const handleOnline = () => {
      setIsOnline(true)
      setOfflineDismissed(false)
      if (wasOfflineRef.current) {
        wasOfflineRef.current = false
        setReconnectedNotice(true)
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null
          setReconnectedNotice(false)
        }, 4000)
      }
    }

    const handleOffline = () => {
      wasOfflineRef.current = true
      setIsOnline(false)
      setOfflineDismissed(false)
      setReconnectedNotice(false)
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
    }

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt)
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
    }
  }, [])

  // Show browser install UI; prompt can only be used once
  const handleInstallClick = async () => {
    if (!deferredPrompt) return
    deferredPrompt.prompt()
    const { outcome } = await deferredPrompt.userChoice
    console.log(`[PWA] Install prompt outcome: ${outcome}`)
    setDeferredPrompt(null)
    setShowInstallBanner(false)
  }

  // Hide for this session; deferred prompt is kept so page-reload re-shows it
  const handleDismissClick = () => setShowInstallBanner(false)

  return (
    <>
      {showInstallBanner && deferredPrompt && (
        <div className="pwa-install-banner" role="region" aria-label="Install app prompt" aria-live="polite">
          <div className="pwa-install-content">
            <div className="pwa-install-text">
              <h3>Install Seasoned</h3>
              <p>Get instant access to your recipe clips, even offline</p>
            </div>
            <div className="pwa-install-actions">
              <button
                className="pwa-install-button"
                onClick={handleInstallClick}
                aria-label="Install Seasoned app"
              >
                Install
              </button>
              <button
                className="pwa-dismiss-button"
                onClick={handleDismissClick}
                aria-label="Dismiss install prompt"
                title="Dismiss"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {!isOnline && !offlineDismissed && (
        <div
          className="offline-indicator"
          role="status"
          aria-live="polite"
          aria-label="You are offline. Saved recipes and grocery list are still available."
        >
          <span className="offline-icon" aria-hidden="true">📡</span>
          <div className="offline-copy">
            <span className="offline-text">Offline</span>
            <span className="offline-subtext">
              {hasPendingSync
                ? 'Saved recipes & grocery list available · Changes will sync when reconnected'
                : 'Saved recipes & grocery list are still available'}
            </span>
          </div>
          <button
            type="button"
            className="offline-dismiss-btn"
            onClick={() => setOfflineDismissed(true)}
            aria-label="Dismiss offline notice"
            title="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      {isOnline && reconnectedNotice && (
        <div
          className="offline-indicator offline-indicator--online"
          role="status"
          aria-live="polite"
        >
          <span className="offline-icon" aria-hidden="true">✓</span>
          <div className="offline-copy">
            <span className="offline-text">Back online</span>
            <span className="offline-subtext">
              {syncStatus === 'syncing' ? 'Syncing your offline changes…' : 'Everything is synced'}
            </span>
          </div>
        </div>
      )}
    </>
  )
}
