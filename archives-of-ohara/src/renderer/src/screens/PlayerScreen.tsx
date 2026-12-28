import { useEffect, useRef, useState, useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { SubtitleFile, MediaStream, PlaybackPrefs } from '../../../preload/index.d'
import { useStore } from '../store'
import { episodePlayerState } from '../episodeState'
import ShipWheel, { WheelArt } from '../components/ShipWheel'

interface PlayerState {
  path: string
  title: string
  year?: number
  isEpisode?: boolean
  watched?: boolean
  durationSeconds?: number
  showId?: number
  seasonNumber?: number
  autoSubtitleOverride?: number | null
  // Carried over from the previous episode by the next-episode buttons
  carry?: { volume: number; muted: boolean; speed: number }
}

interface VttCue {
  start: number
  end: number
  text: string
}

const PRESET_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]
const HIDE_DELAY = 3000
const AUDIO_SYNC_STEP = 0.05
const AUDIO_SYNC_MAX = 30
const SUB_SYNC_MAX = 300
// Changing the audio offset restarts ffmpeg, so wait for the wheel to settle first
const AUDIO_RESTART_DELAY_MS = 700
// Grace period before declaring a file genuinely missing — a slow-to-mount
// storage device can look identical to a deleted file for the first few seconds.
const NOT_FOUND_RETRY_DELAYS_MS = [1000, 2000, 3000]
// How long an error must persist (no playback progress) before it is shown
const ERROR_GRACE_MS = 2500
// A second failure within this window after an automatic recovery is shown instead of retried
const RECOVERY_WINDOW_MS = 15000

function formatTime(sec: number): string {
  if (!isFinite(sec) || isNaN(sec)) return '0:00'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

// Track keys saved per film/series. Audio: stream language (or position when untagged).
// Subtitles: embedded language, else the external file's suffix (e.g. "en", "English").
const audioKey = (s: MediaStream, i: number): string => s.lang || `#${i}`
const subKey = (s: SubtitleFile): string => s.lang || s.label
// "eng", "en", "en.forced", "English" → "en", so embedded and external tracks can match each other
const langStem = (key: string): string => (key.toLowerCase().match(/^[a-z]+/)?.[0] ?? key).slice(0, 2)

function findSubForKey(subs: SubtitleFile[], key: string): number {
  const exact = subs.findIndex((s) => subKey(s) === key)
  return exact !== -1 ? exact : subs.findIndex((s) => langStem(subKey(s)) === langStem(key))
}

function mediaUrl(filePath: string, audioIdx = 0, startSec = 0, forceTranscode = false, retry = 0, audioOffset = 0): string {
  if (!filePath) return ''
  const params = new URLSearchParams({ path: filePath, audioIdx: String(audioIdx) })
  if (startSec > 0) params.set('startSec', String(startSec))
  if (forceTranscode) params.set('transcode', '1')
  if (audioOffset !== 0) params.set('audioOffset', String(audioOffset))
  if (retry > 0) params.set('r', String(retry)) // forces a fresh request when nothing else changed
  return `media://local/?${params.toString()}`
}

function parseVttTime(raw: string): number {
  const s = raw.split(' ')[0] // strip cue settings
  const parts = s.split(':')
  if (parts.length === 3) return +parts[0] * 3600 + +parts[1] * 60 + parseFloat(parts[2])
  return +parts[0] * 60 + parseFloat(parts[1])
}

function parseVttCues(vtt: string): VttCue[] {
  const cues: VttCue[] = []
  const blocks = vtt.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n\n+/)
  for (const block of blocks) {
    const lines = block.trim().split('\n')
    const arrowIdx = lines.findIndex(l => l.includes('-->'))
    if (arrowIdx < 0) continue
    const [rawStart, rawEnd] = lines[arrowIdx].split('-->')
    const text = lines
      .slice(arrowIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '') // strip VTT tags
      .trim()
    if (text) cues.push({ start: parseVttTime(rawStart.trim()), end: parseVttTime(rawEnd.trim()), text })
  }
  return cues
}

