// ── LED Strip (inlined) ──
/**
 * LED Strip Visualization — Energy Waterfall & Spectro Chroma effects.
 *
 * Usage (from index.html):
 *   import { initLedStrip } from './led-strip.js'
 *   const strip = initLedStrip(THREE, colorTheme, audio)
 *   // in animate loop:  strip.update(dt, isPlaying)
 *   // in handlePlayPause:  strip.initAudio()
 */

// ── Layout constants ──
const N = 60
const LW = 5, LH = 14, GAP = 2, PAD = 8
const CW = PAD * 2 + N * (LW + GAP) - GAP
const CH = PAD * 2 + LH

// ══════════════════════════════════════
// Effects
// ══════════════════════════════════════

class WaterfallEffect {
  constructor(n, color, freqBins, sr) {
    this.n = n
    this.mid = n >> 1
    this.color = color

    // Frequency band bin ranges (freqData is in dB, freqBins bins)
    const binHz = sr / (freqBins * 2)
    this.bassLo = Math.max(0, Math.round(20 / binHz))
    this.bassHi = Math.min(freqBins, Math.round(250 / binHz))
    this.vocalLo = Math.max(0, Math.round(600 / binHz))
    this.vocalHi = Math.min(freqBins, Math.round(3000 / binHz))

    // Per-band sticky floor + peak-decay state
    const fps = 60 // browser requestAnimationFrame rate
    this.floorAlpha = 2.0 / (10.0 * fps + 1)
    this.floorUpMult = 1.0
    this.floorDownMult = 4.0
    this.dbWindow = 15.0
    this.peakDecay = 0.9995

    this.bassFloor = 1e-10
    this.bassPeak = 1e-10
    this.vocalFloor = 1e-10
    this.vocalPeak = 1e-10

    // Outer waterfall: scroll from ends toward center
    this.lBuf = new Float32Array(this.mid)
    this.rBuf = new Float32Array(n - this.mid)

    // Center source buffers: scroll from center toward dead band boundaries
    this.breatheMin = 5
    this.breatheAmp = 15
    this.ctrL = new Float32Array(this.breatheAmp)
    this.ctrR = new Float32Array(this.breatheAmp)

    // Breathing dead band: expand → hold → contract
    this.breathePeriod = 40.0
    this.breatheHold = 8.0
    this.breatheFade = 3
    this.breatheTime = 0

    this.bg = new Float32Array(n)
    this.scrollAccum = 0
    this.scrollRate = 1 / 18
    this.pendingVal = 0
  }
  _stickyFloorDb(rms, floor, peak) {
    const alpha = rms > floor
      ? this.floorAlpha * this.floorUpMult
      : this.floorAlpha * this.floorDownMult
    floor = floor + alpha * (rms - floor)
    floor = Math.max(floor, 1e-10)
    const ratio = Math.max(rms / floor, 1.0)
    const dbAbove = 20.0 * Math.log10(ratio)
    let val = Math.max(0, Math.min(dbAbove / this.dbWindow, 1.0))
    peak = Math.max(val, peak * this.peakDecay)
    if (peak > 1e-10) val = val / peak
    return [val, floor, peak]
  }
  render(freqData, timeData, dt) {
    // Extract bass band RMS from frequency data (dB → power → mean → sqrt)
    let bassSum = 0, bassCnt = 0
    for (let k = this.bassLo; k < this.bassHi; k++) {
      bassSum += Math.pow(10, freqData[k] / 10)
      bassCnt++
    }
    const bassRms = bassCnt > 0 ? Math.sqrt(bassSum / bassCnt) : 0

    // Extract vocal band RMS
    let vocalSum = 0, vocalCnt = 0
    for (let k = this.vocalLo; k < this.vocalHi; k++) {
      vocalSum += Math.pow(10, freqData[k] / 10)
      vocalCnt++
    }
    const vocalRms = vocalCnt > 0 ? Math.sqrt(vocalSum / vocalCnt) : 0

    // Sticky floor + dB normalization per band
    let bassVal, vocalVal
    ;[bassVal, this.bassFloor, this.bassPeak] = this._stickyFloorDb(bassRms, this.bassFloor, this.bassPeak)
    ;[vocalVal, this.vocalFloor, this.vocalPeak] = this._stickyFloorDb(vocalRms, this.vocalFloor, this.vocalPeak)

    const v = Math.max(bassVal, vocalVal)

    this.pendingVal = Math.max(this.pendingVal, v)

    this.scrollAccum += dt
    while (this.scrollAccum >= this.scrollRate) {
      this.scrollAccum -= this.scrollRate
      // Outer: scroll from ends toward center
      this.lBuf.copyWithin(1, 0); this.lBuf[0] = this.pendingVal
      this.rBuf.copyWithin(1, 0); this.rBuf[0] = this.pendingVal
      // Center: scroll from center toward boundaries
      this.ctrL.copyWithin(1, 0); this.ctrL[0] = this.pendingVal
      this.ctrR.copyWithin(1, 0); this.ctrR[0] = this.pendingVal
      this.pendingVal = 0
    }

    // Three-phase breathing: expand → hold → contract
    this.breatheTime += dt
    const cycleT = this.breatheTime % this.breathePeriod
    const moveTime = (this.breathePeriod - this.breatheHold) / 2.0

    let rawOffset
    if (cycleT < moveTime) {
      const t = cycleT / moveTime
      rawOffset = this.breatheAmp * 0.5 * (1 - Math.cos(Math.PI * t))
    } else if (cycleT < moveTime + this.breatheHold) {
      rawOffset = this.breatheAmp
    } else {
      const t = (cycleT - moveTime - this.breatheHold) / moveTime
      rawOffset = this.breatheAmp * 0.5 * (1 + Math.cos(Math.PI * t))
    }

    const offset = Math.max(Math.min(rawOffset | 0, this.breatheAmp), this.breatheMin)

    // Combine outer waterfall into full strip
    const n = this.n, mid = this.mid
    const out = new Float32Array(n)
    out.set(this.lBuf)
    for (let i = 0; i < this.rBuf.length; i++)
      out[mid + i] = this.rBuf[this.rBuf.length - 1 - i]

    // Replace dead band region with center source
    const deadStart = mid - offset
    const deadEnd = mid + offset
    if (offset > 0) {
      for (let i = 0; i < offset; i++) {
        out[deadStart + i] = this.ctrL[offset - 1 - i]
        if (mid + i < n) out[mid + i] = this.ctrR[i]
      }
    }

    // Background phosphor
    for (let i = 0; i < n; i++) {
      this.bg[i] = Math.min(this.bg[i] * 0.97 + out[i] * 0.02, 0.5)
    }

    // Final brightness: max of pulse and background
    const brightness = new Float32Array(n)
    for (let i = 0; i < n; i++) brightness[i] = Math.max(out[i], this.bg[i])

    // Soft fade at boundaries between outer and center sources
    if (offset > 0) {
      const fw = this.breatheFade
      for (let i = 0; i < fw; i++) {
        const alpha = (i + 1) / (fw + 1)
        let idx
        idx = deadStart - 1 - i
        if (idx >= 0) brightness[idx] *= alpha
        idx = deadStart + i
        if (idx < mid) brightness[idx] *= alpha
        idx = deadEnd - 1 - i
        if (idx >= mid) brightness[idx] *= alpha
        idx = deadEnd + i
        if (idx < n) brightness[idx] *= alpha
      }
    }

    const colors = new Array(n)
    for (let i = 0; i < n; i++) {
      const br = brightness[i] ** 0.65
      colors[i] = [this.color[0] * br | 0, this.color[1] * br | 0, this.color[2] * br | 0]
    }
    return colors
  }
}

