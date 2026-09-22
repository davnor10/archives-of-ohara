import { readdirSync, statSync, existsSync } from 'fs'
import { join, extname } from 'path'
import db from './db'

export interface OrphanEntry {
  id: number
  type: 'episode' | 'movie'
  title: string
  path: string
  missingCount: number
  showId?: number
  showTitle?: string
  season?: number
  episodeNumber?: number | null
}


const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.m4v'])

function cleanTitle(raw: string): string {
  return raw
    .replace(/\.(mp4|mkv|avi|mov|wmv|m4v)$/i, '')
    .replace(/[._]/g, ' ')
    .replace(
      /\b(1080p|720p|480p|2160p|4k|bluray|blu-ray|webrip|web-dl|hdtv|x264|x265|hevc|aac|ac3|dts|h264|h265|xvid|divx)\b/gi,
      ''
    )
    .replace(/\(\d{4}\)/g, '')
    .replace(/\[\d{4}\]/g, '')
    .replace(/\[.*?\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function isVideo(name: string): boolean {
  return VIDEO_EXTS.has(extname(name).toLowerCase())
}

function safeReadDir(p: string): string[] {
  try {
    return readdirSync(p)
  } catch (err) {
    console.warn('[scanner] Cannot read directory:', p, String(err))
    return []
  }
}

function safeStat(p: string) {
  try {
    return statSync(p)
  } catch {
    return null
  }
}

function getOrCreateShow(title: string, showPath: string, now: string): number {
  const existing = db
    .prepare<[string], { id: number }>('SELECT id FROM media_items WHERE path=?')
    .get(showPath)
  if (existing) return existing.id

  const result = db
    .prepare(
      `INSERT OR IGNORE INTO media_items (type,title,path,scanned_at) VALUES ('show',?,?,?)`
    )
    .run(title, showPath, now)

  if (result.changes > 0) return Number(result.lastInsertRowid)

  return db
    .prepare<[string], { id: number }>('SELECT id FROM media_items WHERE path=?')
    .get(showPath)!.id
}

// Upserts reset missing_count to 0 — if the scanner finds the file, it's no longer missing
const upsertEp = db.prepare(`
  INSERT INTO episodes (show_id,season,episode_number,title,path,scanned_at,missing_count)
  VALUES (?,?,?,?,?,?,0)
  ON CONFLICT(path) DO UPDATE SET
    show_id=excluded.show_id,
    season=excluded.season,
    episode_number=excluded.episode_number,
    title=excluded.title,
    scanned_at=excluded.scanned_at,
    missing_count=0
`)

const upsertMovie = db.prepare(`
  INSERT INTO media_items (type,title,path,scanned_at,missing_count)
  VALUES ('movie',?,?,?,0)
  ON CONFLICT(path) DO UPDATE SET title=excluded.title, scanned_at=excluded.scanned_at, missing_count=0
`)

const upsertLoose = db.prepare(`
  INSERT INTO media_items (type,title,path,scanned_at,missing_count,is_loose)
  VALUES ('movie',?,?,?,0,1)
  ON CONFLICT(path) DO UPDATE SET title=excluded.title, scanned_at=excluded.scanned_at, missing_count=0
`)

function parseSeasonNum(name: string): number | null {
  // "Season 1", "Part 2", "Arc 3", "Vol 1", "Saga 2", "Cour 1", "Series 1"
  let m = name.match(/(?:season|part|vol(?:ume)?|arc|saga|cour|series)\s*(\d+)/i)
  if (m) return parseInt(m[1], 10)
  // "S01", "S1" at the very start
  m = name.match(/^[sS](\d+)(?!\d)/)
  if (m) return parseInt(m[1], 10)
  // Bare number as the entire folder name: "1", "01"
  m = name.match(/^(\d+)$/)
  if (m) return parseInt(m[1], 10)
  return null
}

function parseEpInfo(filename: string): { season: number; ep: number | null } {
  const sxe = filename.match(/[sS](\d+)[eE](\d+)/)
  if (sxe) return { season: parseInt(sxe[1], 10), ep: parseInt(sxe[2], 10) }
  const nxn = filename.match(/(\d+)[xX](\d+)/)
  if (nxn) return { season: parseInt(nxn[1], 10), ep: parseInt(nxn[2], 10) }
  const ep = filename.match(/[eE]p?(\d+)/i)
  if (ep) return { season: 1, ep: parseInt(ep[1], 10) }
  return { season: 1, ep: null }
}

function scanShows(rootPaths: string[], now: string): void {
  for (const root of rootPaths) {
    if (!existsSync(root)) {
      console.warn('[scanner] Show root path not found:', root)
      continue
    }
    for (const showName of safeReadDir(root)) {
      const showPath = join(root, showName)
      const stat = safeStat(showPath)
      if (!stat?.isDirectory()) continue

      const title = cleanTitle(showName)
      let showId: number | null = null

      const ensureShow = () => {
        if (showId === null) showId = getOrCreateShow(title, showPath, now)
        return showId
      }

      // ── Season directories: two-pass so every subdir gets a unique season number ──
      const dirEntries = safeReadDir(showPath)
        .map((name) => ({ name, path: join(showPath, name) }))
        .filter(({ path }) => safeStat(path)?.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))

      // First pass: lock in recognised numbers
      const seasonMap = new Map<string, number>() // path → season
      const usedNums = new Set<number>()
      for (const { name, path } of dirEntries) {
        const n = parseSeasonNum(name)
        if (n !== null && !usedNums.has(n)) {
          seasonMap.set(path, n)
          usedNums.add(n)
        }
      }
      // Second pass: assign sequential numbers to unrecognised or duplicate dirs
      let seq = usedNums.size > 0 ? Math.max(...usedNums) + 1 : 1
      for (const { path } of dirEntries) {
        if (!seasonMap.has(path)) {
          seasonMap.set(path, seq++)
        }
      }
      // Scan episodes in each season dir
      for (const { path: subPath } of dirEntries) {
        const season = seasonMap.get(subPath)!
        for (const epFile of safeReadDir(subPath)) {
          if (!isVideo(epFile)) continue
          const { ep } = parseEpInfo(epFile)
          upsertEp.run(ensureShow(), season, ep, cleanTitle(epFile), join(subPath, epFile), now)
        }
      }

      // ── Files directly in the show folder (season/episode parsed from filename) ──
      for (const name of safeReadDir(showPath)) {
        const p = join(showPath, name)
        if (safeStat(p)?.isFile() && isVideo(name)) {
          const { season, ep } = parseEpInfo(name)
          upsertEp.run(ensureShow(), season, ep, cleanTitle(name), p, now)
        }
      }
    }

    // ── Loose video files directly in the show root (not inside a show folder) ──
    for (const name of safeReadDir(root)) {
      const p = join(root, name)
      if (safeStat(p)?.isFile() && isVideo(name)) {
        upsertLoose.run(cleanTitle(name), p, now)
      }
    }
  }
}

function scanMovies(rootPaths: string[], now: string): void {
  for (const root of rootPaths) {
    if (!existsSync(root)) {
      console.warn('[scanner] Movie root path not found:', root)
      continue
    }
    for (const entry of safeReadDir(root)) {
      const fullPath = join(root, entry)
      const stat = safeStat(fullPath)
      if (!stat) continue

      if (stat.isFile() && isVideo(entry)) {
        upsertMovie.run(cleanTitle(entry), fullPath, now)
      } else if (stat.isDirectory()) {
        for (const sub of safeReadDir(fullPath)) {
          if (isVideo(sub)) {
            upsertMovie.run(cleanTitle(entry), join(fullPath, sub), now)
            break
          }
        }
      }
    }
  }
}

export function underRoot(filePath: string, roots: string[]): boolean {
  return roots.some((r) => {
    const root = (r.endsWith('/') || r.endsWith('\\')) ? r : r + '/'
    return filePath.startsWith(root)
  })
}

// Sets missing_count=1 for any file that can't be found (drive offline or file deleted),
// missing_count=0 for files that exist. The scan upsert already resets to 0 for found files,
// so reconnecting the drive and scanning will clear the badge automatically.
function checkOrphans(showRoots: string[], movieRoots: string[]): void {

  type EpRow = { id: number; path: string; missing_count: number }
  const allEps = db.prepare<[], EpRow>('SELECT id, path, missing_count FROM episodes').all()
  const epUpdates: Array<{ id: number; flag: number }> = []
  for (const ep of allEps) {
    if (!underRoot(ep.path, showRoots)) continue
    const flag = existsSync(ep.path) ? 0 : 1
    if (flag !== ep.missing_count) epUpdates.push({ id: ep.id, flag })
  }
  if (epUpdates.length) {
    const updateEp = db.prepare('UPDATE episodes SET missing_count=? WHERE id=?')
    db.transaction(() => { for (const u of epUpdates) updateEp.run(u.flag, u.id) })()
  }

  type MovieRow = { id: number; path: string; missing_count: number; is_loose: number }
  const allMovies = db.prepare(`SELECT id, path, missing_count, is_loose FROM media_items WHERE type='movie'`).all() as MovieRow[]
  const movieUpdates: Array<{ id: number; flag: number }> = []
  for (const m of allMovies) {
    const roots = m.is_loose ? showRoots : movieRoots
    if (!underRoot(m.path, roots)) continue
    const flag = existsSync(m.path) ? 0 : 1
    if (flag !== m.missing_count) movieUpdates.push({ id: m.id, flag })
  }
  if (movieUpdates.length) {
    const updateMovie = db.prepare('UPDATE media_items SET missing_count=? WHERE id=?')
    db.transaction(() => { for (const u of movieUpdates) updateMovie.run(u.flag, u.id) })()
  }
}

// A root that doesn't exist or is empty is treated as an unmounted drive, not as deleted files
export function onlineRoots(roots: string[]): string[] {
  return roots.filter((r) => safeReadDir(r).length > 0)
}

// Removes the entries plus their bookmarks. Watch history lives on the rows themselves
// (episodes.watched, media_items.last_watched_at), so it goes with them.
export function cleanOrphans(episodeIds: number[], movieIds: number[]): void {
  const delBookmarks = (table: string, ids: number[]): void => {
    const del = db.prepare(`DELETE FROM bookmarks WHERE media_path=(SELECT path FROM ${table} WHERE id=?)`)
    db.transaction(() => { for (const id of ids) del.run(id) })()
  }
  delBookmarks('episodes', episodeIds)
  delBookmarks('media_items', movieIds)
  if (episodeIds.length) {
    const del = db.prepare('DELETE FROM episodes WHERE id=?')
    db.transaction(() => { for (const id of episodeIds) del.run(id) })()
    db.prepare(`DELETE FROM media_items WHERE type='show' AND id NOT IN (SELECT DISTINCT show_id FROM episodes)`).run()
  }
  if (movieIds.length) {
    const del = db.prepare('DELETE FROM media_items WHERE id=?')
    db.transaction(() => { for (const id of movieIds) del.run(id) })()
  }
}

function removeUnconfiguredEntries(showRoots: string[], movieRoots: string[]): void {
  type Row = { id: number; path: string }

  const staleEpIds = (db.prepare('SELECT id, path FROM episodes').all() as Row[])
    .filter((ep) => !underRoot(ep.path, showRoots))
    .map((ep) => ep.id)

  if (staleEpIds.length) {
    const del = db.prepare('DELETE FROM episodes WHERE id=?')
    db.transaction(() => { for (const id of staleEpIds) del.run(id) })()
    db.prepare(`DELETE FROM media_items WHERE type='show' AND id NOT IN (SELECT DISTINCT show_id FROM episodes)`).run()
  }

  type MovieRow2 = { id: number; path: string; is_loose: number }
  const staleMovieIds = (db.prepare(`SELECT id, path, is_loose FROM media_items WHERE type='movie'`).all() as MovieRow2[])
    .filter((m) => {
      const roots = m.is_loose ? showRoots : movieRoots
      return !underRoot(m.path, roots)
    })
    .map((m) => m.id)

  if (staleMovieIds.length) {
    const del = db.prepare('DELETE FROM media_items WHERE id=?')
    db.transaction(() => { for (const id of staleMovieIds) del.run(id) })()
  }
}

export function scanMedia(): { shows: number; movies: number; newEntries: number } {
  const getSetting = db.prepare<[string], { value: string }>('SELECT value FROM settings WHERE key=?')
  const showPaths: string[] = JSON.parse(getSetting.get('show_paths')?.value ?? '[]')
  const moviePaths: string[] = JSON.parse(getSetting.get('movie_paths')?.value ?? '[]')

  const countRows = (): number =>
    (db.prepare('SELECT COUNT(*) as n FROM media_items').get() as { n: number }).n +
    (db.prepare('SELECT COUNT(*) as n FROM episodes').get() as { n: number }).n

  const before = countRows()
  const now = new Date().toISOString()
  db.transaction(() => {
    scanShows(showPaths, now)
    scanMovies(moviePaths, now)
    checkOrphans(showPaths, moviePaths)
    removeUnconfiguredEntries(showPaths, moviePaths)
  })()
  const newEntries = Math.max(0, countRows() - before)

  const shows = (db.prepare("SELECT COUNT(*) as n FROM media_items WHERE type='show'").get() as { n: number }).n
  const movies = (db.prepare("SELECT COUNT(*) as n FROM media_items WHERE type='movie'").get() as { n: number }).n
  return { shows, movies, newEntries }
}