export default function PlayerScreen() {
  const location = useLocation()
  const navigate = useNavigate()
  const state = location.state as PlayerState | null
  const { path, title, isEpisode, watched: initialWatched, durationSeconds, showId, seasonNumber, autoSubtitleOverride, carry } = state ?? { path: '', title: '' }
  const { settings, saveSettings, updateLastWatched, loadBookmarks, setEpisodeWatched, shows, episodes, loadEpisodes } = useStore()
  const showEpisodes = showId != null ? episodes[showId] : undefined
  const show = shows.find((s) => s.id === showId)
  const epIdx = showEpisodes?.findIndex((e) => e.path === path) ?? -1
  const nextEp = show && showEpisodes && epIdx !== -1 ? showEpisodes[epIdx + 1] : undefined
  const lastWatchedCalledRef = useRef(false)

  const videoRef = useRef<HTMLVideoElement>(null)
  const frameCanvasRef = useRef<HTMLCanvasElement>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [playing, setPlaying] = useState(false)
  const [played, setPlayed] = useState(0)
  const [duration, setDuration] = useState(durationSeconds ?? 0)
  const [volume, setVolume] = useState(carry?.volume ?? 0.8)
  const [muted, setMuted] = useState(carry?.muted ?? false)
  const [speed, setSpeed] = useState(carry?.speed ?? 1)
  const [showSpeedMenu, setShowSpeedMenu] = useState(false)
  const [customSpeedInput, setCustomSpeedInput] = useState('')
  const [fullscreen, setFullscreen] = useState(() => document.fullscreenElement != null)
  const [controlsVisible, setControlsVisible] = useState(true)

  const [bookmark, setBookmark] = useState<number | null>(null)
  const [showResumePrompt, setShowResumePrompt] = useState(false)
  const [hasStarted, setHasStarted] = useState(false)

  const [subtitles, setSubtitles] = useState<SubtitleFile[]>([])
  const [activeSubIdx, setActiveSubIdx] = useState(-1) // -1 = off
  const lastSubIdxRef = useRef(-1) // remembers last non-off track for the C toggle shortcut
  const [activeCues, setActiveCues] = useState<VttCue[]>([])
  const [currentCueText, setCurrentCueText] = useState<string | null>(null)
  const [subOffset, setSubOffset] = useState(0) // seconds; positive = delay, negative = advance
  const [syncStepInput, setSyncStepInput] = useState('')

  const [audioStreams, setAudioStreams] = useState<MediaStream[]>([])
  const [activeAudioIdx, setActiveAudioIdx] = useState(0)
  const [showHelm, setShowHelm] = useState(false)
  const [helmTab, setHelmTab] = useState<'audio' | 'subtitles'>('audio')
  const [audioOffset, setAudioOffset] = useState(0) // what the wheel shows; positive = audio later
  const [streamAudioOffset, setStreamAudioOffset] = useState(0) // what the running stream uses
  const [syncLoaded, setSyncLoaded] = useState(false) // holds the stream back so a saved offset needs no restart
  // Where the offsets can be saved (the movie, or the episode's show) and what's stored there
  const [syncTarget, setSyncTarget] = useState<(PlaybackPrefs & { id: number; type: string }) | null>(null)

  const [videoError, setVideoError] = useState<string | null>(null)
  const [bookmarkToast, setBookmarkToast] = useState(false)
  const [isTranscoded, setIsTranscoded] = useState(false)
  const [seekOffset, setSeekOffset] = useState(0)
  const [forceTranscode, setForceTranscode] = useState(false) // direct play failed — go through ffmpeg
  const [retryKey, setRetryKey] = useState(0)
  const recoveredAtRef = useRef(0)
  const errorCheckIdRef = useRef(0)
  const [showFrozenFrame, setShowFrozenFrame] = useState(false)
  const endedRef = useRef(false)
  const [showEnded, setShowEnded] = useState(false)
  const seekingRef = useRef(false)
  const pendingNavRef = useRef<(() => void) | null>(null)
  const [showMarkWatchedPrompt, setShowMarkWatchedPrompt] = useState(false)
  const lastSeekTimeRef = useRef(0)
  const notFoundCheckIdRef = useRef(0)
  const lockControlsRef = useRef(false)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const gainNodeRef = useRef<GainNode | null>(null)
  // Refs that shadow state so the unmount cleanup always reads current values
  const playedRef = useRef(0)
  const durationRef = useRef(durationSeconds ?? 0)
  const seekOffsetRef = useRef(0)
  const autoBookmarkRef = useRef(settings.auto_bookmark)
  const playingRef = useRef(false)
  const autoSubDoneRef = useRef(false)

  const src = syncLoaded ? mediaUrl(path, activeAudioIdx, isTranscoded ? seekOffset : 0, forceTranscode, retryKey, streamAudioOffset) : ''

  // ── Sync play/pause/volume/speed to the video element ─────────────────────
  useEffect(() => {
    const video = videoRef.current
    if (!video || !src || !hasStarted) return
    if (playing && !showResumePrompt) {
      video.play().catch(console.error)
    } else {
      video.pause()
    }
  }, [playing, showResumePrompt])

  // ── WebAudio gain node — allows volume above 100% (lazy init on first use) ─

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = muted ? 0 : volume
    } else {
      // Fallback when WebAudio is unavailable (native volume capped at 1.0)
      video.volume = Math.min(volume, 1)
    }
    video.muted = muted
  }, [volume, muted])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.defaultPlaybackRate = speed // survives src changes, which reset playbackRate
    video.playbackRate = speed
  }, [speed])

  // Keep shadow refs in sync so the unmount cleanup always has current values
  useEffect(() => { playedRef.current = played }, [played])
  useEffect(() => { durationRef.current = duration }, [duration])
  useEffect(() => { seekOffsetRef.current = seekOffset }, [seekOffset])
  useEffect(() => { autoBookmarkRef.current = settings.auto_bookmark }, [settings.auto_bookmark])
  useEffect(() => { playingRef.current = playing }, [playing])

  // A library scan empties the episode cache, so reload whenever it goes missing
  useEffect(() => {
    if (showId != null && !showEpisodes) loadEpisodes(showId)
  }, [showId, showEpisodes, loadEpisodes])

  // ── Load bookmark ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!path) return
    window.api.getBookmark(path).then((bm) => {
      if (bm && bm.timestamp_seconds > 5) {
        setBookmark(bm.timestamp_seconds)
        setShowResumePrompt(true)
      }
    })
  }, [path])

  // ── Probe duration + transcode flag on load ────────────────────────────────
  useEffect(() => {
    if (!path) return
    endedRef.current = false
    seekingRef.current = false
    notFoundCheckIdRef.current++ // invalidate any in-flight "not found" retry checks from the previous path
    setSeekOffset(0)
    setForceTranscode(false)
    recoveredAtRef.current = 0
    window.api.getDuration(path).then((dur) => { if (dur > 0) setDuration(dur) })
    setSyncLoaded(false)
    autoSubDoneRef.current = false
    // Saved prefs and audio tracks both arrive before the stream starts, so neither needs a restart
    const sync = Promise.all([
      window.api.getPlaybackSync(path).catch(() => null),
      window.api.getStreams(path).catch(() => [] as MediaStream[])
    ]).then(([saved, streams]) => {
      const audio = streams.filter((s) => s.codecType === 'audio')
      const audioIdx = saved?.audio_lang ? Math.max(0, audio.findIndex((s, i) => audioKey(s, i) === saved.audio_lang)) : 0
      setAudioStreams(audio)
      setActiveAudioIdx(audioIdx)
      setSyncTarget(saved && { ...saved, id: saved.media_id })
      setAudioOffset(saved?.audio_offset ?? 0)
      setStreamAudioOffset(saved?.audio_offset ?? 0)
      setSubOffset(saved?.subtitle_offset ?? 0)
      if (saved?.audio_offset) setForceTranscode(true)
      setSyncLoaded(true)
      return { saved, audioIdx }
    })
    sync.then(({ saved, audioIdx }) => window.api.needsTranscode(path, audioIdx).then((transcode) => {
      setIsTranscoded(transcode || !!saved?.audio_offset)
    }))
  }, [path])

  const currentPrefs: PlaybackPrefs = {
    audio_offset: audioOffset,
    subtitle_offset: subOffset,
    audio_lang: audioStreams[activeAudioIdx] ? audioKey(audioStreams[activeAudioIdx], activeAudioIdx) : null,
    subtitle_lang: activeSubIdx === -1 ? '' : subtitles[activeSubIdx] ? subKey(subtitles[activeSubIdx]) : null
  }
  const saveSync = (): void => {
    if (!syncTarget) return
    const prefs = currentPrefs
    window.api.savePlaybackSync(syncTarget.id, prefs)
      .then(() => setSyncTarget({ ...syncTarget, ...prefs }))
      .catch(() => {})
  }
  const syncIsSaved = syncTarget != null &&
    (Object.keys(currentPrefs) as (keyof PlaybackPrefs)[]).every((k) => syncTarget[k] === currentPrefs[k])
  const syncNoun = syncTarget?.type === 'movie' ? 'film' : 'series'
  const syncSaveRow = syncTarget ? (
    <button className="track-menu-item helm-save" disabled={syncIsSaved} onClick={saveSync}>
      {syncIsSaved ? `✓ Logged for this ${syncNoun}` : `Save for ${syncNoun}`}
    </button>
  ) : (
    <p className="helm-hint">For this voyage only.</p>
  )

  // ── Restart the stream once the audio wheel settles ────────────────────────
  // ffmpeg applies the offset, so direct-played files move to the transcode path for good:
  // switching back mid-session would need a second restart for no benefit.
  useEffect(() => {
    if (audioOffset === streamAudioOffset) return
    const timer = setTimeout(() => {
      freezeFrame()
      seekingRef.current = true
      lastSeekTimeRef.current = Date.now()
      setSeekOffset(Math.floor(seekOffsetRef.current + (videoRef.current?.currentTime ?? 0)))
      setForceTranscode(true)
      setIsTranscoded(true)
      setStreamAudioOffset(audioOffset)
    }, AUDIO_RESTART_DELAY_MS)
    return () => clearTimeout(timer)
  }, [audioOffset, streamAudioOffset])

  // ── Deferred error reporting ───────────────────────────────────────────────
  // Seeks and stream restarts throw transient errors that resolve on their own, so only
  // show an error if, after a grace period, the same stream is still stuck.
  const reportError = useCallback((msg: string) => {
    const id = ++errorCheckIdRef.current
    const src0 = videoRef.current?.currentSrc
    const t0 = videoRef.current?.currentTime ?? 0
    setTimeout(() => {
      const v = videoRef.current
      if (!v || id !== errorCheckIdRef.current) return // superseded, or playback recovered (canplay)
      if (v.currentSrc !== src0) return // stream restarted since (seek / track switch)
      if (!v.error && v.currentTime !== t0) return // playing fine
      setVideoError(msg)
    }, ERROR_GRACE_MS)
  }, [])

  // ── Listen for ffmpeg transcode errors from the main process ──────────────
  useEffect(() => {
    return window.api.onTranscodeError((errMsg) => {
      reportError(`Playback failed - transcode error:\n${errMsg}`)
    })
  }, [reportError])

  // ── Load streams (audio tracks + subtitle tracks) ──────────────────────────
  useEffect(() => {
    if (!path) return
    window.api.getSubtitles(path).then((subs) => {
      setSubtitles(subs)
    })
  }, [path])

  // ── Parse VTT cues when active subtitle changes ────────────────────────────
  useEffect(() => {
    if (activeSubIdx === -1) {
      setActiveCues([])
      setCurrentCueText(null)
      return
    }
    const sub = subtitles[activeSubIdx]
    setActiveCues(sub?.vttContent ? parseVttCues(sub.vttContent) : [])
    setCurrentCueText(null)
  }, [activeSubIdx, subtitles])

  useEffect(() => {
    if (activeSubIdx !== -1) lastSubIdxRef.current = activeSubIdx
  }, [activeSubIdx])

  // ── Embedded subtitle: extract and inject on first activation ──────────────
  const activateEmbeddedSub = useCallback(async (subIdx: number) => {
    const sub = subtitles[subIdx]
    if (!sub || sub.streamIndex == null) return
    if (sub.vttContent) {
      setActiveSubIdx(subIdx)
      return
    }
    const vtt = await window.api.extractSubtitle(path, sub.streamIndex)
    if (!vtt) return
    setSubtitles((prev) => {
      const copy = [...prev]
      copy[subIdx] = { ...copy[subIdx], vttContent: vtt }
      return copy
    })
    setActiveSubIdx(subIdx)
  }, [subtitles, path])

  // ── Auto-select first subtitle on load ────────────────────────────────────
  // Per-series override takes priority: 1 = on, 0 = off, null/undefined = use global
  const effectiveAutoSub = autoSubtitleOverride != null ? Boolean(autoSubtitleOverride) : settings.auto_subtitle
  // A subtitle choice saved for the film/series wins; if its language isn't here, fall back to auto.
  useEffect(() => {
    if (autoSubDoneRef.current || !syncLoaded || subtitles.length === 0) return
    const savedKey = syncTarget?.subtitle_lang
    const savedIdx = savedKey ? findSubForKey(subtitles, savedKey) : -1
    if (savedKey === '' || (savedIdx === -1 && !effectiveAutoSub)) return
    autoSubDoneRef.current = true
    const idx = savedIdx === -1 ? 0 : savedIdx
    if (subtitles[idx].streamIndex != null) activateEmbeddedSub(idx)
    else setActiveSubIdx(idx)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subtitles.length, effectiveAutoSub, syncLoaded])

  // ── Auto-save bookmark every 10s ──────────────────────────────────────────
  useEffect(() => {
    if (!path || settings.auto_bookmark === false) return
    const interval = setInterval(() => {
      const dur = durationRef.current
      if (playingRef.current && dur > 0) {
        const video = videoRef.current
        const sec = video ? seekOffsetRef.current + video.currentTime : playedRef.current * dur
        // Skip first 10% to avoid spamming bookmarks at the start of an episode
        if (sec > 5 && sec / dur >= 0.1) window.api.saveBookmark(path, sec)
      }
    }, 10000)
    return () => clearInterval(interval)
  }, [path, settings.auto_bookmark])

  // ── Save bookmark on exit ─────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      const video = videoRef.current
      const dur = durationRef.current
      const sec = video ? seekOffsetRef.current + video.currentTime : playedRef.current * dur
      // Skip if the episode was just confirmed watched — that path already clears the bookmark
      if (autoBookmarkRef.current !== false && path && !endedRef.current) {
        // Skip first 10%; manual 🔖 still saves anywhere
        if (dur > 0 && sec > 5 && sec / dur >= 0.1) window.api.saveBookmark(path, sec)
      }
      loadBookmarks()
      // Clean up WebAudio context if it was lazily created
      if (audioCtxRef.current) {
        try { audioCtxRef.current.close() } catch { /* ignore */ }
        audioCtxRef.current = null
        gainNodeRef.current = null
      }
    }
  }, [])

  // ── Controls visibility ────────────────────────────────────────────────────
  const showControls = useCallback(() => {
    lockControlsRef.current = false   // mouse moved — unlock skip-lock
    setControlsVisible(true)
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => {
      if (playing && !lockControlsRef.current) setControlsVisible(false)
    }, HIDE_DELAY)
  }, [playing])

  useEffect(() => {
    if (!playing) {
      setControlsVisible(true)
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    } else {
      hideTimerRef.current = setTimeout(() => {
        if (!lockControlsRef.current) setControlsVisible(false)
      }, HIDE_DELAY)
    }
    return () => { if (hideTimerRef.current) clearTimeout(hideTimerRef.current) }
  }, [playing])

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      // The whole page, not the player: the player remounts on next episode, which would drop fullscreen
      document.documentElement.requestFullscreen()
      setFullscreen(true)
    } else {
      document.exitFullscreen()
      setFullscreen(false)
    }
  }

  // Capture current frame before the stream restarts so the screen doesn't go black
  const freezeFrame = (): void => {
    const video = videoRef.current
    const canvas = frameCanvasRef.current
    if (video && canvas && video.videoWidth > 0 && video.readyState >= 2) {
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      try {
        canvas.getContext('2d')?.drawImage(video, 0, 0)
        setShowFrozenFrame(true)
      } catch { /* cross-origin restriction — skip freeze */ }
    }
  }

  const seekTo = useCallback((targetSec: number) => {
    const clamped = Math.max(0, Math.min(duration, targetSec))
    setShowEnded(false)
    if (duration > 0) setPlayed(clamped / duration)
    lastSeekTimeRef.current = Date.now()
    if (isTranscoded) {
      freezeFrame()
      seekingRef.current = true
      setSeekOffset(Math.floor(clamped))
    } else {
      seekingRef.current = true
      if (videoRef.current) videoRef.current.currentTime = clamped
    }
  }, [duration, isTranscoded])

  const skip = useCallback((delta: number) => {
    const currentAbs = isTranscoded
      ? seekOffset + (videoRef.current?.currentTime ?? 0)
      : (videoRef.current?.currentTime ?? 0)
    seekTo(currentAbs + delta)
    lockControlsRef.current = true     // prevent any pending or future timer from hiding
    setControlsVisible(true)
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
  }, [isTranscoded, seekOffset, seekTo])

  const doNavigateBack = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen()
    if (isEpisode && showId) navigate('/shows', { state: { selectedShow: showId, selectedSeason: seasonNumber } })
    else navigate(-1)
  }, [isEpisode, showId, seasonNumber, navigate])

  // Leave this video, first offering to mark it watched when near the end
  const leaveVia = useCallback((nav: () => void) => {
    const dur = durationRef.current
    const video = videoRef.current
    const sec = video ? seekOffsetRef.current + video.currentTime : playedRef.current * dur
    const remaining = dur - sec
    if (isEpisode && !initialWatched && !endedRef.current && dur > 0 && (remaining < 300 || sec / dur >= 0.75)) {
      pendingNavRef.current = nav
      setShowMarkWatchedPrompt(true)
      setPlaying(false)
    } else {
      nav()
    }
  }, [isEpisode, initialWatched])

  const tryExit = useCallback(() => leaveVia(doNavigateBack), [leaveVia, doNavigateBack])

  const playNext = () => {
    if (!show || !showEpisodes || !nextEp) return
    // ponytail: boost above 100% isn't carried, it needs a WebAudio graph that can block playback at mount
    const carry = { volume: Math.min(volume, 1), muted, speed }
    const state = { ...episodePlayerState(show, nextEp, showEpisodes), carry }
    leaveVia(() => navigate('/player', { replace: true, state }))
  }

  const handleSeekClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    seekTo(frac * duration)
  }

  const handleResumeYes = () => {
    if (bookmark !== null) seekTo(bookmark)
    setShowResumePrompt(false)
    setPlaying(true)
    setHasStarted(true)
  }
  const handleResumeNo = () => {
    setShowResumePrompt(false)
    setPlaying(true)
    setHasStarted(true)
    setBookmark(null)
  }

  const handleEnded = () => {
    endedRef.current = true
    setShowEnded(true)
    setPlaying(false)
    if (path) window.api.deleteBookmark(path)
    if (isEpisode && path) {
      window.api.markWatched(path, true)
      if (showId != null) setEpisodeWatched(showId, path, true)
    }
  }

  const handleMarkWatchedYes = () => {
    if (path) {
      window.api.markWatched(path, true)
      window.api.deleteBookmark(path)
      if (showId != null) setEpisodeWatched(showId, path, true)
    }
    endedRef.current = true // treat as handled — skip the exit-cleanup's bookmark save
    const nav = pendingNavRef.current
    pendingNavRef.current = null
    setShowMarkWatchedPrompt(false)
    nav?.()
  }

  const handleMarkWatchedNo = () => {
    const nav = pendingNavRef.current
    pendingNavRef.current = null
    setShowMarkWatchedPrompt(false)
    nav?.()
  }

  const selectSubtitle = (idx: number) => {
    if (subtitles[idx]?.streamIndex != null) {
      activateEmbeddedSub(idx)
    } else {
      setActiveSubIdx(idx)
    }
  }

  const handleImportSubtitle = async () => {
    const sub = await window.api.importSubtitle() as SubtitleFile | null
    if (!sub) return
    setSubtitles((prev) => {
      setActiveSubIdx(prev.length)
      return [...prev, sub]
    })
  }

  const selectAudio = (idx: number) => {
    if (idx === activeAudioIdx) return
    const actualSec = seekOffset + (videoRef.current?.currentTime ?? 0)
    setHasStarted(false)
    setPlaying(false)
    seekingRef.current = true
    setSeekOffset(Math.floor(actualSec))
    setActiveAudioIdx(idx)
    window.api.needsTranscode(path, idx).then((t) => setIsTranscoded(t || forceTranscode))
  }

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (showResumePrompt || showMarkWatchedPrompt) return
      const targetTag = (e.target as HTMLElement)?.tagName
      if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return
      switch (e.code) {
        case 'Space': e.preventDefault(); setPlaying((p) => !p); break
        case 'ArrowRight':
          e.preventDefault()
          skip(10)
          break
        case 'ArrowLeft':
          e.preventDefault()
          skip(-10)
          break
        case 'KeyF': toggleFullscreen(); break
        case 'KeyM': setMuted((m) => !m); break
        case 'KeyL':
          // Language — cycle audio tracks
          if (audioStreams.length > 1) selectAudio((activeAudioIdx + 1) % audioStreams.length)
          break
        case 'KeyS':
          // Subtitles — cycle through Off / each available track
          if (subtitles.length > 0) {
            const next = activeSubIdx + 1 >= subtitles.length ? -1 : activeSubIdx + 1
            if (next === -1) setActiveSubIdx(-1)
            else selectSubtitle(next)
          }
          break
        case 'KeyC':
          // Subtitles — quick on/off toggle, remembering the last track used
          if (activeSubIdx !== -1) {
            setActiveSubIdx(-1)
          } else if (subtitles.length > 0) {
            const idx = lastSubIdxRef.current >= 0 && lastSubIdxRef.current < subtitles.length ? lastSubIdxRef.current : 0
            selectSubtitle(idx)
          }
          break
        case 'Escape':
          if (showSpeedMenu || showHelm) {
            setShowSpeedMenu(false); setShowHelm(false)
          } else if (document.fullscreenElement) {
            document.exitFullscreen()
          } else {
            tryExit()
          }
          break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [showResumePrompt, showMarkWatchedPrompt, skip, showSpeedMenu, showHelm, tryExit, audioStreams, activeAudioIdx, subtitles, activeSubIdx, selectAudio, selectSubtitle])

  if (!path) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: 'var(--text-dim)' }}>
        No media selected.
      </div>
    )
  }

  const bookmarkFrac = bookmark != null && duration > 0 ? bookmark / duration : null
  const activeHelmTab = audioStreams.length > 0 ? helmTab : 'subtitles'

  return (
    <div
      className="player-screen"
      onMouseMove={showControls}
      onFocus={showControls}
      onWheel={showControls}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('.player-controls')) return
        if ((e.target as HTMLElement).closest('.player-back-btn')) return
        if ((e.target as HTMLElement).closest('.resume-prompt')) return
        if (showHelm) { setShowHelm(false); return }
        setPlaying((p) => !p)
      }}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('.player-controls')) return
        if ((e.target as HTMLElement).closest('.player-back-btn')) return
        if ((e.target as HTMLElement).closest('.resume-prompt')) return
        toggleFullscreen()
      }}
    >
      <div className={`player-video-wrap ${controlsVisible ? 'controls-visible' : ''}`}>
        <video
          ref={videoRef}
          src={src || undefined}
          crossOrigin="anonymous"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', objectFit: 'contain' }}
          onCanPlay={(e) => {
            errorCheckIdRef.current++ // cancel any pending deferred error — the stream recovered
            setVideoError(null)
            setShowFrozenFrame(false)
            const isSeeking = seekingRef.current
            if (hasStarted && !isSeeking && !playing) return
            seekingRef.current = false
            const firstLoad = !hasStarted
            if (firstLoad) {
              setHasStarted(true)
              if (!lastWatchedCalledRef.current) {
                lastWatchedCalledRef.current = true
                updateLastWatched(path)
              }
            }
            if (!showResumePrompt && (firstLoad || playing)) {
              e.currentTarget.play().catch(console.error)
              if (firstLoad) setPlaying(true)
            }
          }}
          onError={(e) => {
            const el = e.currentTarget
            const code = el.error?.code ?? 0
            const msg = el.error?.message ?? 'unknown'
            if (code === 1) return

            const duringSeeking = seekingRef.current || Date.now() - lastSeekTimeRef.current < 3000

            // Suppress NETWORK errors during/after a seek (dying old FFmpeg stream) or after natural end
            if (code === 2 && (endedRef.current || duringSeeking)) return
            // Suppress SRC_NOT_SUPPORTED during/after a seek — when src changes to include startSec,
            // Chromium can fire a transient code-4 error before the new FFmpeg stream is ready.
            // Letting it through clears seekingRef, which causes onCanPlay to return early and
            // the video never plays.
            if (code === 4 && duringSeeking) return

            seekingRef.current = false
            setShowFrozenFrame(false)
            const at = Math.floor(seekOffset + el.currentTime)
            const labels: Record<number, string> = { 2: 'NETWORK', 3: 'DECODE', 4: 'SRC_NOT_SUPPORTED' }
            // The file may simply not be reachable yet (e.g. an external drive still
            // mounting), so retry the existence check a few times before giving up —
            // avoids flashing an error for what is really just a slow drive.
            const checkId = ++notFoundCheckIdRef.current
            const check = (attempt: number): void => {
              window.api.fileExists(path).then((exists) => {
                if (checkId !== notFoundCheckIdRef.current) return // path changed or a newer check superseded this one
                if (!exists) {
                  if (attempt < NOT_FOUND_RETRY_DELAYS_MS.length) {
                    setTimeout(() => check(attempt + 1), NOT_FOUND_RETRY_DELAYS_MS[attempt])
                  } else {
                    setVideoError(`Content not found.\n\nCheck that your storage device is connected, then try again.\n\n${path}`)
                  }
                  return
                }
                // One automatic recovery before bothering the user: restart the stream at the current
                // position, via ffmpeg if direct play is what failed (e.g. an MP4 whose H.264 stream
                // Chromium's decoder rejects but ffmpeg can remux).
                if (Date.now() - recoveredAtRef.current > RECOVERY_WINDOW_MS) {
                  recoveredAtRef.current = Date.now()
                  console.warn(`[player] ${code}: ${msg} — recovering at ${at}s${isTranscoded ? '' : ' via transcode'}`)
                  seekingRef.current = true
                  lastSeekTimeRef.current = Date.now()
                  if (!isTranscoded) { setForceTranscode(true); setIsTranscoded(true) }
                  setSeekOffset(at)
                  setRetryKey((k) => k + 1)
                  return
                }
                reportError(`${labels[code] ?? `Error ${code}`}: ${msg}`)
              })
            }
            check(0)
          }}
          onTimeUpdate={(e) => {
            const t = seekOffset + e.currentTarget.currentTime
            if (duration > 0) setPlayed(t / duration)
            if (activeCues.length > 0) {
              const adjusted = t - subOffset
              const cue = activeCues.find(c => adjusted >= c.start && adjusted < c.end) ?? null
              const text = cue?.text ?? null
              setCurrentCueText(prev => prev !== text ? text : prev)
            } else if (currentCueText !== null) {
              setCurrentCueText(null)
            }
          }}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration
            if (isFinite(d) && d > 0) setDuration((prev) => (prev > 0 ? prev : d))
          }}
          onSeeked={() => { if (!isTranscoded) seekingRef.current = false }}
          onEnded={handleEnded}
          onPlaying={() => setShowEnded(false)}
        />

        {/* Frozen frame shown during transcoded seek */}
        <canvas
          ref={frameCanvasRef}
          style={{
            display: showFrozenFrame ? 'block' : 'none',
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            background: '#000',
            zIndex: 5,
          }}
        />

        {/* Subtitle overlay */}
        {currentCueText && !showFrozenFrame && (
          <div
            className="subtitle-overlay"
            style={{
              fontSize: settings.subtitle_size === 'small' ? 16 : settings.subtitle_size === 'large' ? 30 : settings.subtitle_size === 'xl' ? 42 : settings.subtitle_size === 'xxl' ? 56 : 22,
              color: settings.subtitle_color ?? '#ffffff',
              background: settings.subtitle_bg ? 'rgba(0,0,0,0.7)' : undefined,
              padding: settings.subtitle_bg ? '2px 12px' : undefined,
              borderRadius: settings.subtitle_bg ? 4 : undefined,
            }}
          >
            {currentCueText}
          </div>
        )}

        {videoError && (
          <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', background: 'rgba(180,20,20,0.92)', color: '#fff', padding: '20px 28px', borderRadius: 8, zIndex: 20, maxWidth: '80%', textAlign: 'center', fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>Video Error</div>
            {videoError}
          </div>
        )}

        <button
          className="player-back-btn"
          style={{ opacity: controlsVisible ? 1 : 0, transition: 'opacity 0.3s' }}
          onClick={(e) => {
            e.stopPropagation()
            tryExit()
          }}
        >
          ← Back
        </button>

        {showResumePrompt && (
          <div className="resume-prompt" onClick={(e) => e.stopPropagation()}>
            <h3>Resume Voyage?</h3>
            <p>Continue from {formatTime(bookmark ?? 0)}?</p>
            <div className="resume-actions">
              <button className="btn btn-ghost" onClick={handleResumeNo}>Start Over</button>
              <button className="btn btn-primary" onClick={handleResumeYes}>▶ Resume</button>
            </div>
          </div>
        )}

        {showMarkWatchedPrompt && (
          <div className="resume-prompt" onClick={(e) => e.stopPropagation()}>
            <h3>Mark as Watched?</h3>
            <p>You're near the end — mark this episode as watched?</p>
            <div className="resume-actions">
              <button className="btn btn-ghost" onClick={handleMarkWatchedNo}>Not Yet</button>
              <button className="btn btn-primary" onClick={handleMarkWatchedYes}>Mark Watched</button>
            </div>
          </div>
        )}

        {showEnded && nextEp && !showMarkWatchedPrompt && (
          <div className="resume-prompt" onClick={(e) => e.stopPropagation()}>
            <h3>Next Episode</h3>
            <p>
              {nextEp.episode_number != null ? `Episode ${nextEp.episode_number}` : ''}
              {nextEp.episode_number != null && nextEp.title ? ' - ' : ''}
              {nextEp.title ?? ''}
            </p>
            <div className="resume-actions">
              <button className="btn btn-ghost" onClick={doNavigateBack}>Back to Series</button>
              <button className="btn btn-primary" autoFocus onClick={playNext}>▶ Continue</button>
            </div>
          </div>
        )}

        {bookmarkToast && (
          <div className="bookmark-toast">
            🔖 Bookmarked
          </div>
        )}

        <div
          className={`player-controls ${controlsVisible ? '' : 'hidden'}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="seek-bar-wrap"
            onClick={handleSeekClick}
            role="slider"
            tabIndex={0}
            aria-label="Seek"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(played * duration)}
            aria-valuetext={`${formatTime(played * duration)} of ${formatTime(duration)}`}
            onKeyDown={(e) => {
              if (e.key === 'Home') { e.preventDefault(); seekTo(0) }
              else if (e.key === 'End') { e.preventDefault(); seekTo(duration) }
            }}
          >
            <div className="seek-bar-track">
              <div className="seek-bar-fill" style={{ width: `${played * 100}%` }} />
              {bookmarkFrac != null && (
                <div className="seek-bookmark-marker" style={{ left: `${bookmarkFrac * 100}%` }} />
              )}
            </div>
          </div>

          <div className="player-row">
            <button className="player-btn" onClick={() => setPlaying((p) => !p)}>
              {playing ? '⏸' : '▶'}
            </button>
            <button className="player-btn" style={{ fontSize: 16 }} onClick={() => skip(-10)}>⏪</button>
            <button className="player-btn" style={{ fontSize: 16 }} onClick={() => skip(10)}>⏩</button>
            {nextEp && (
              <button className="player-btn" style={{ fontSize: 16 }} onClick={playNext} title="Next episode" aria-label="Next episode">⏭</button>
            )}

            <span className="player-time">
              {formatTime(played * duration)} / {formatTime(duration)}
            </span>

            <div className="player-title">{title}</div>

            <div className="volume-wrap">
              <button className="player-btn" style={{ fontSize: 16 }} onClick={() => setMuted((m) => !m)}>
                {muted ? '🔇' : volume > 0.5 ? '🔊' : '🔉'}
              </button>
              {!muted && volume > 1 && (
                <span style={{ fontSize: 11, color: 'var(--gold)', minWidth: 34, textAlign: 'right' }}>
                  {Math.round(volume * 100)}%
                </span>
              )}
              <input
                type="range" className="volume-slider"
                min={0} max={2} step={0.01}
                value={muted ? 0 : volume}
                onChange={async (e) => {
                  const v = parseFloat(e.target.value)
                  if (v > 1) {
                    // Lazy-init WebAudio gain node on first above-100% use.
                    // Await ctx.resume() so the context is running before audio flows through it —
                    // a fire-and-forget resume leaves the context suspended, silencing the hijacked audio.
                    if (!audioCtxRef.current) {
                      const video = videoRef.current
                      if (video) {
                        try {
                          const ctx = new AudioContext()
                          await ctx.resume()
                          const source = ctx.createMediaElementSource(video)
                          const gain = ctx.createGain()
                          gain.gain.value = v
                          source.connect(gain)
                          gain.connect(ctx.destination)
                          audioCtxRef.current = ctx
                          gainNodeRef.current = gain
                          video.volume = 1
                        } catch { /* WebAudio unavailable */ }
                      }
                    }
                    if (gainNodeRef.current) gainNodeRef.current.gain.value = v
                  } else {
                    if (gainNodeRef.current) gainNodeRef.current.gain.value = v
                    if (videoRef.current && !audioCtxRef.current) videoRef.current.volume = v
                  }
                  setVolume(v)
                  setMuted(false)
                }}
              />
            </div>

            <div className="player-menu-wrap" style={{ position: 'relative' }}>
              <button
                className="speed-btn"
                onClick={() => { setShowSpeedMenu((v) => !v); setShowHelm(false) }}
              >
                {Number.isInteger(speed) ? speed : parseFloat(speed.toFixed(2))}×
              </button>
              {showSpeedMenu && (
                <div className="player-track-menu" style={{ minWidth: 110 }}>
                  {PRESET_SPEEDS.map((s) => (
                    <button
                      key={s}
                      className={`track-menu-item ${speed === s ? 'active' : ''}`}
                      onClick={() => { setSpeed(s); setShowSpeedMenu(false); setCustomSpeedInput('') }}
                    >
                      {s}×
                    </button>
                  ))}
                  <div style={{ padding: '6px 10px', borderTop: '1px solid rgba(255,255,255,0.08)', display: 'flex', gap: 4, alignItems: 'center' }}>
                    <input
                      type="number"
                      min={0.1}
                      max={10}
                      step={0.1}
                      placeholder="custom"
                      value={customSpeedInput}
                      onChange={(e) => setCustomSpeedInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const v = parseFloat(customSpeedInput)
                          if (v >= 0.1 && v <= 10) { setSpeed(v); setShowSpeedMenu(false) }
                        }
                      }}
                      onClick={(e) => e.stopPropagation()}
                      style={{ width: 60, background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: 3, color: '#fff', fontSize: 12, padding: '3px 6px', outline: 'none' }}
                    />
                    <button
                      className="track-menu-item"
                      style={{ padding: '3px 8px', flex: 'none', minWidth: 'unset' }}
                      onClick={() => {
                        const v = parseFloat(customSpeedInput)
                        if (v >= 0.1 && v <= 10) { setSpeed(v); setShowSpeedMenu(false) }
                      }}
                    >
                      Set
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Audio and subtitles */}
            <div className="player-menu-wrap" style={{ position: 'relative' }}>
              <button
                className={`player-btn helm-btn ${audioOffset !== 0 || activeAudioIdx > 0 || activeSubIdx !== -1 ? 'active' : ''}`}
                onClick={() => { setShowHelm((v) => !v); setShowSpeedMenu(false) }}
                title="Audio & subtitles"
                aria-label="Audio and subtitles"
                aria-expanded={showHelm}
              >
                <WheelArt />
              </button>
              {showHelm && (
                <div className="player-track-menu helm-panel" onKeyDown={showControls}>
                  {audioStreams.length > 0 && (
                    <div className="helm-tabs" role="tablist">
                      <button role="tab" aria-selected={activeHelmTab === 'audio'} className={`helm-tab ${activeHelmTab === 'audio' ? 'active' : ''}`} onClick={() => setHelmTab('audio')}>Audio</button>
                      <button role="tab" aria-selected={activeHelmTab === 'subtitles'} className={`helm-tab ${activeHelmTab === 'subtitles' ? 'active' : ''}`} onClick={() => setHelmTab('subtitles')}>Subtitles</button>
                    </div>
                  )}
                  {activeHelmTab === 'audio' ? (
                    <>
                      <div className="helm-title">Sound the Ship&apos;s Bell</div>
                      {audioStreams.length > 1 && audioStreams.map((s, i) => (
                        <button
                          key={i}
                          className={`track-menu-item ${i === activeAudioIdx ? 'active' : ''}`}
                          onClick={() => selectAudio(i)}
                        >
                          {s.lang ? s.lang.toUpperCase() : `Track ${i + 1}`}
                          <span className="track-codec">{s.codecName}</span>
                        </button>
                      ))}
                      <ShipWheel
                        label="Audio sync"
                        value={audioOffset}
                        step={AUDIO_SYNC_STEP}
                        max={AUDIO_SYNC_MAX}
                        onChange={setAudioOffset}
                      />
                      <p className="helm-hint">Sound comes after the picture? Turn left.</p>
                      {syncSaveRow}
                    </>
                  ) : (
                    <>
                      <div className="helm-title">The Captain&apos;s Words</div>
                        <button
                          className={`track-menu-item ${activeSubIdx === -1 ? 'active' : ''}`}
                          onClick={() => setActiveSubIdx(-1)}
                        >
                          Off
                        </button>
                        {subtitles.map((s, i) => (
                          <button
                            key={i}
                            className={`track-menu-item ${i === activeSubIdx ? 'active' : ''}`}
                            onClick={() => selectSubtitle(i)}
                          >
                            {s.label}
                            {s.streamIndex != null && <span className="track-codec">embedded</span>}
                          </button>
                        ))}
                        <button
                          className="track-menu-item"
                          style={{ color: 'rgba(255,255,255,0.55)', fontSize: 12 }}
                          onClick={handleImportSubtitle}
                        >
                          + Import from file…
                        </button>
                        <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', padding: '6px 10px 4px', display: 'flex', flexDirection: 'column', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                          <ShipWheel
                            label="Subtitle sync"
                            value={subOffset}
                            step={parseFloat(syncStepInput) || settings.subtitle_sync_step || 0.5}
                            max={SUB_SYNC_MAX}
                            onChange={setSubOffset}
                          />
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.5)', flex: 1 }}>Step</span>
                            <input
                              type="number"
                              min={0.1}
                              max={30}
                              step={0.1}
                              placeholder={String(settings.subtitle_sync_step ?? 0.5)}
                              value={syncStepInput}
                              onChange={(e) => setSyncStepInput(e.target.value)}
                              onBlur={(e) => {
                                const v = parseFloat(e.target.value)
                                if (v >= 0.1 && v <= 30) { saveSettings({ subtitle_sync_step: v }); setSyncStepInput('') }
                                else setSyncStepInput('')
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  const v = parseFloat(syncStepInput)
                                  if (v >= 0.1 && v <= 30) { saveSettings({ subtitle_sync_step: v }); setSyncStepInput('') }
                                  else setSyncStepInput('')
                                }
                                e.stopPropagation()
                              }}
                              style={{ width: 56, background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: 3, color: '#fff', fontSize: 12, padding: '3px 6px', outline: 'none' }}
                            />
                            <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.5)' }}>s</span>
                          </div>
                          {syncSaveRow}
                        </div>
                    </>
                  )}
                </div>
              )}
            </div>

            <button
              className={`player-btn${bookmarkToast ? ' bookmark-btn-glow' : ''}`}
              onClick={() => {
                if (path) {
                  window.api.saveBookmark(path, played * duration)
                  setBookmarkToast(true)
                  setTimeout(() => setBookmarkToast(false), 1800)
                }
              }}
              title="Save bookmark"
            >
              🔖
            </button>

            <button className="player-btn" onClick={toggleFullscreen}>
              {fullscreen ? '⊡' : '⛶'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
