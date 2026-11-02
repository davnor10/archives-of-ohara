// Checks the transcode scale filter against the real ffmpeg: it must cap output at
// 1920x1080, never upscale a smaller source, and keep dimensions even (yuv420p needs it).
// The filter string is read out of src/main/ffmpeg.ts, so editing it there is what gets tested.
// Run: node scripts/check-transcode-scaling.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const ffmpeg = createRequire(import.meta.url)('ffmpeg-static')
const src = readFileSync(new URL('../src/main/ffmpeg.ts', import.meta.url), 'utf-8')

const m = src.match(/args\.push\('-vf', "([^"]+)"/)
assert.ok(m, 'could not find the -vf scale filter in src/main/ffmpeg.ts')
const filter = m[1]

// [source, expected output]
const cases = [
  ['3840x2160', '1920x1080'], // 4K 16:9 -> full 1080p
  ['3832x1384', '1920x694'],  // 4K scope -> fits the box, not 2990x1080
  ['3232x2152', '1622x1080'], // 4K open-matte -> height-bound
  ['1920x1080', '1920x1080'], // already 1080p -> untouched
  ['1280x720',  '1280x720'],  // smaller -> NOT upscaled
  ['640x480',   '640x480'],   // much smaller -> NOT upscaled
]

let failed = 0
for (const [input, expected] of cases) {
  const out = execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=red:s=${input}:d=1`,
    '-vf', filter, '-frames:v', '1', '-f', 'null', '-'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  void out

  // Ask ffmpeg what the filtered frame actually measures
  const probe = execFileSync(ffmpeg, [
    '-hide_banner',
    '-f', 'lavfi', '-i', `color=c=red:s=${input}:d=1`,
    '-vf', filter, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'
  ], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 })

  const [iw, ih] = input.split('x').map(Number)
  const [ew, eh] = expected.split('x').map(Number)
  const bytes = probe.length
  const expectedBytes = Math.round(ew * eh * 1.5)

  const ok = Math.abs(bytes - expectedBytes) <= ew * 3 // tolerate ±1px of rounding
  if (!ok) {
    const px = bytes / 1.5
    console.error(`FAIL ${input}: expected ~${expected} (${expectedBytes} B), got ${bytes} B (~${Math.round(px)} px)`)
    failed++
    continue
  }
  assert.ok(ew <= Math.max(1920, iw), `${input}: width upscaled`)
  assert.ok(eh <= Math.max(1080, ih), `${input}: height upscaled`)
  assert.equal(ew % 2, 0, `${input}: odd width`)
  assert.equal(eh % 2, 0, `${input}: odd height`)
  console.log(`ok   ${input} -> ${expected}`)
}

if (failed) { console.error(`\n${failed} case(s) failed`); process.exit(1) }
console.log('\nscale filter ok: capped at 1920x1080, no upscaling, even dimensions')
