import { create } from 'zustand'
import type { MediaItem, Episode, AppSettings, Tag, OrphanEntry } from '../../../preload/index.d'

interface AppStore {
  shows: MediaItem[]
  movies: MediaItem[]
  others: MediaItem[]
  episodes: Record<number, Episode[]>
  nextEpisodes: Record<number, Episode>
  settings: AppSettings
  isScanning: boolean
  isFetchingTmdb: boolean
  lastScanResult: { shows: number; movies: number } | null
  tags: Tag[]
  mediaTags: Record<number, number[]>
  bookmarks: Record<string, number> // path → timestamp_seconds
  orphans: OrphanEntry[] | null // missing-file entries awaiting the user's decision

  loadShows: () => Promise<void>
  loadMovies: () => Promise<void>
  loadOthers: () => Promise<void>
  loadEpisodes: (showId: number) => Promise<void>
  reloadEpisodes: (showId: number) => Promise<void>
  loadNextEpisodes: () => Promise<void>
  setEpisodeWatched: (showId: number, episodePath: string, watched: boolean) => void
  scanMedia: () => Promise<void>
  checkOrphans: () => Promise<OrphanEntry[]>
  dismissOrphans: () => void
  cleanOrphans: (episodeIds: number[], movieIds: number[]) => Promise<void>
  fetchTmdb: () => Promise<void>
  loadSettings: () => Promise<void>
  saveSettings: (data: Partial<AppSettings>) => Promise<void>
  loadTags: () => Promise<void>
  loadMediaTags: () => Promise<void>
  loadBookmarks: () => Promise<void>
  removeBookmark: (path: string) => Promise<void>
  updateLastWatched: (mediaPath: string) => Promise<void>
  addTag: (name: string) => Promise<Tag | null>
  deleteTag: (id: number) => Promise<void>
  setMediaTags: (mediaId: number, tagIds: number[]) => Promise<void>
  updateItemPoster: (mediaId: number, type: 'movie' | 'show', posterBase64: string) => void
  setFavorite: (mediaId: number, type: 'movie' | 'show', fav: boolean) => Promise<void>
  setTitleOverride: (mediaId: number, type: 'movie' | 'show', override: string | null) => Promise<void>
  setSeriesSubtitle: (mediaId: number, value: number | null) => Promise<void>
}

