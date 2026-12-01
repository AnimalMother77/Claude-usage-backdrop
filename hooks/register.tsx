import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { DayUsage, History, LimitWindow, Limits } from '../types'

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const SCENE = 'usage'
const STORE_FILES = 'files-1'
const STORE_HISTORY = 'history-1'
const STORE_LIMITS = 'limits-1'
// A rate-limit reading older than this is drawn with an "as of" note.
const STALE_MS = 15 * 60_000
const DAYS_SHOWN = 30
const REFRESH_MS = 60_000
const BYTES_PER_RUN = 6 * 1024 * 1024
const CHUNK = 2 * 1024 * 1024

const EMPTY_LIMITS: Limits = { fiveHour: null, sevenDay: null, updatedAt: 0 }
const EMPTY_HISTORY: History = { days: [], scannedAt: 0, files: 0, isScanning: true }

const limits = atom({ plugin: 'usage-backdrop', key: 'limits' } as const, EMPTY_LIMITS, {
  shape: 'limits-1',
})
const history = atom({ plugin: 'usage-backdrop', key: 'history' } as const, EMPTY_HISTORY, {
  shape: 'history-1',
})

type Dollar = EngineInterface

/** What the store keeps per transcript file, so a refresh reads only new bytes. */
type FileRecord = {
  size: number
  days: Record<string, DayUsage>
  seen: string[]
}
type FileCache = Record<string, FileRecord>

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      const set = await $.theme.set({
        backdrop: { scene: SCENE, glass: { blur: 14, opacity: 0.6 } },
      })
      if (!set.isDrawn) {
        $.ui.log(`usage-backdrop: not drawn here (${set.reason})`)
      }
    } catch (error) {
      $.ui.log(`usage-backdrop: theme refused: ${String(error)}`)
    }

    try {
      const usage = await $.session.usage()
      const fresh = fromRateLimits(usage.rateLimits, await $.clock.now())
      if (fresh.fiveHour !== null || fresh.sevenDay !== null) {
        await update($, limits, () => fresh)
        await $.store.set(STORE_LIMITS, fresh)
      } else {
        // No response has reported the windows yet in this process (a fresh
        // or resumed session): show the last reading until one arrives.
        const kept = await $.store.get(STORE_LIMITS)
        if (isLimits(kept)) {
          await update($, limits, () => kept)
        }
      }
    } catch (error) {
      $.ui.log(`usage-backdrop: usage unavailable: ${String(error)}`)
    }

    const stored = await $.store.get(STORE_HISTORY)
    if (isHistory(stored)) {
      await update($, history, () => ({ ...stored, isScanning: true }))
    }

    await $.command.register({
      name: 'usage-backdrop',
      description: 'Show the figures behind the usage backdrop and rescan the transcripts',
    })

    $.clock.after(1500, () => refresh($).catch(err => $.ui.log(`usage-backdrop: ${String(err)}`)))
    $.clock.every(REFRESH_MS, () =>
      refresh($).catch(err => $.ui.log(`usage-backdrop: ${String(err)}`)),
    )

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const fresh = fromRateLimits(e.rateLimits, await $.clock.now())
    if (fresh.fiveHour !== null || fresh.sevenDay !== null) {
      await update($, limits, () => fresh)
      await $.store.set(STORE_LIMITS, fresh)
    }
    return next(e)
  })

  on('command.run', { command: 'usage-backdrop' }, async $ => {
    await refresh($)
    const lim = await read($, limits)
    const hist = await read($, history)
    const lines = [
      `5-hour window: ${describeWindow(lim.fiveHour)}`,
      `Weekly window: ${describeWindow(lim.sevenDay)}`,
      `Transcripts: ${hist.files} files, ${hist.days.length} days with usage${hist.isScanning ? ' (scan in progress)' : ''}`,
      ...hist.days.slice(-7).map(d => `  ${d.day}  ${fmt(total(d)).padStart(7)} tokens`),
    ]
    return { text: lines.join('\n') }
  })

  on('ui.render', { component: 'Backdrop' }, async ($, e, next) => {
    if (e.surface !== 'desktop' && e.surface !== 'mobile') {
      return next(e)
    }
    const { Svg } = $.ui.resolve(e)
    const lim = await read($, limits)
    const hist = await read($, history)
    const now = await $.clock.now()

    return <Svg source={scene(lim, hist, now)} alt={describe(lim, hist)} isInteractive />
  })
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

