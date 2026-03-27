#!/usr/bin/env node
/**
 * Replay a LED capture JSON through the current TimbreEffect algorithm.
 * Usage: node dev/replay.mjs <capture.json>
 *
 * Outputs per-LED decay analysis: saturation ratio, brightness, and
 * whether the gray phase is visible before black.
 */

import { readFileSync } from 'fs'
import { TimbreEffect } from '../led-strip.js'

const file = process.argv[2]
if (!file) { console.error('Usage: node dev/replay.mjs <capture.json>'); process.exit(1) }

const capture = JSON.parse(readFileSync(file, 'utf-8'))
const { frames, numLeds, sampleRate, fftSize, themeColor, themeHex } = capture

// Convert RGB array to hex for old captures without themeHex
const hex = themeHex || '#' + themeColor.map(v => v.toString(16).padStart(2, '0')).join('')

console.log(`Replaying ${frames.length} frames, ${capture.durationSecs}s, ${numLeds} LEDs`)
console.log(`Theme: ${hex} [${themeColor}], SR: ${sampleRate}, FFT: ${fftSize}`)
console.log()

// Instantiate effect with capture params
const freqBins = fftSize / 2
const effect = new TimbreEffect(numLeds, freqBins, sampleRate)
// Apply palette from capture's theme color
const tc = themeColor || [128, 128, 128]
effect.updateColor(tc[0], tc[1], tc[2])

// Replay each frame
const results = []
for (const frame of frames) {
  const freqData = new Float32Array(frame.freq)  // int dB → float
  // Synthesize timeData that produces the captured RMS
  // RMS = sqrt(mean(samples^2)), so for N samples all equal to rms: works
  const timeLen = fftSize
  const timeData = new Float32Array(timeLen)
  const sample = frame.rms || 0
  for (let i = 0; i < timeLen; i++) timeData[i] = sample

  const colors = effect.render(freqData, timeData, frame.dt)
  results.push({ t: frame.t, dt: frame.dt, colors: colors.map(c => [...c]) })
}

// ── Decay analysis ──
console.log('=== DECAY ANALYSIS ===\n')

function satRatio(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
  return mx > 0 ? (mx - mn) / mx : 0
}

// Find decay events: LED peaks then decays for at least 15 frames
const events = []
for (let led = 0; led < numLeds; led += 5) {  // sample every 5th LED
  for (let f = 5; f < results.length - 30; f++) {
    const [r, g, b] = results[f].colors[led]
    const bright = r + g + b
    if (bright < 150) continue

    // Check it's a local peak
    const prevBright = results[f - 1].colors[led].reduce((a, b) => a + b, 0)
    const nextBright = results[f + 1].colors[led].reduce((a, b) => a + b, 0)
    if (bright < prevBright || bright < nextBright) continue

    // Track the decay
    const decay = []
    let tAccum = 0
    for (let j = 0; j < 60 && f + j < results.length; j++) {
      const [cr, cg, cb] = results[f + j].colors[led]
      if (j > 0) tAccum += results[f + j].dt * 1000
      decay.push({
        ms: Math.round(tAccum),
        r: cr, g: cg, b: cb,
        bright: cr + cg + cb,
        sat: satRatio(cr, cg, cb),
      })
    }
    events.push({ led, startFrame: f, decay })
    f += 40  // skip ahead
  }
}

console.log(`Found ${events.length} decay events\n`)

// Print detailed trajectories for first 8 events
const show = events.slice(0, 8)
for (const ev of show) {
  console.log(`LED ${ev.led}, frame ${ev.startFrame}:`)
  console.log('  ms   R   G   B  bright  satR')
  for (const d of ev.decay.filter((_, i) => i % 2 === 0 || i < 6)) {
    const flag = d.bright > 80 && d.sat < 0.2 ? ' ← GRAY+VISIBLE' : ''
    console.log(`  ${String(d.ms).padStart(4)}  ${String(d.r).padStart(3)} ${String(d.g).padStart(3)} ${String(d.b).padStart(3)}  ${String(d.bright).padStart(5)}  ${d.sat.toFixed(3)}${flag}`)
  }
  console.log()
}

// Aggregate: at each brightness level, what's the saturation?
console.log('=== BRIGHTNESS vs SATURATION (all frames, all LEDs) ===\n')
const buckets = {}
for (const frame of results) {
  for (let i = 0; i < numLeds; i++) {
    const [r, g, b] = frame.colors[i]
    const bright = r + g + b
    const sat = satRatio(r, g, b)
    const bucket = bright < 30 ? '  0-30' : bright < 60 ? ' 30-60' : bright < 100 ? ' 60-100' : bright < 150 ? '100-150' : bright < 250 ? '150-250' : '250+'
    if (!buckets[bucket]) buckets[bucket] = { sats: [], count: 0, grayVisible: 0 }
    buckets[bucket].sats.push(sat)
    buckets[bucket].count++
    if (sat < 0.2 && bright > 80) buckets[bucket].grayVisible++
  }
}

console.log('Bucket     Count   AvgSat  MinSat  Gray+Visible')
for (const b of ['250+', '150-250', '100-150', ' 60-100', ' 30-60', '  0-30']) {
  const d = buckets[b]
  if (!d) continue
  const avg = (d.sats.reduce((a, b) => a + b, 0) / d.sats.length).toFixed(3)
  const min = Math.min(...d.sats).toFixed(3)
  console.log(`${b}  ${String(d.count).padStart(6)}   ${avg}   ${min}   ${d.grayVisible}`)
}

// Key metric: does gray happen while visible?
let grayWhileVisible = 0, totalVisible = 0
for (const frame of results) {
  for (let i = 0; i < numLeds; i++) {
    const [r, g, b] = frame.colors[i]
    const bright = r + g + b
    if (bright > 80) {
      totalVisible++
      if (satRatio(r, g, b) < 0.2) grayWhileVisible++
    }
  }
}
console.log(`\nGray while visible: ${grayWhileVisible} / ${totalVisible} (${(grayWhileVisible / totalVisible * 100).toFixed(1)}%)`)