class SpectrumEffect {
  constructor(nLeds, freqBins, sr, color) {
    this.n = nLeds
    this.color = color
    this.nMels = 64
    this.melFb = this._buildFb(sr, freqBins, this.nMels, 20, 8000)
    this.mIdx = new Int32Array(nLeds)
    this.mWt = new Float32Array(nLeds)
    for (let i = 0; i < nLeds; i++) {
      const f = i / (nLeds - 1) * (this.nMels - 1)
      this.mIdx[i] = Math.min(f | 0, this.nMels - 2)
      this.mWt[i] = f - this.mIdx[i]
    }
    this.mPeaks = new Float32Array(this.nMels).fill(1e-10)
    this.rPeak = 1e-10
    this.sChroma = new Float32Array(nLeds)
    this.sBright = 0
  }
  render(freqData, timeData, dt) {
    let sum = 0
    for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i]
    const rms = Math.sqrt(sum / timeData.length)
    this.rPeak = Math.max(rms, this.rPeak * 0.9995)
    const rN = this.rPeak > 1e-10 ? rms / this.rPeak : 0
    const emaAlpha = dt ? 1 - Math.exp(-18 * dt) : 0.3  // ~18/s rate, fallback for LEDogram

    const mel = new Float32Array(this.nMels)
    for (let m = 0; m < this.nMels; m++) {
      let s = 0
      const { w, s: start, e: end } = this.melFb[m]
      for (let k = start; k < end; k++) s += w[k] * (10 ** (freqData[k] / 10))
      mel[m] = s
    }

