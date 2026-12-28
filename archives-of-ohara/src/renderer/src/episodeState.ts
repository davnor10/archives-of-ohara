import type { Episode, MediaItem } from '../../preload/index.d'

// Router state for opening an episode in the player. `eps` is the show's full episode list.
export function episodePlayerState(show: MediaItem, ep: Episode, eps: Episode[]) {
  const multiSeason = eps.some((e) => e.season !== eps[0].season)
  const season = ep.season > 0 && multiSeason ? `S${String(ep.season).padStart(2, '0')}` : ''
  const number = ep.episode_number != null ? `E${String(ep.episode_number).padStart(2, '0')}` : ''
  return {
    path: ep.path,
    isEpisode: true,
    watched: Boolean(ep.watched),
    durationSeconds: ep.duration_seconds,
    showId: show.id,
    seasonNumber: ep.season,
    autoSubtitleOverride: show.auto_subtitle ?? null,
    title: `${show.title_override ?? show.title} - ${season}${number} ${ep.title ?? ''}`.trim()
  }
}