function fromRateLimits(list: readonly SessionRateLimit[], now: number): Limits {
  const pick = (kind: string): LimitWindow | null => {
    const exact = list.find(w => w.kind === kind) ?? list.find(w => w.kind.startsWith(kind))
    if (exact === undefined) return null
    const win: LimitWindow = { percent: clamp(exact.percentUsed, 0, 100) }
    if (exact.resetsAt !== undefined) win.resetsAt = exact.resetsAt
    return win
  }
  return { fiveHour: pick('five_hour'), sevenDay: pick('seven_day'), updatedAt: now }
}

function describeWindow(w: LimitWindow | null): string {
  if (w === null) return 'no reading yet'
  return `${w.percent}% used${w.resetsAt ? `, resets ${resetLabel(w.resetsAt, true)}` : ''}`
}

// ---------------------------------------------------------------------------
// Transcript history
// ---------------------------------------------------------------------------

let isRefreshing = false

async function refresh($: Dollar): Promise<void> {
  if (isRefreshing) return
  isRefreshing = true
  try {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    if (home === undefined) return
    const root = `${home.replace(/\\/g, '/')}/.claude/projects`
    if (!(await $.fs.exists(root))) return

    const files = await listTranscripts($, root, 3)
    const storedCache = await $.store.get(STORE_FILES)
    const cache: FileCache = isFileCache(storedCache) ? storedCache : {}

    // Drop records of files that no longer exist.
    const present = new Set(files.map(f => f.path))
    for (const path of Object.keys(cache)) {
      if (!present.has(path)) delete cache[path]
    }

    let budget = BYTES_PER_RUN
    let changed = false
    let pending = false
    for (const file of files) {
      const prev = cache[file.path]
      if (prev !== undefined && prev.size === file.size) continue
      if (budget <= 0) {
        pending = true
        break
      }
      const record = await readTranscript($, file.path, file.size, prev)
      budget -= record.size - (prev !== undefined && prev.size <= file.size ? prev.size : 0)
      cache[file.path] = record
      changed = true
    }

    const now = await $.clock.now()
    if (changed || !(await $.store.get(STORE_HISTORY))) {
      const hist = aggregate(cache, now, pending)
      await $.store.set(STORE_FILES, cache)
      await $.store.set(STORE_HISTORY, hist)
      await update($, history, () => hist)
    } else {
      // Nothing new, but stamp the time so the scene can say when it last looked.
      await update($, history, h => ({ ...h, scannedAt: now, isScanning: pending }))
    }

    if (pending) {
      $.clock.after(250, () => refresh($).catch(err => $.ui.log(`usage-backdrop: ${String(err)}`)))
    }
  } finally {
    isRefreshing = false
  }
}

async function listTranscripts(
  $: Dollar,
  dir: string,
  depth: number,
): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = []
  let entries
  try {
    entries = await $.fs.list(dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) {
      out.push({ path, size: entry.size })
    } else if (entry.kind === 'dir' && depth > 0) {
      out.push(...(await listTranscripts($, path, depth - 1)))
    }
  }
  return out
}