    let mx = -Infinity
    for (let i = 0; i < this.nMels; i++) {
      mel[i] = 10 * Math.log10(Math.max(mel[i], 1e-10))
      if (mel[i] > mx) mx = mel[i]
    }
    let mn = Infinity
    for (let i = 0; i < this.nMels; i++) {
      mel[i] = Math.max(mel[i], mx - 80)
      if (mel[i] < mn) mn = mel[i]
    }
    for (let i = 0; i < this.nMels; i++) {
      mel[i] -= mn
      this.mPeaks[i] = Math.max(mel[i], this.mPeaks[i] * 0.9995)
      mel[i] = this.mPeaks[i] > 1e-10 ? mel[i] / this.mPeaks[i] : 0
    }

    for (let i = 0; i < this.n; i++) {
      const lo = mel[this.mIdx[i]]
      const hi = mel[Math.min(this.mIdx[i] + 1, this.nMels - 1)]
      const c = lo * (1 - this.mWt[i]) + hi * this.mWt[i]
      this.sChroma[i] += emaAlpha * (c - this.sChroma[i])
    }
    this.sBright += emaAlpha * (rN - this.sBright)

    const br = Math.max(0, Math.min(this.sBright, 1))
    const colors = new Array(this.n)
    for (let i = 0; i < this.n; i++) {
      const c = Math.max(0, Math.min(this.sChroma[i], 1))
      colors[i] = [
        (90 * (1 - c) + this.color[0] * c) * br | 0,
        (90 * (1 - c) + this.color[1] * c) * br | 0,
        (90 * (1 - c) + this.color[2] * c) * br | 0
      ]
    }
    return colors
  }
  _buildFb(sr, nBins, nMels, fmin, fmax) {
    const h2m = f => 2595 * Math.log10(1 + f / 700)
    const m2h = m => 700 * (10 ** (m / 2595) - 1)
    const fftSz = nBins * 2
    const freqs = new Float32Array(nBins)
    for (let k = 0; k < nBins; k++) freqs[k] = k * sr / fftSz
    const mMin = h2m(fmin), mMax = h2m(fmax)
    const pts = new Float32Array(nMels + 2)
    for (let i = 0; i < nMels + 2; i++) pts[i] = m2h(mMin + i * (mMax - mMin) / (nMels + 1))
    const fb = []
    for (let i = 0; i < nMels; i++) {
      const lo = pts[i], ctr = pts[i + 1], hi = pts[i + 2]
      let start = nBins, end = 0
      const w = new Float32Array(nBins)
      for (let k = 0; k < nBins; k++) {
        const up = (freqs[k] - lo) / (ctr - lo + 1e-10)
        const dn = (hi - freqs[k]) / (hi - ctr + 1e-10)
        const v = Math.max(0, Math.min(up, dn))
        w[k] = v
        if (v > 0) { start = Math.min(start, k); end = k + 1 }
      }
      fb.push({ w, s: start, e: end })
    }
    return fb
  }
}

