import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { AnimatePresence } from 'framer-motion'
import { useState, useEffect } from 'react'
import { useStore } from './store'
import TitleBar from './components/TitleBar'
import LoadingOverlay from './components/LoadingOverlay'
import SetSailModal from './components/SetSailModal'
import UpdateModal from './components/UpdateModal'
import GettingStartedModal from './components/GettingStartedModal'
import OrphanModal from './components/OrphanModal'
import SeriesScreen from './screens/SeriesScreen'
import MoviesScreen from './screens/MoviesScreen'
import PlayerScreen from './screens/PlayerScreen'
import SettingsScreen from './screens/SettingsScreen'

function AppRoutes() {
  const location = useLocation()
  const [sailOpen, setSailOpen] = useState(false)
  const [sailType, setSailType] = useState<'movie' | 'show'>('show')
  const [updateInfo, setUpdateInfo] = useState<{ version: string; ready: boolean } | null>(null)
  const [welcomeOpen, setWelcomeOpen] = useState(false)
  const [settingsReady, setSettingsReady] = useState(false)
  const { loadTags, loadMediaTags, loadSettings, loadBookmarks, scanMedia, saveSettings, settings, orphans, dismissOrphans, loadShows, loadMovies, loadOthers, loadNextEpisodes } = useStore()

  useEffect(() => {
    loadTags()
    loadMediaTags()
    loadBookmarks()
    loadSettings().then(() => {
      // Show welcome modal once for new users
      const s = useStore.getState().settings
      if (!s.has_seen_welcome) setWelcomeOpen(true)
      setSettingsReady(true)
      if (s.auto_scan_on_launch !== false) scanMedia()
      else Promise.all([loadShows(), loadMovies(), loadOthers(), loadNextEpisodes()])
    })
  }, [])

  useEffect(() => {
    window.api.onUpdateAvailable((info) => {
      const v = (info as { version?: string })?.version ?? ''
      setUpdateInfo({ version: v, ready: false })
    })
    window.api.onUpdateDownloaded(() => {
      setUpdateInfo((prev) => prev ? { ...prev, ready: true } : { version: '', ready: true })
    })
    window.api.checkForUpdates()
  }, [])

  useEffect(() => {
    window.api.setZoom(settings.ui_scale ?? 1.0)
  }, [settings.ui_scale, location.pathname])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme ?? 'ocean')
  }, [settings.theme])

  const handleSetSail = () => {
    // Pick type based on current route
    const isMovies = location.pathname === '/movies'
    setSailType(isMovies ? 'movie' : 'show')
    setSailOpen(true)
  }

  return (
    <>
      <div className="nautical-bg" />
      <div className="nautical-bg-clover" />

      <div className="app-shell">
        <TitleBar onSetSail={handleSetSail} onHelp={() => setWelcomeOpen(true)} />

        <div className="page-content">
          <AnimatePresence mode="wait">
            <Routes location={location} key={location.pathname}>
              <Route
                path="/"
                element={settingsReady ? <Navigate to={settings.default_launch_screen === 'movies' ? '/movies' : '/shows'} replace /> : null}
              />
              <Route path="/shows" element={<SeriesScreen />} />
              <Route path="/movies" element={<MoviesScreen />} />
              <Route path="/player" element={<PlayerScreen key={location.key} />} />
              <Route path="/settings" element={<SettingsScreen />} />
            </Routes>
          </AnimatePresence>
        </div>
      </div>

      <LoadingOverlay />

      <SetSailModal
        open={sailOpen}
        onClose={() => setSailOpen(false)}
        type={sailType}
      />

      {updateInfo && (
        <UpdateModal
          version={updateInfo.version}
          ready={updateInfo.ready}
          onInstall={() => window.api.installUpdate()}
          onIgnore={() => setUpdateInfo(null)}
        />
      )}

      {orphans && <OrphanModal orphans={orphans} onClose={dismissOrphans} />}

      {welcomeOpen && (
        <GettingStartedModal
          onClose={() => {
            setWelcomeOpen(false)
            saveSettings({ has_seen_welcome: true })
          }}
        />
      )}

    </>
  )
}

export default function App() {
  return <AppRoutes />
}