async function readTranscript(
  $: Dollar,
  path: string,
  size: number,
  prev: FileRecord | undefined,
): Promise<FileRecord> {
  // Append-only files grow; anything else (rewritten, truncated) is read whole.
  const continues = prev !== undefined && prev.size <= size
  const days: Record<string, DayUsage> = continues ? { ...prev.days } : {}
  const seen = new Set<string>(continues ? prev.seen : [])
  let offset = continues ? prev.size : 0
  let carry = ''
  let consumed = offset

  while (offset < size) {
    const length = Math.min(CHUNK, size - offset)
    let text: string
    try {
      text = (await $.fs.read(path, { offset, length })) as string
    } catch {
      break
    }
    offset += length
    const chunk = carry + text
    const lastBreak = chunk.lastIndexOf('\n')
    if (lastBreak === -1) {
      carry = chunk
      continue
    }
    const whole = chunk.slice(0, lastBreak)
    carry = chunk.slice(lastBreak + 1)
    for (const line of whole.split('\n')) {
      addLine(line, days, seen)
    }
    consumed = offset - byteLength(carry)
  }
  // A trailing partial line (still being written) is left for the next run.
  const recorded = offset >= size && carry.trim() === '' ? size : consumed

  return { size: recorded, days, seen: [...seen].slice(-400) }
}

function addLine(line: string, days: Record<string, DayUsage>, seen: Set<string>): void {
  if (line.length < 40 || !line.includes('"usage"') || !line.includes('"assistant"')) return
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return
  }
  if (typeof row !== 'object' || row === null) return
  const r = row as {
    type?: unknown
    timestamp?: unknown
    requestId?: unknown
    message?: { id?: unknown; usage?: Record<string, unknown> }
  }
  if (r.type !== 'assistant' || typeof r.timestamp !== 'string') return
  const usage = r.message?.usage
  if (usage === undefined || typeof usage !== 'object') return

  const id = `${typeof r.message?.id === 'string' ? r.message.id : ''}:${typeof r.requestId === 'string' ? r.requestId : ''}`
  if (id !== ':') {
    if (seen.has(id)) return
    seen.add(id)
  }

  const day = dayKey(new Date(r.timestamp))
  const d = days[day] ?? { day, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
  d.input += num(usage.input_tokens)
  d.output += num(usage.output_tokens)
  d.cacheWrite += num(usage.cache_creation_input_tokens)
  d.cacheRead += num(usage.cache_read_input_tokens)
  days[day] = d
}