// ── Timbre gradient palettes (12-stop, always vivid) ──
// Each palette complements a dominant album art color family
const TIMBRE_PALETTES = {
  // Warm fire — complement for cool blues/cyans/teals
  ember: [
    [255,30,20],[255,70,10],[255,120,0],[255,170,10],
    [255,210,20],[240,230,50],[255,140,10],[255,80,30],
    [240,40,60],[200,20,100],[255,60,20],[255,100,10]
  ],
  // Cool ice — complement for warm reds/oranges/browns
  arctic: [
    [0,240,220],[0,210,255],[20,160,255],[60,100,255],
    [100,60,255],[160,40,240],[210,30,220],[0,230,200],
    [30,180,255],[80,130,255],[140,70,250],[180,40,230]
  ],
  // Magenta/purple/gold — complement for greens
  acid: [
    [255,20,160],[255,60,200],[240,30,255],[180,20,255],
    [130,10,255],[255,200,0],[255,160,20],[255,100,150],
    [220,0,255],[200,30,200],[255,40,140],[255,80,220]
  ],
  // Yellow-green/lime — complement for purples/violets
  citrus: [
    [255,240,0],[210,255,0],[150,255,20],[80,255,60],
    [40,230,100],[255,220,0],[230,255,20],[190,255,10],
    [255,200,20],[240,240,0],[120,255,30],[60,240,80]
  ],
  // Maximum chroma all hues — for dark/neutral/gray backgrounds
  neon: [
    [255,0,80],[255,60,0],[255,200,0],[0,255,80],
    [0,200,255],[80,0,255],[255,0,200],[255,100,0],
    [0,255,180],[180,0,255],[255,40,80],[0,240,120]
  ],
  // Cool teal/cyan/green — complement for pinks/magentas
  rose: [
    [0,220,180],[20,240,140],[60,255,100],[120,240,60],
    [0,200,220],[40,230,200],[80,255,160],[0,180,200],
    [30,210,160],[100,240,80],[160,220,40],[0,200,180]
  ]
}
// Pick palette that complements a dominant RGB color
function pickPalette(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
  const sat = mx > 0 ? (mx - mn) / mx : 0
  // Neutral/gray/dark → neon (max chroma across all hues)
  if (sat < 0.15 || mx < 50) return 'neon'
  // Hue-based: complement the dominant color
  const hue = mx === mn ? 0
    : mx === r ? 60 * ((g - b) / (mx - mn) % 6)
    : mx === g ? 60 * ((b - r) / (mx - mn) + 2)
    : 60 * ((r - g) / (mx - mn) + 4)
  const h = (hue + 360) % 360
  if (h < 30 || h >= 330) return 'arctic'   // red → cool ice
  if (h < 60) return 'arctic'                // orange → cool ice
  if (h < 90) return 'acid'                  // yellow-green → magenta/purple
  if (h < 165) return 'acid'                 // green → magenta/purple
  if (h < 200) return 'ember'                // cyan/teal → warm fire
  if (h < 260) return 'ember'                // blue → warm fire
  if (h < 290) return 'citrus'               // purple/violet → yellow-green
  return 'rose'                               // pink/magenta → teal/cyan
}

class TimbreEffect {
  constructor(nLeds, freqBins, sr) {
    this.n = nLeds
    this.nMfcc = 13
    this.nDisplay = 12
    this.nMels = 40

    // Mel filterbank (sparse)
    this.melFb = this._buildMelFb(sr, freqBins, this.nMels, 20, 8000)

    // DCT matrix (flat, row-major: nMfcc × nMels)
    this.dct = this._buildDct(this.nMfcc, this.nMels)

    // LED → MFCC interpolation
    this.ledIdx = new Int32Array(nLeds)
    this.ledWt = new Float32Array(nLeds)
    for (let i = 0; i < nLeds; i++) {
      const f = i / (nLeds - 1) * (this.nDisplay - 1)
      this.ledIdx[i] = Math.min(f | 0, this.nDisplay - 2)
      this.ledWt[i] = f - this.ledIdx[i]
    }

    // Per-LED hues from complementary gradient palette
    this.ledHues = new Array(nLeds)
    this._applyPalette(pickPalette(128, 128, 128))  // default: spectrum

    // Adaptive normalization per MFCC
    this.mfccMin = new Float32Array(this.nMfcc)
    this.mfccMax = new Float32Array(this.nMfcc).fill(1)
    this.adaptCount = 0

    // RMS normalization
    this.rmsPeak = 1e-10

    // Saturation: global, driven by MFCC spectral contrast
    this.smoothSat = 1  // start chromatic
    this.smoothBr = new Float32Array(nLeds)
    this.smoothBright = 0
    this.silenceFactor = 1
  }

