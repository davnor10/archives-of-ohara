// Checks the audio offset filters against the real ffmpeg: a click at a known time must come out
// later for a positive offset and earlier for a negative one, with the video timing untouched.
// The filter strings are read out of src/main/ffmpeg.ts, so editing them there is what gets tested.
// Run: node scripts/check-audio-offset.mjs
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const ffmpeg = createRequire(import.meta.url)('ffmpeg-static')
const src = readFileSync(new URL('../src/main/ffmpeg.ts', import.meta.url), 'utf-8')

const delay = src.match(/`(adelay=[^`]+)`/)?.[1]
const trim = src.match(/`(atrim=[^`]+)`/)?.[1]
assert.ok(delay && trim, 'could not find the audio offset filters in src/main/ffmpeg.ts')

function filterFor(sec) {
  const ms = Math.round(Math.abs(sec) * 1000)
  const tpl = sec > 0 ? delay : trim
  return tpl.replaceAll('${ms}', ms).replaceAll('${ms / 1000}', ms / 1000)
}

// Silence with a tone from 3s to 4s. Returns when the tone starts after the given filter.
function toneStart(filter) {
  const args = ['-hide_banner', '-f', 'lavfi', '-i', "sine=f=440:d=8,volume='between(t,3,4)':eval=frame"]
  const chain = [filter, 'silencedetect=n=-40dB:d=0.3'].filter(Boolean).join(',')
  const { stderr } = spawnSync(ffmpeg, [...args, '-af', chain, '-f', 'null', '-'], { encoding: 'utf-8' })
  const m = stderr.match(/silence_end: ([\d.]+)/)
  assert.ok(m, `no tone found for filter "${filter}":\n${stderr}`)
  return parseFloat(m[1])
}

const base = toneStart(null)
let failed = 0
for (const sec of [0.25, 1.5, -0.25, -1.5]) {
  const shift = toneStart(filterFor(sec)) - base
  const ok = Math.abs(shift - sec) < 0.05
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${filterFor(sec)} -> tone moved ${shift.toFixed(3)}s (want ${sec}s)`)
  if (!ok) failed++
}
process.exit(failed ? 1 : 0)
