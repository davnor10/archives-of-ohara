import { execFile, spawn } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { setPriority } from 'os'
import { app } from 'electron'

function getFfmpegPath(): string {
  // Production: binary copied into app resources
  if (app.isPackaged) {
    const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const bundled = join(process.resourcesPath, exe)
    if (existsSync(bundled)) return bundled
    console.error('[ffmpeg] Bundled binary not found at:', bundled)
  }
  // Dev: use ffmpeg-static from node_modules
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const p = require('ffmpeg-static') as string
    if (p && existsSync(p)) return p
  } catch { /* not installed */ }
  // Last resort: system ffmpeg
  return 'ffmpeg'
}

export interface MediaStream {
  index: number        // stream index within the file (e.g. 0, 1, 2)
  codecType: 'video' | 'audio' | 'subtitle'
  codecName: string
  lang?: string
  tenBit?: boolean
}

function parseStreams(stderr: string): MediaStream[] {
  const streams: MediaStream[] = []
  // Match lines like: Stream #0:0(eng): Video: hevc (Main), ...
  //                   Stream #0:1(jpn): Audio: dts (DTS), ...
  //                   Stream #0:2: Subtitle: subrip, ...
  const re = /Stream #\d+:(\d+)(?:\(([^)]+)\))?\s*(?:\[.*?\])?\s*:\s*(Video|Audio|Subtitle):\s*(\w+)(.*)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(stderr)) !== null) {
    streams.push({
      index: parseInt(m[1]),
      codecType: m[3].toLowerCase() as MediaStream['codecType'],
      codecName: m[4].toLowerCase(),
      lang: m[2],
      tenBit: /p1[02]/.test(m[5]) // e.g. yuv420p10le
    })
  }
  return streams
}

// Probe result cache so we only run ffmpeg once per file
const _probeCache = new Map<string, MediaStream[]>()
const _durationCache = new Map<string, number>()

function parseDuration(stderr: string): number {
  const m = stderr.match(/Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (!m) return 0
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])
}

export async function getCachedStreams(filePath: string): Promise<MediaStream[]> {
  if (_probeCache.has(filePath)) return _probeCache.get(filePath)!
  const streams = await probeStreams(filePath)
  _probeCache.set(filePath, streams)
  return streams
}

export async function getCachedDuration(filePath: string): Promise<number> {
  if (_durationCache.has(filePath)) return _durationCache.get(filePath)!
  await getCachedStreams(filePath)
  return _durationCache.get(filePath) ?? 0
}

// Returns all streams in a file. Runs ffmpeg -i which exits with error (but outputs info to stderr).
export function probeStreams(filePath: string): Promise<MediaStream[]> {
  return new Promise((resolve) => {
    execFile(getFfmpegPath(), ['-hide_banner', '-i', filePath], (_err, _stdout, stderr) => {
      // ffmpeg always exits non-zero when no output is specified; stderr has the info
      if (stderr.includes('No such file or directory')) {
        console.warn('[ffmpeg] File not found during probe:', filePath)
      }
      const dur = parseDuration(stderr)
      if (dur > 0) _durationCache.set(filePath, dur)
      resolve(parseStreams(stderr))
    })
  })
}

// Chromium can't decode 10-bit H.264 (Hi10P) — it renders garbage or errors out
const isHi10p = (s: MediaStream): boolean => s.codecName === 'h264' && !!s.tenBit

const NATIVE_VIDEO = new Set(['h264', 'avc', 'vp8', 'vp9', 'theora', 'av1'])
const NATIVE_AUDIO = new Set(['aac', 'mp3', 'flac', 'vorbis', 'opus', 'pcm_s16le', 'pcm_u8', 'mp2'])

export function needsTranscode(streams: MediaStream[], audioIdx = 0): boolean {
  const video = streams.find((s) => s.codecType === 'video')
  const audioStreams = streams.filter((s) => s.codecType === 'audio')
  const audio = audioStreams[audioIdx] ?? audioStreams[0]

  // If ffmpeg ran but found nothing, the codec is unknown — transcode rather than risk SRC_NOT_SUPPORTED
  if (!video && audioStreams.length === 0) return true

  const badVideo = video ? !NATIVE_VIDEO.has(video.codecName) || isHi10p(video) : false
  const badAudio = audio ? !NATIVE_AUDIO.has(audio.codecName) : false
  const trackSwitch = audioIdx > 0

  return !!(badVideo || badAudio || trackSwitch)
}