  _applyPalette(name) {
    const palette = TIMBRE_PALETTES[name] || TIMBRE_PALETTES.spectrum
    for (let i = 0; i < this.n; i++) {
      const idx = this.ledIdx[i], idx2 = Math.min(idx + 1, this.nDisplay - 1)
      const w = this.ledWt[i]
      this.ledHues[i] = [
        palette[idx][0] * (1 - w) + palette[idx2][0] * w,
        palette[idx][1] * (1 - w) + palette[idx2][1] * w,
        palette[idx][2] * (1 - w) + palette[idx2][2] * w,
      ]
    }
  }

  updateColor(r, g, b) {
    this._applyPalette(pickPalette(r, g, b))
  }

  render(freqData, timeData, dt) {
    // RMS from time-domain
    let sum = 0
    for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i]
    const rms = Math.sqrt(sum / timeData.length)
    this.rmsPeak = Math.max(rms, this.rmsPeak * 0.9995)
    const rmsNorm = this.rmsPeak > 1e-10 ? rms / this.rmsPeak : 0

    // Power spectrum from dB frequency data
    const nBins = freqData.length
    const spec = new Float32Array(nBins)
    for (let k = 0; k < nBins; k++) spec[k] = 10 ** (freqData[k] / 10)

    // Mel energies (sparse filterbank)
    const melE = new Float32Array(this.nMels)
    for (let m = 0; m < this.nMels; m++) {
      let s = 0
      const { w, s: start, e: end } = this.melFb[m]
      for (let k = start; k < end; k++) s += w[k] * spec[k]
      melE[m] = Math.log(Math.max(s, 1e-10))
    }

    // DCT → MFCCs
    const mfcc = new Float32Array(this.nMfcc)
    for (let k = 0; k < this.nMfcc; k++) {
      let s = 0
      const off = k * this.nMels
      for (let m = 0; m < this.nMels; m++) s += this.dct[off + m] * melE[m]
      mfcc[k] = s
    }

    // Adaptive min/max per coefficient (sticky expand, slow contract) — dt-based
    this.adaptCount++
    const EXPAND_RATE = 0.6    // new extremes absorbed with ~1.2s half-life (1/s)
    const CONTRACT_RATE = 0.3  // range shrinks with ~2.3s half-life (1/s)
    const WARMUP_CONTRACT = 3  // faster contraction during first ~1s (1/s)
    const expandAlpha = 1 - Math.exp(-EXPAND_RATE * dt)
    const contractAlpha = 1 - Math.exp(
      -(this.adaptCount < 60 ? WARMUP_CONTRACT : CONTRACT_RATE) * dt)
    for (let i = 0; i < this.nMfcc; i++) {
      if (mfcc[i] < this.mfccMin[i]) this.mfccMin[i] += expandAlpha * (mfcc[i] - this.mfccMin[i])
      else this.mfccMin[i] += contractAlpha * (mfcc[i] - this.mfccMin[i])
      if (mfcc[i] > this.mfccMax[i]) this.mfccMax[i] += expandAlpha * (mfcc[i] - this.mfccMax[i])
      else this.mfccMax[i] += contractAlpha * (mfcc[i] - this.mfccMax[i])
    }

    // Normalize MFCCs 1-12 to 0-1 (skip MFCC0 = overall energy)
    const mfccNorm = new Float32Array(this.nDisplay)
    for (let i = 0; i < this.nDisplay; i++) {
      const span = Math.max(this.mfccMax[i + 1] - this.mfccMin[i + 1], 0.1)
      mfccNorm[i] = Math.max(0, Math.min((mfcc[i + 1] - this.mfccMin[i + 1]) / span, 1))
    }

