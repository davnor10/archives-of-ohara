import { useState } from 'react'
import type { OrphanEntry } from '../../../preload/index.d'
import { useStore } from '../store'

interface Props {
  orphans: OrphanEntry[]
  onClose: () => void
}

type Step = 'prompt' | 'select' | 'confirm'

const keyOf = (o: OrphanEntry): string => `${o.type}:${o.id}`
const pad = (n: number): string => String(n).padStart(2, '0')
const episodeLabel = (o: OrphanEntry): string =>
  o.episodeNumber != null ? `S${pad(o.season ?? 1)}E${pad(o.episodeNumber)} · ${o.title}` : o.title

const sectionLabel: React.CSSProperties = { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--text-dim)', margin: '4px 0 6px' }
const row: React.CSSProperties = { padding: '5px 0', borderBottom: '1px solid rgba(255,255,255,0.05)', fontSize: 13, color: 'var(--parchment)', gap: 8 }
const ellipsis: React.CSSProperties = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }

export default function OrphanModal({ orphans, onClose }: Props): React.JSX.Element {
  const cleanOrphans = useStore((s) => s.cleanOrphans)
  const [step, setStep] = useState<Step>('prompt')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)

  const movies = orphans.filter((o) => o.type === 'movie')
  const series = new Map<number, { title: string; episodes: OrphanEntry[] }>()
  for (const o of orphans) {
    if (o.type !== 'episode') continue
    const id = o.showId ?? -1
    if (!series.has(id)) series.set(id, { title: o.showTitle ?? 'Unknown series', episodes: [] })
    series.get(id)!.episodes.push(o)
  }

  const allSelected = selected.size === orphans.length
  const setMany = (items: OrphanEntry[], on: boolean): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      for (const o of items) on ? next.add(keyOf(o)) : next.delete(keyOf(o))
      return next
    })
  const toggleExpanded = (id: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })

  const chosen = orphans.filter((o) => selected.has(keyOf(o)))
  const chosenMovies = chosen.filter((o) => o.type === 'movie')
  const chosenSeries = [...series.entries()]
    .map(([id, s]) => ({ id, title: s.title, episodes: s.episodes.filter((e) => selected.has(keyOf(e))) }))
    .filter((s) => s.episodes.length > 0)

  const handleClean = async (): Promise<void> => {
    setBusy(true)
    try {
      await cleanOrphans(
        chosen.filter((o) => o.type === 'episode').map((o) => o.id),
        chosenMovies.map((o) => o.id)
      )
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const plural = (n: number, word: string): string => `${n} ${word}${n !== 1 ? 's' : ''}`

  return (
    <div className="modal-overlay" style={{ zIndex: 2000 }}>
      <div className="sail-modal" style={{ width: 560, textAlign: 'left', maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>

          {step === 'prompt' && (
            <>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--parchment)', marginBottom: 6 }}>Missing Files</div>
              <div style={{ color: 'var(--text-dim)', fontSize: 13, marginBottom: 20, lineHeight: 1.6 }}>
                {plural(orphans.length, 'item')} in your library could not be found on disk. Do you want to clean these items?
                <br /><br />
                Files are sometimes missing only because an external drive is disconnected or still mounting.
                If that might be the case, dismiss this and scan again once the drive is back.
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="btn btn-primary" onClick={() => setStep('select')}>Clean…</button>
                <button className="btn btn-ghost" onClick={onClose}>Dismiss</button>
              </div>
            </>
          )}

          {step === 'select' && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--parchment)', flex: 1 }}>Choose items to clean</div>
                <button className="btn btn-ghost" style={{ padding: '4px 12px', fontSize: 12 }} onClick={() => setMany(orphans, !allSelected)}>
                  {allSelected ? 'Deselect all' : 'Select all'}
                </button>
              </div>
              <div style={{ color: 'var(--text-dim)', fontSize: 13, marginBottom: 12 }}>
                {selected.size} of {orphans.length} selected
              </div>

              <div style={{ overflowY: 'auto', flex: 1, marginBottom: 20 }}>
                {series.size > 0 && <div style={sectionLabel}>Series</div>}
                {[...series.entries()].map(([id, s]) => {
                  const count = s.episodes.filter((e) => selected.has(keyOf(e))).length
                  const open = expanded.has(id)
                  return (
                    <div key={id}>
                      <div className="settings-checkbox-row" style={row}>
                        <input
                          type="checkbox"
                          checked={count === s.episodes.length}
                          ref={(el) => { if (el) el.indeterminate = count > 0 && count < s.episodes.length }}
                          onChange={(e) => setMany(s.episodes, e.target.checked)}
                          aria-label={`Select all missing episodes of ${s.title}`}
                        />
                        <button
                          onClick={() => toggleExpanded(id)}
                          aria-expanded={open}
                          style={{ all: 'unset', cursor: 'pointer', flex: 1, display: 'flex', gap: 8, ...ellipsis }}
                        >
                          <span style={{ color: 'var(--text-dim)', width: 10 }}>{open ? '▾' : '▸'}</span>
                          <span style={ellipsis}>{s.title}</span>
                          <span style={{ color: 'var(--text-dim)', marginLeft: 'auto', flexShrink: 0 }}>
                            {plural(s.episodes.length, 'episode')}
                          </span>
                        </button>
                      </div>
                      {open && s.episodes.map((ep) => (
                        <label key={ep.id} className="settings-checkbox-row" style={{ ...row, paddingLeft: 28 }}>
                          <input
                            type="checkbox"
                            checked={selected.has(keyOf(ep))}
                            onChange={(e) => setMany([ep], e.target.checked)}
                          />
                          <span style={ellipsis} title={ep.path}>{episodeLabel(ep)}</span>
                        </label>
                      ))}
                    </div>
                  )
                })}

                {movies.length > 0 && <div style={{ ...sectionLabel, marginTop: series.size > 0 ? 14 : 4 }}>Movies</div>}
                {movies.map((m) => (
                  <label key={m.id} className="settings-checkbox-row" style={row}>
                    <input
                      type="checkbox"
                      checked={selected.has(keyOf(m))}
                      onChange={(e) => setMany([m], e.target.checked)}
                    />
                    <span style={ellipsis} title={m.path}>{m.title}</span>
                  </label>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <button className="btn btn-primary" onClick={() => setStep('confirm')} disabled={selected.size === 0}>
                  Clean {selected.size > 0 ? plural(selected.size, 'item') : ''}
                </button>
                <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
              </div>
            </>
          )}

          {step === 'confirm' && (
            <>
              <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--parchment)', marginBottom: 6 }}>Confirm removal</div>
              <div style={{ color: 'var(--text-dim)', fontSize: 13, marginBottom: 12, lineHeight: 1.6 }}>
                The following {plural(chosen.length, 'item')} will be removed from your library.{' '}
                <strong style={{ color: 'var(--parchment)' }}>Their watch history and bookmarks will also be deleted.</strong>{' '}
                Your video files are not touched. If they come back later, a scan will re-add them as unwatched.
              </div>

              <div style={{ overflowY: 'auto', flex: 1, marginBottom: 20 }}>
                {chosenSeries.map((s) => (
                  <div key={s.id} style={{ marginBottom: 8 }}>
                    <div style={{ ...row, fontWeight: 600 }}>{s.title} <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>({plural(s.episodes.length, 'episode')})</span></div>
                    {s.episodes.map((ep) => (
                      <div key={ep.id} style={{ ...row, ...ellipsis, paddingLeft: 16, color: 'var(--text-dim)' }}>{episodeLabel(ep)}</div>
                    ))}
                  </div>
                ))}
                {chosenMovies.length > 0 && <div style={sectionLabel}>Movies</div>}
                {chosenMovies.map((m) => (
                  <div key={m.id} style={{ ...row, ...ellipsis }}>{m.title}</div>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <button className="btn btn-primary" onClick={handleClean} disabled={busy}>
                  {busy ? 'Removing…' : `Remove ${plural(chosen.length, 'item')}`}
                </button>
                <button className="btn btn-ghost" onClick={() => setStep('select')} disabled={busy}>Back</button>
              </div>
            </>
          )}

        </div>
      </div>
    </div>
  )
}