function aggregate(cache: FileCache, now: number, isScanning: boolean): History {
  const byDay = new Map<string, DayUsage>()
  for (const record of Object.values(cache)) {
    for (const d of Object.values(record.days)) {
      const acc = byDay.get(d.day) ?? { day: d.day, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
      acc.input += d.input
      acc.output += d.output
      acc.cacheWrite += d.cacheWrite
      acc.cacheRead += d.cacheRead
      byDay.set(d.day, acc)
    }
  }
  const first = dayKey(new Date(now - (DAYS_SHOWN - 1) * 86_400_000))
  const days = [...byDay.values()].filter(d => d.day >= first).sort((a, b) => (a.day < b.day ? -1 : 1))
  return { days, scannedAt: now, files: Object.keys(cache).length, isScanning }
}

// ---------------------------------------------------------------------------
// The scene
// ---------------------------------------------------------------------------

// Brand: graphite, slate, steel, fog, mist; electric blue on dark, deep blue on
// light; amber as the single highlight.
const STYLE = [
  '.bg{fill:#1C1F24}.pn{fill:#242830}.sl{fill:#343A43}.slk{stroke:#343A43}',
  '.b{fill:#4D8DFF}.bk{stroke:#4D8DFF}.lb{fill:#9CC0FF}.tide{fill:#4D8DFF;fill-opacity:0.38}',
  '.t1{fill:#F1F2F4}.t2{fill:#AEB5BF}.ac{fill:#4D8DFF}.fig{fill:#F2A33A}',
  '.am{fill:#F2A33A}.amk{stroke:#F2A33A}.amtide{fill:#F2A33A;fill-opacity:0.32}.tick{display:none}',
  '.sans{font-family:"IBM Plex Sans",Arial,Helvetica,sans-serif}.mono{font-family:"IBM Plex Mono","Courier New",monospace}',
  '.wave{animation:bob 9s ease-in-out infinite}.wave2{animation:bob 13s ease-in-out infinite reverse}',
  '.pulse{animation:pulse 3.2s ease-in-out infinite}',
  '@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}',
  '@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.55}}',
  '@media (prefers-color-scheme: light){',
  '.bg{fill:#F1F2F4}.pn{fill:#E4E7EB}.sl{fill:#C9CED5}.slk{stroke:#C9CED5}',
  '.b{fill:#1D4ED8}.bk{stroke:#1D4ED8}.lb{fill:#6B8FE8}.tide{fill:#1D4ED8;fill-opacity:0.22}',
  '.t1{fill:#1C1F24}.t2{fill:#5B6470}.ac{fill:#1D4ED8}.fig{fill:#1C1F24}.tick{display:inline}',
  '.amtide{fill:#F2A33A;fill-opacity:0.28}}',
].join('')

// Layout: the root has no viewBox, so it fills the window at any shape. Each
// group is a nested drawing with its own viewBox and `meet`, pinned to the
// right edge, where the desktop app leaves room beside a centred chat column
// and no sidebar sits. Nothing is ever cropped.
const TIDE_W = 110
const H = 1000
const W = 1600

function scene(lim: Limits, hist: History, now: number): string {
  const isStale = lim.updatedAt > 0 && now - lim.updatedAt > STALE_MS
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">`,
    `<style>${STYLE}</style>`,
    `<rect class="bg" x="0" y="0" width="100%" height="100%"/>`,
    `<svg x="0" y="0" width="100%" height="100%" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMaxYMin meet">`,
    ring(settled(lim.fiveHour, now), isStale ? lim.updatedAt : 0),
    skyline(hist),
    `</svg>`,
    `<svg x="0" y="0" width="100%" height="100%" viewBox="0 0 ${TIDE_W} ${H}" preserveAspectRatio="xMaxYMid meet">`,
    tide(settled(lim.sevenDay, now)),
    `</svg>`,
    `</svg>`,
  ].join('')
}

/** A kept reading whose window has since reset is drawn empty, not at its old level. */
function settled(w: LimitWindow | null, now: number): LimitWindow | null {
  if (w === null || w.resetsAt === undefined) return w
  const resetsAt = Date.parse(w.resetsAt)
  if (Number.isNaN(resetsAt) || resetsAt > now) return w
  return { percent: 0 }
}

function tide(w: LimitWindow | null): string {
  const pct = w?.percent ?? 0
  const level = H - (pct / 100) * H
  const state = stateOf(pct)
  const fill = state === 'calm' ? 'tide' : 'amtide'
  const crest = state === 'calm' ? 'lb' : 'am'
  const pulse = state === 'critical' ? ' pulse' : ''
  const ticks = [25, 50, 75]
    .map(t => {
      const y = H - (t / 100) * H
      return (
        `<line class="slk" x1="0" y1="${y}" x2="22" y2="${y}" stroke-width="1.5"/>` +
        `<text class="t2 mono" x="28" y="${y + 4}" font-size="11">${t}</text>`
      )
    })
    .join('')
  const label =
    w === null
      ? `<text class="t2 sans" x="${TIDE_W / 2}" y="${H - 26}" text-anchor="middle" font-size="11">week</text>` +
        `<text class="t2 mono" x="${TIDE_W / 2}" y="${H - 10}" text-anchor="middle" font-size="11">no data</text>`
      : `<text class="ac sans" x="${TIDE_W / 2}" y="${H - 26}" text-anchor="middle" font-size="12" font-style="italic">week</text>` +
        `<text class="t1 mono" x="${TIDE_W / 2}" y="${H - 10}" text-anchor="middle" font-size="13" font-weight="500">${fmtPct(pct)}%</text>` +
        (w.resetsAt
          ? `<text class="t2 mono" x="${TIDE_W / 2}" y="${H - 44}" text-anchor="middle" font-size="10">${resetLabel(w.resetsAt, true)}</text>`
          : '')

  // A wave confined to the column, bobbing slowly rather than drifting, so it
  // needs no clipping.
  const wavePath = (amp: number, y0: number, depth: number) =>
    `M0 ${y0} Q27.5 ${y0 - amp} 55 ${y0} T110 ${y0} V${y0 + depth} H0 Z`

  return [
    `<rect class="pn" x="0" y="0" width="${TIDE_W}" height="${H}"/>`,
    `<rect class="${fill}${pulse}" x="0" y="${level.toFixed(1)}" width="${TIDE_W}" height="${(H - level).toFixed(1)}"/>`,
    pct > 0.5
      ? `<g class="wave2"><path class="${crest}" fill-opacity="0.3" d="${wavePath(5, level + 3, 18)}"/></g>` +
        `<g class="wave"><path class="${crest}" fill-opacity="0.75" d="${wavePath(6, level, 9)}"/></g>`
      : '',
    ticks,
    label,
  ].join('')
}