    // Silence factor (log-scaled dB curve) — dt-based, rate ~5/s
    const db = 20 * Math.log10(Math.max(rmsNorm, 1e-10))
    const silRaw = Math.max(0, Math.min((db + 40) / 34, 1))
    const silAlpha = 1 - Math.exp(-5.0 * dt)
    this.silenceFactor += silAlpha * (silRaw ** 0.3 - this.silenceFactor)

    // dt-based rate constants (1/s)
    const ATTACK = 55         // ~instant onset
    const BR_DECAY = 6.93     // brightness half-life ~100ms (ln2/6.93 = 0.1s)

    const aAttack = 1 - Math.exp(-ATTACK * dt)
    const brDecay = Math.exp(-BR_DECAY * dt)     // multiplicative: decays toward zero

    // MFCC spectral contrast: variance across coefficients
    // High = tonal (instruments, vocals) → colored
    // Low = flat spectrum (noise, static) → gray
    let mfccMean = 0
    for (let i = 0; i < this.nDisplay; i++) mfccMean += mfccNorm[i]
    mfccMean /= this.nDisplay
    let mfccVar = 0
    for (let i = 0; i < this.nDisplay; i++) {
      const d = mfccNorm[i] - mfccMean
      mfccVar += d * d
    }
    const mfccContrast = Math.sqrt(mfccVar / this.nDisplay)

    // Exponential curve: stays chromatic for most music, gray only for noise
    // contrast ~0.25+ → sat ~0.63, contrast ~0.1 → sat ~0.28, contrast ~0.01 → sat ~0.04
    const satTarget = 1 - Math.exp(-mfccContrast * 16)
    // Asymmetric sat EMA: fast attack to color, 2x slower decay to gray
    const SAT_ATTACK = 6      // snap to color quickly (~115ms)
    const SAT_DECAY_RATE = 3  // hold color longer (~230ms)
    const satRate = satTarget > this.smoothSat ? SAT_ATTACK : SAT_DECAY_RATE
    const satAlpha = 1 - Math.exp(-satRate * dt)
    this.smoothSat += satAlpha * (satTarget - this.smoothSat)

    // Per-LED brightness
    for (let i = 0; i < this.n; i++) {
      const lo = mfccNorm[this.ledIdx[i]]
      const hi = mfccNorm[Math.min(this.ledIdx[i] + 1, this.nDisplay - 1)]
      const target = lo * (1 - this.ledWt[i]) + hi * this.ledWt[i]

      // Brightness: fast attack toward target, decay toward ZERO
      if (target > this.smoothBr[i]) {
        this.smoothBr[i] += aAttack * (target - this.smoothBr[i])
      } else {
        this.smoothBr[i] *= brDecay
      }
    }

    // Overall brightness from RMS — dt-based, fast attack / slow decay toward zero
    if (rmsNorm > this.smoothBright) {
      const brEnvAlpha = 1 - Math.exp(-21 * dt)
      this.smoothBright += brEnvAlpha * (rmsNorm - this.smoothBright)
    } else {
      this.smoothBright *= Math.exp(-1.0 * dt)
    }
    const baseBr = (Math.min(this.smoothBright, 1) ** 0.7) * this.silenceFactor