export const useStore = create<AppStore>((set, get) => ({
  shows: [],
  movies: [],
  others: [],
  episodes: {},
  nextEpisodes: {},
  settings: {},
  isScanning: false,
  isFetchingTmdb: false,
  lastScanResult: null,
  tags: [],
  mediaTags: {},
  bookmarks: {},
  orphans: null,

  loadShows: async () => {
    if (get().shows.length > 0) return
    const shows = await window.api.getMedia('show')
    set({ shows: shows as MediaItem[] })
  },

  loadMovies: async () => {
    if (get().movies.length > 0) return
    const movies = await window.api.getMedia('movie')
    set({ movies: movies as MediaItem[] })
  },

  loadOthers: async () => {
    if (get().others.length > 0) return
    const others = await window.api.getMedia('other')
    set({ others: others as MediaItem[] })
  },

  loadEpisodes: async (showId: number) => {
    if (get().episodes[showId]) return
    const eps = await window.api.getEpisodes(showId)
    set((s) => ({ episodes: { ...s.episodes, [showId]: eps as Episode[] } }))
  },

  reloadEpisodes: async (showId: number) => {
    const eps = await window.api.getEpisodes(showId)
    set((s) => ({ episodes: { ...s.episodes, [showId]: eps as Episode[] } }))
  },

  loadNextEpisodes: async () => {
    const result = await window.api.getNextEpisodes()
    set({ nextEpisodes: result as Record<number, Episode> })
  },

  setEpisodeWatched: (showId: number, episodePath: string, watched: boolean) => {
    set((s) => ({
      episodes: {
        ...s.episodes,
        [showId]: (s.episodes[showId] ?? []).map((e) =>
          e.path === episodePath ? { ...e, watched } : e
        )
      }
    }))
  },

  scanMedia: async () => {
    set({ isScanning: true })
    try {
      const result = await window.api.scanMedia()
      set({ lastScanResult: result, shows: [], movies: [], others: [], episodes: {}, nextEpisodes: {} })
      await Promise.all([get().loadShows(), get().loadMovies(), get().loadOthers(), get().loadNextEpisodes()])
    } finally {
      set({ isScanning: false })
    }
    await get().checkOrphans()
  },

  checkOrphans: async () => {
    const orphans = await window.api.getOfflineEntries()
    set({ orphans: orphans.length > 0 ? orphans : null })
    return orphans
  },

  dismissOrphans: () => set({ orphans: null }),

  cleanOrphans: async (episodeIds: number[], movieIds: number[]) => {
    await window.api.cleanOrphans(episodeIds, movieIds)
    set({ orphans: null, shows: [], movies: [], others: [], episodes: {}, nextEpisodes: {} })
    await Promise.all([get().loadShows(), get().loadMovies(), get().loadOthers(), get().loadNextEpisodes(), get().loadBookmarks()])
  },

  fetchTmdb: async () => {
    set({ isFetchingTmdb: true })
    try {
      await window.api.fetchTmdb()
      set({ shows: [], movies: [] })
      await Promise.all([get().loadShows(), get().loadMovies()])
    } finally {
      set({ isFetchingTmdb: false })
    }
  },

  loadSettings: async () => {
    const settings = await window.api.getSettings()
    set({ settings: settings as AppSettings })
  },

  saveSettings: async (data: Partial<AppSettings>) => {
    await window.api.saveSettings(data as Record<string, unknown>)
    set((s) => ({ settings: { ...s.settings, ...data } }))
  },

  loadTags: async () => {
    const tags = await window.api.getTags()
    set({ tags: tags as Tag[] })
  },

  loadMediaTags: async () => {
    const mediaTags = await window.api.getAllMediaTags()
    set({ mediaTags })
  },

  loadBookmarks: async () => {
    const rows = await window.api.getAllBookmarks()
    const bookmarks: Record<string, number> = {}
    for (const r of rows) bookmarks[r.media_path] = r.timestamp_seconds
    set({ bookmarks })
  },

  removeBookmark: async (path: string) => {
    await window.api.deleteBookmark(path)
    set((s) => {
      const bookmarks = { ...s.bookmarks }
      delete bookmarks[path]
      return { bookmarks }
    })
  },

  updateLastWatched: async (mediaPath: string) => {
    const result = await window.api.updateLastWatched(mediaPath)
    if (!result) return
    const { mediaId, type, last_watched_at } = result
    if (type === 'movie') {
      set((s) => ({ movies: s.movies.map((m) => m.id === mediaId ? { ...m, last_watched_at } : m) }))
    } else {
      set((s) => ({ shows: s.shows.map((sh) => sh.id === mediaId ? { ...sh, last_watched_at } : sh) }))
    }
  },

  addTag: async (name: string) => {
    const tag = await window.api.addTag(name)
    if (tag) set((s) => ({ tags: [...s.tags, tag as Tag] }))
    return tag as Tag | null
  },

  deleteTag: async (id: number) => {
    await window.api.deleteTag(id)
    set((s) => ({ tags: s.tags.filter((t) => t.id !== id) }))
  },

  setMediaTags: async (mediaId: number, tagIds: number[]) => {
    await window.api.setMediaTags(mediaId, tagIds)
    set((s) => ({ mediaTags: { ...s.mediaTags, [mediaId]: tagIds } }))
  },

  updateItemPoster: (mediaId: number, type: 'movie' | 'show', posterBase64: string) => {
    if (type === 'movie') {
      set((s) => ({
        movies: s.movies.map((m) => m.id === mediaId ? { ...m, poster_base64: posterBase64 } : m),
        others: s.others.map((m) => m.id === mediaId ? { ...m, poster_base64: posterBase64 } : m),
      }))
    } else {
      set((s) => ({ shows: s.shows.map((sh) => sh.id === mediaId ? { ...sh, poster_base64: posterBase64 } : sh) }))
    }
  },

  setFavorite: async (mediaId: number, type: 'movie' | 'show', fav: boolean) => {
    await window.api.setFavorite(mediaId, fav)
    const patch = (item: MediaItem) => item.id === mediaId ? { ...item, favorite: fav ? 1 : 0 } : item
    if (type === 'movie') {
      set((s) => ({ movies: s.movies.map(patch), others: s.others.map(patch) }))
    } else {
      set((s) => ({ shows: s.shows.map(patch) }))
    }
  },

  setTitleOverride: async (mediaId: number, type: 'movie' | 'show', override: string | null) => {
    await window.api.setTitleOverride(mediaId, override)
    const patch = (item: MediaItem) => item.id === mediaId ? { ...item, title_override: override } : item
    if (type === 'movie') {
      set((s) => ({ movies: s.movies.map(patch), others: s.others.map(patch) }))
    } else {
      set((s) => ({ shows: s.shows.map(patch) }))
    }
  },

  setSeriesSubtitle: async (mediaId: number, value: number | null) => {
    await window.api.setSeriesSubtitle(mediaId, value)
    set((s) => ({ shows: s.shows.map((sh) => sh.id === mediaId ? { ...sh, auto_subtitle: value } : sh) }))
  },
}))