function skyline(hist: History): string {
  // Sits under the ring, on the free right-hand side, clear of the tide.
  const x0 = 1030
  const barW = 10
  const gap = 4
  const base = 420
  const maxH = 56
  const today = dayKey(new Date())
  const byDay = new Map(hist.days.map(d => [d.day, total(d)]))
  const max = Math.max(1, ...byDay.values())

  const bars: string[] = []
  for (let i = 0; i < DAYS_SHOWN; i++) {
    const day = dayKey(new Date(Date.now() - (DAYS_SHOWN - 1 - i) * 86_400_000))
    const v = byDay.get(day) ?? 0
    const h = v === 0 ? 2 : Math.max(3, Math.round((v / max) * maxH))
    const cls = day === today ? 'b' : 'sl'
    bars.push(
      `<rect class="${cls}" x="${x0 + i * (barW + gap)}" y="${base - h}" width="${barW}" height="${h}" rx="2"/>`,
    )
  }

  const sum30 = [...byDay.values()].reduce((a, b) => a + b, 0)
  const todayTokens = byDay.get(today) ?? 0
  const caption =
    hist.days.length === 0
      ? hist.isScanning
        ? 'reading transcripts'
        : 'no transcripts found'
      : `<tspan class="mono">${fmt(sum30)}</tspan> tokens in 30 days · today <tspan class="mono">${fmt(todayTokens)}</tspan>${hist.isScanning ? ' · scanning' : ''}`

  const right = x0 + DAYS_SHOWN * (barW + gap) - gap
  const refreshed =
    hist.scannedAt > 0
      ? `<text class="t2 sans" x="${right}" y="${base + 42}" text-anchor="end" font-size="12">refreshed <tspan class="mono">${clockLabel(new Date(hist.scannedAt))}</tspan></text>`
      : ''
  return (
    `<text class="ac sans" x="${right}" y="${base - maxH - 14}" text-anchor="end" font-size="13" font-style="italic">30 days</text>` +
    bars.join('') +
    `<text class="t2 sans" x="${right}" y="${base + 22}" text-anchor="end" font-size="13">${caption}</text>` +
    refreshed
  )
}