    // Rendering: interpolate hue↔gray by spectral contrast, scale by brightness
    const sat = this.smoothSat
    const GRAY = 80  // neutral gray level per channel
    const colors = new Array(this.n)
    for (let i = 0; i < this.n; i++) {
      const br = baseBr * this.smoothBr[i]
      if (br < 0.12) { colors[i] = [0, 0, 0]; continue }  // cut dim residue → clean black
      const h = this.ledHues[i]
      colors[i] = [
        Math.min(255, (h[0] * sat + GRAY * (1 - sat)) * br) | 0,
        Math.min(255, (h[1] * sat + GRAY * (1 - sat)) * br) | 0,
        Math.min(255, (h[2] * sat + GRAY * (1 - sat)) * br) | 0,
      ]
    }
    return colors
  }

  _buildMelFb(sr, nBins, nMels, fmin, fmax) {
    const h2m = f => 2595 * Math.log10(1 + f / 700)
    const m2h = m => 700 * (10 ** (m / 2595) - 1)
    const fftSz = nBins * 2
    const freqs = new Float32Array(nBins)
    for (let k = 0; k < nBins; k++) freqs[k] = k * sr / fftSz
    const mMin = h2m(fmin), mMax = h2m(fmax)
    const pts = new Float32Array(nMels + 2)
    for (let i = 0; i < nMels + 2; i++) pts[i] = m2h(mMin + i * (mMax - mMin) / (nMels + 1))
    const fb = []
    for (let i = 0; i < nMels; i++) {
      const lo = pts[i], ctr = pts[i + 1], hi = pts[i + 2]
      let start = nBins, end = 0
      const w = new Float32Array(nBins)
      for (let k = 0; k < nBins; k++) {
        const up = (freqs[k] - lo) / (ctr - lo + 1e-10)
        const dn = (hi - freqs[k]) / (hi - ctr + 1e-10)
        const v = Math.max(0, Math.min(up, dn))
        w[k] = v
        if (v > 0) { start = Math.min(start, k); end = k + 1 }
      }
      fb.push({ w, s: start, e: end })
    }
    return fb
  }

  _buildDct(nMfcc, nMels) {
    const dct = new Float32Array(nMfcc * nMels)
    const s0 = 1 / Math.sqrt(nMels), s1 = Math.sqrt(2 / nMels)
    for (let k = 0; k < nMfcc; k++) {
      for (let n = 0; n < nMels; n++) {
        dct[k * nMels + n] = Math.cos(Math.PI * k * (2 * n + 1) / (2 * nMels)) * (k === 0 ? s0 : s1)
      }
    }
    return dct
  }
}

// ══════════════════════════════════════
// Public API
// ══════════════════════════════════════

