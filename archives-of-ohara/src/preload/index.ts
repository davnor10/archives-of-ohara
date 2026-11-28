import { contextBridge, ipcRenderer } from 'electron'

const api = {
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  setZoom: (factor: number) => ipcRenderer.send('set-zoom', factor),

  getSettings: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('get-settings'),
  saveSettings: (data: Record<string, unknown>): Promise<void> =>
    ipcRenderer.invoke('save-settings', data),

  selectFolder: (): Promise<string | null> => ipcRenderer.invoke('select-folder'),

  scanMedia: (): Promise<{ shows: number; movies: number }> => ipcRenderer.invoke('scan-media'),
  cleanOrphans: (episodeIds: number[], movieIds: number[]): Promise<void> => ipcRenderer.invoke('clean-orphans', episodeIds, movieIds),
  getOfflineEntries: (): Promise<import('./index.d').OrphanEntry[]> => ipcRenderer.invoke('get-offline-entries'),
  fetchTmdb: (): Promise<boolean> => ipcRenderer.invoke('fetch-tmdb'),

  getMedia: (type: 'movie' | 'show'): Promise<unknown[]> => ipcRenderer.invoke('get-media', type),
  getEpisodes: (showId: number): Promise<unknown[]> => ipcRenderer.invoke('get-episodes', showId),
  getNextEpisodes: (): Promise<Record<number, unknown>> => ipcRenderer.invoke('get-next-episodes'),

  saveBookmark: (mediaPath: string, seconds: number): Promise<void> =>
    ipcRenderer.invoke('save-bookmark', mediaPath, seconds),
  getBookmark: (mediaPath: string): Promise<unknown | null> =>
    ipcRenderer.invoke('get-bookmark', mediaPath),
  deleteBookmark: (mediaPath: string): Promise<void> =>
    ipcRenderer.invoke('delete-bookmark', mediaPath),

  getPlaybackSync: (mediaPath: string): Promise<unknown | null> =>
    ipcRenderer.invoke('get-playback-sync', mediaPath),
  savePlaybackSync: (mediaId: number, prefs: unknown): Promise<void> =>
    ipcRenderer.invoke('save-playback-sync', mediaId, prefs),

  markWatched: (mediaPath: string, watched: boolean): Promise<void> =>
    ipcRenderer.invoke('mark-watched', mediaPath, watched),
  updateLastWatched: (mediaPath: string): Promise<unknown> =>
    ipcRenderer.invoke('update-last-watched', mediaPath),
  getAllBookmarks: (): Promise<unknown[]> =>
    ipcRenderer.invoke('get-all-bookmarks'),

  getMediaPort: (): Promise<number> => ipcRenderer.invoke('get-media-port'),

  getSubtitles: (videoPath: string): Promise<unknown[]> =>
    ipcRenderer.invoke('get-subtitles', videoPath),

  getStreams: (videoPath: string): Promise<unknown[]> =>
    ipcRenderer.invoke('get-streams', videoPath),

  getDuration: (videoPath: string): Promise<number> =>
    ipcRenderer.invoke('get-duration', videoPath),

  needsTranscode: (videoPath: string, audioIdx: number): Promise<boolean> =>
    ipcRenderer.invoke('needs-transcode', videoPath, audioIdx),

  extractSubtitle: (videoPath: string, streamIndex: number): Promise<string | null> =>
    ipcRenderer.invoke('extract-subtitle', videoPath, streamIndex),

  importSubtitle: (): Promise<unknown> => ipcRenderer.invoke('import-subtitle'),

  getTags: (): Promise<unknown[]> => ipcRenderer.invoke('get-tags'),
  addTag: (name: string): Promise<unknown | null> => ipcRenderer.invoke('add-tag', name),
  deleteTag: (id: number): Promise<void> => ipcRenderer.invoke('delete-tag', id),
  getAllMediaTags: (): Promise<Record<number, number[]>> => ipcRenderer.invoke('get-all-media-tags'),
  setMediaTags: (mediaId: number, tagIds: number[]): Promise<void> =>
    ipcRenderer.invoke('set-media-tags', mediaId, tagIds),

  fileExists: (filePath: string): Promise<boolean> =>
    ipcRenderer.invoke('file-exists', filePath),

  setFavorite: (mediaId: number, fav: boolean): Promise<void> =>
    ipcRenderer.invoke('set-favorite', mediaId, fav),

  searchTmdb: (title: string, type: string): Promise<unknown[]> =>
    ipcRenderer.invoke('search-tmdb', title, type),
  setTmdb: (mediaId: number, tmdbId: number, type: string): Promise<string | null> =>
    ipcRenderer.invoke('set-tmdb', mediaId, tmdbId, type),

  setTitleOverride: (mediaId: number, override: string | null): Promise<void> =>
    ipcRenderer.invoke('set-title-override', mediaId, override),
  setSeriesSubtitle: (mediaId: number, value: number | null): Promise<void> =>
    ipcRenderer.invoke('set-series-subtitle', mediaId, value),

  getAppVersion: (): Promise<string> => ipcRenderer.invoke('get-app-version'),
  checkForUpdates: (): Promise<{ status: string; message?: string }> =>
    ipcRenderer.invoke('check-for-updates'),
  installUpdate: () => ipcRenderer.send('install-update'),
  onUpdateAvailable: (cb: (info: unknown) => void) => {
    ipcRenderer.on('update-available', (_e, info) => cb(info))
  },
  onUpdateNotAvailable: (cb: () => void) => {
    ipcRenderer.on('update-not-available', cb)
  },
  onUpdateDownloaded: (cb: () => void) => {
    ipcRenderer.on('update-downloaded', cb)
  },
  onUpdateError: (cb: (message: string) => void) => {
    ipcRenderer.on('update-error', (_e, msg) => cb(msg))
  },
  onTranscodeError: (cb: (message: string) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, msg: string) => cb(msg)
    ipcRenderer.on('transcode-error', handler)
    return () => ipcRenderer.removeListener('transcode-error', handler)
  },
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore
  window.api = api
}