function ring(w: LimitWindow | null, asOf: number): string {
  const cx = 1260
  const cy = 200
  const r = 84
  const stroke = 15
  const circ = 2 * Math.PI * r
  const pct = w?.percent ?? 0
  const state = stateOf(pct)
  const arcClass = state === 'calm' ? 'bk' : 'amk'
  const pulse = state === 'critical' ? ' pulse' : ''
  const dash = `${((pct / 100) * circ).toFixed(1)} ${circ.toFixed(1)}`

  // Amber tick at the arc's leading edge, shown in light mode where amber text
  // is not allowed and the figure is graphite instead.
  const angle = (-90 + (pct / 100) * 360) * (Math.PI / 180)
  const tx = cx + Math.cos(angle) * r
  const ty = cy + Math.sin(angle) * r

  const figure =
    w === null
      ? `<text class="t2 mono" x="${cx}" y="${cy + 6}" text-anchor="middle" font-size="16">no data</text>`
      : `<text class="fig mono" x="${cx}" y="${cy + 2}" text-anchor="middle" font-size="34" font-weight="500">${fmtPct(pct)}%</text>` +
        (w.resetsAt
          ? `<text class="t2 mono" x="${cx}" y="${cy + 30}" text-anchor="middle" font-size="14">${resetLabel(w.resetsAt, false)}</text>`
          : '')

  return [
    `<circle class="slk" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke-width="${stroke}"/>`,
    pct > 0
      ? `<circle class="${arcClass}${pulse}" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${dash}" transform="rotate(-90 ${cx} ${cy})"/>`
      : '',
    pct > 0 && state === 'calm'
      ? `<circle class="am tick" cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="${stroke / 2 + 2}"/>`
      : '',
    figure,
    `<text class="ac sans" x="${cx}" y="${cy + r + 44}" text-anchor="middle" font-size="15" font-style="italic">5-hour window</text>`,
    asOf > 0
      ? `<text class="t2 sans" x="${cx}" y="${cy + r + 66}" text-anchor="middle" font-size="12">as of <tspan class="mono">${resetLabel(new Date(asOf).toISOString(), true)}</tspan></text>`
      : '',
  ].join('')
}

function describe(lim: Limits, hist: History): string {
  const today = dayKey(new Date())
  const t = hist.days.find(d => d.day === today)
  return (
    `Claude usage backdrop. 5-hour window ${describeWindow(lim.fiveHour)}. ` +
    `Weekly window ${describeWindow(lim.sevenDay)}. ` +
    `Today ${fmt(t ? total(t) : 0)} tokens across ${hist.files} transcripts.`
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stateOf(pct: number): 'calm' | 'warning' | 'critical' {
  if (pct >= 85) return 'critical'
  if (pct >= 60) return 'warning'
  return 'calm'
}

function total(d: DayUsage): number {
  return d.input + d.output + d.cacheWrite + d.cacheRead
}

function fmt(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return `${Math.round(n)}`
}

function fmtPct(p: number): string {
  return Number.isInteger(p) ? `${p}` : p.toFixed(1)
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function clockLabel(d: Date): string {
  const hh = `${d.getHours()}`.padStart(2, '0')
  const mm = `${d.getMinutes()}`.padStart(2, '0')
  return `${hh}:${mm}`
}

function resetLabel(iso: string, withDay: boolean): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return withDay ? `${WEEKDAYS[d.getDay()]} ${clockLabel(d)}` : `resets ${clockLabel(d)}`
}

function dayKey(d: Date): string {
  const y = d.getFullYear()
  const m = `${d.getMonth() + 1}`.padStart(2, '0')
  const day = `${d.getDate()}`.padStart(2, '0')
  return `${y}-${m}-${day}`
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

function isLimits(v: unknown): v is Limits {
  if (typeof v !== 'object' || v === null) return false
  const l = v as Limits
  const okWindow = (w: unknown) =>
    w === null || (typeof w === 'object' && w !== null && typeof (w as LimitWindow).percent === 'number')
  return typeof l.updatedAt === 'number' && okWindow(l.fiveHour) && okWindow(l.sevenDay)
}

function isHistory(v: unknown): v is History {
  return (
    typeof v === 'object' &&
    v !== null &&
    Array.isArray((v as History).days) &&
    typeof (v as History).files === 'number'
  )
}

function isFileCache(v: unknown): v is FileCache {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