function initLedStrip(THREE, colorTheme, audio) {
  const canvas = document.getElementById('ledCanvas')
  const ctx = canvas.getContext('2d')
  const dots = document.getElementById('ledDots').children

  // Retina
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = CW * dpr
  canvas.height = CH * dpr
  canvas.style.width = CW + 'px'
  canvas.style.height = CH + 'px'
  ctx.scale(dpr, dpr)

  // Theme color — normalize so max channel = 255 for vivid LEDs
  const c = new THREE.Color(colorTheme.body)
  const raw = [c.r * 255, c.g * 255, c.b * 255]
  const scale = 255 / Math.max(...raw, 1)
  const rgb = raw.map(v => Math.min(v * scale, 255))

  // State
  let audioCtx = null, analyser = null
  let freqBuf = null, timeBuf = null
  let wf = null, sc = null, tb = null
  const modes = ['waterfall', 'spectrum', 'timbre']
  const modeLabels = { waterfall: 'WATERFALL', spectrum: 'SPECTRUM', timbre: 'TIMBRE' }
  let modeIdx = 0
  let mode = modes[0]
  const dark = Array.from({ length: N }, () => [0, 0, 0])

  // Toggle — click anywhere on the strip to cycle effect
  const label = document.getElementById('ledLabel')
  let labelTimer = null
  document.getElementById('ledWrap').addEventListener('click', () => {
    dots[modeIdx].classList.remove('active')
    modeIdx = (modeIdx + 1) % modes.length
    mode = modes[modeIdx]
    dots[modeIdx].classList.add('active')
    label.textContent = modeLabels[mode]
    label.classList.add('show')
    clearTimeout(labelTimer)
    labelTimer = setTimeout(() => label.classList.remove('show'), 1200)
  })

  const GAIN = 1.4  // global brightness boost
  function draw(colors) {
    ctx.clearRect(0, 0, CW, CH)
    for (let i = 0; i < N; i++) {
      const r = Math.min(255, colors[i][0] * GAIN | 0)
      const g = Math.min(255, colors[i][1] * GAIN | 0)
      const b = Math.min(255, colors[i][2] * GAIN | 0)
      const x = PAD + i * (LW + GAP)
      const y = PAD
      ctx.shadowBlur = 0
      ctx.fillStyle = 'rgba(255,255,255,0.04)'
      ctx.beginPath()
      ctx.roundRect(x, y, LW, LH, 1.5)
      ctx.fill()
      if ((r + g + b) > 10) {
        ctx.shadowBlur = 8
        ctx.shadowColor = `rgb(${r},${g},${b})`
        ctx.fillStyle = `rgb(${r},${g},${b})`
        ctx.beginPath()
        ctx.roundRect(x, y, LW, LH, 1.5)
        ctx.fill()
      }
    }
    ctx.shadowBlur = 0
  }
  draw(dark)

  // ── Diagnostic capture: rolling 10s buffer, Shift+D to dump ──
  const CAP_SECS = 10
  const CAP_MAX = CAP_SECS * 60  // ~10s at 60fps
  const capBuf = []
  let capTime = 0

  function capRecord(dt, freqData, timeData, colors) {
    // RMS from time-domain
    let s = 0
    for (let i = 0; i < timeData.length; i++) s += timeData[i] * timeData[i]
    const rms = Math.sqrt(s / timeData.length)

    // Quantize freq to int dB (saves ~70% JSON size)
    const freq = new Int8Array(freqData.length)
    for (let i = 0; i < freqData.length; i++) freq[i] = Math.max(-127, Math.round(freqData[i]))

    capTime += dt
    capBuf.push({ t: Math.round(capTime * 1000) / 1000, dt: Math.round(dt * 1000) / 1000, mode, rms: Math.round(rms * 10000) / 10000, freq: Array.from(freq), leds: colors })
    if (capBuf.length > CAP_MAX) capBuf.shift()
  }

  function capDump() {
    if (!capBuf.length) return
    const payload = {
      capturedAt: new Date().toISOString(),
      themeColor: rgb.map(v => Math.round(v)),
      themeHex: colorTheme.body,
      sampleRate: audioCtx?.sampleRate || 44100,
      fftSize: analyser?.fftSize || 2048,
      numLeds: N,
      numFrames: capBuf.length,
      durationSecs: Math.round((capBuf[capBuf.length - 1].t - capBuf[0].t) * 100) / 100,
      frames: capBuf
    }
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `led-capture-${Date.now()}.json`
    a.click()
    URL.revokeObjectURL(url)
    console.log(`LED capture: ${capBuf.length} frames, ${payload.durationSecs}s`)
  }

  document.addEventListener('keydown', e => {
    if (e.shiftKey && e.key === 'D') capDump()
  })

  return {
    initAudio() {
      if (audioCtx) {
        if (audioCtx.state === 'suspended') audioCtx.resume()
        return
      }
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)()
        analyser = audioCtx.createAnalyser()
        analyser.fftSize = 2048
        analyser.smoothingTimeConstant = 0.85
        const src = audioCtx.createMediaElementSource(audio)
        src.connect(analyser)
        analyser.connect(audioCtx.destination)
        freqBuf = new Float32Array(analyser.frequencyBinCount)
        timeBuf = new Float32Array(analyser.fftSize)
        wf = new WaterfallEffect(N, rgb, analyser.frequencyBinCount, audioCtx.sampleRate)
        sc = new SpectrumEffect(N, analyser.frequencyBinCount, audioCtx.sampleRate, rgb)
        tb = new TimbreEffect(N, analyser.frequencyBinCount, audioCtx.sampleRate)
      } catch (e) { console.warn('Audio analysis init failed:', e) }
    },

    setArtColor(r, g, b) {
      if (tb) tb.updateColor(r, g, b)
    },


    update(dt, isPlaying) {
      if (!analyser || !isPlaying) { draw(dark); return }
      analyser.getFloatFrequencyData(freqBuf)
      analyser.getFloatTimeDomainData(timeBuf)
      let colors
      if (mode === 'waterfall') {
        colors = wf.render(freqBuf, timeBuf, dt)
      } else if (mode === 'spectrum') {
        colors = sc.render(freqBuf, timeBuf, dt)
      } else {
        colors = tb.render(freqBuf, timeBuf, dt)
      }
      capRecord(dt, freqBuf, timeBuf, colors)
      draw(colors)
    }
  }
}

export { initLedStrip }