export interface TranscodeOpts {
  audioIdx?: number    // 0-based index among audio streams
  startSec?: number
}

// H.264 (8-bit) and AV1 can be stream-copied into frag-MP4 cleanly. HEVC cannot — Chromium only
// decodes it in hardware, and VAAPI is unavailable on many setups (e.g. hybrid NVIDIA laptops).
// Re-encode everything else to H.264.
const COPY_VIDEO = new Set(['h264', 'avc', 'av1'])

// Spawns ffmpeg transcoding to fragmented MP4 piped to stdout.
export function spawnTranscode(filePath: string, opts: TranscodeOpts = {}, streams?: MediaStream[]) {
  const { audioIdx = 0, startSec } = opts
  // No thread cap: decoding 4K 10-bit HEVC is the bottleneck and a 4-thread cap made it
  // ~1.3x realtime (stalls). The process runs at lower OS priority instead, so the UI stays smooth.
  const args: string[] = ['-hide_banner', '-loglevel', 'error']

  const video = streams?.find((s) => s.codecType === 'video')
  const willCopy = !!video && COPY_VIDEO.has(video.codecName) && !isHi10p(video)

  if (startSec && startSec > 0) args.push('-ss', String(startSec))
  args.push('-i', filePath)
  args.push('-map', '0:v:0')
  args.push('-map', `0:a:${audioIdx}?`) // ? = skip silently if audio track is absent

  if (willCopy) {
    args.push('-c:v', 'copy')
  } else {
    // Downscale anything above 1080p: a 4K re-encode barely kept up in real time, and Chromium
    // then had to software-decode 4K H.264 on top of it. 1080p is ~4x cheaper on both ends.
    // superfast (not ultrafast): ultrafast disables x264's deblocking filter and scene-cut
    // detection, which shows up as blocky smears after cuts and in dark scenes.
    // -g 48: keyframe every 48 frames (~2 s at 24 fps) so frag_keyframe creates small fragments
    // without this libx264 defaults to keyint=250 (~10 s) which causes visible 10-second jumps
    args.push('-vf', "scale=-2:'min(1080,ih)'",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '21', '-preset', 'superfast',
      '-g', '48', '-keyint_min', '24')
  }

  args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2')
  // frag_keyframe: one MP4 fragment per keyframe — required for streaming to <video>
  // default_base_moof: correct base-data-offset in each fragment for seeks
  // empty_moov: writes moov (with valid avcC) at encoder init — before the first
  //   frame is decoded. Without this, Chromium receives only the 24-byte ftyp box
  //   and stalls while waiting for moov, which doesn't arrive until the first
  //   HEVC frame is decoded and encoded (~2–5 s on software decode).
  args.push('-movflags', 'frag_keyframe+default_base_moof+empty_moov')
  args.push('-f', 'mp4', 'pipe:1')

  const proc = spawn(getFfmpegPath(), args, { stdio: ['ignore', 'pipe', 'pipe'] })
  try { if (proc.pid) setPriority(proc.pid, 10) } catch { /* not permitted — run at normal priority */ }
  // Caller is responsible for draining proc.stderr to prevent pipe stalls
  return proc
}

// Extracts subtitle stream by its stream index, returns WebVTT string
export function extractSubtitle(filePath: string, streamIndex: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const proc = spawn(
      getFfmpegPath(),
      [
        '-hide_banner', '-loglevel', 'error',
        '-i', filePath,
        '-map', `0:${streamIndex}`,
        '-c:s', 'webvtt',
        '-f', 'webvtt',
        'pipe:1'
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
    proc.stdout.on('data', (c: Buffer) => chunks.push(c))
    proc.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf-8')
      resolve(text.trim() ? text : null)
    })
    proc.on('error', (err) => {
      console.error('[ffmpeg] extractSubtitle spawn error:', err)
      resolve(null)
    })
  })
}
