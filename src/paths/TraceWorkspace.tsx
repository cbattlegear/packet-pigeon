import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { mapPosition } from '../map/nodes.ts'
import type { MapNode, NodeRole } from '../map/nodes.ts'
import type { CompanionSession, CompanionSnapshot } from '../radio/companion-session.ts'
import { contactPingWidth, parseTracePath } from '../radio/contact-ping.ts'
import type { PathTraceResult, TraceHashWidth } from '../radio/contact-ping.ts'
import { PathDetails } from './PathDetails.tsx'
import { resolvePath } from './model.ts'
import type { MapPath, PathNode } from './model.ts'

const TraceMap = lazy(() => import('./TraceMap.tsx'))

type Props = {
  active: boolean
  snapshot: CompanionSnapshot
  session: Pick<CompanionSession, 'tracePath'>
  nodes: readonly (PathNode & { role: NodeRole | null })[]
  mapSelection: readonly MapNode[]
  mapRequest: number
  onMap: (path: MapPath) => void
}

export function TraceWorkspace({ active, snapshot, session, nodes, mapSelection, mapRequest, onMap }: Props) {
  const firmware = snapshot.device?.capabilities.firmwareProtocolVersion ?? 0
  const [width, setWidth] = useState<TraceHashWidth>(2)
  const [text, setText] = useState('')
  const [selectedRepeater, setSelectedRepeater] = useState('')
  const [picked, setPicked] = useState<string[]>(() => mapRequest ? mapSelection.map((node) => node.publicKey) : [])
  const [source, setSource] = useState<'saved' | 'manual'>('saved')
  const [reverseReturn, setReverseReturn] = useState(false)
  const [knownMapRequest, setKnownMapRequest] = useState(mapRequest)
  const [audibleFor, setAudibleFor] = useState<{ radioKey: string; route: string; width: TraceHashWidth } | null>(null)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<{ trace: PathTraceResult; width: number } | null>(null)
  const [error, setError] = useState('')
  const pending = useRef<AbortController | null>(null)
  const selectedWidth = contactPingWidth(firmware, width) || !snapshot.device ? width : 1
  const outbound = source === 'manual' ? text : picked.map((key) => key.slice(0, selectedWidth * 2)).join(',')
  const { route, hashes, validationError } = traceRoute(outbound, selectedWidth, reverseReturn)
  const mapKeys = reverseReturn ? withReturn(picked) : picked
  const candidates = useMemo(() => [...nodes, ...mapSelection], [nodes, mapSelection])
  const repeaters = useMemo(() => {
    const unique = new Map<string, Pick<MapNode, 'name' | 'publicKey' | 'position' | 'role'>>()
    for (const node of candidates) {
      if (node.role !== 2) continue
      const key = node.publicKey.toLowerCase()
      if (!unique.has(key) || (!mapPosition(unique.get(key)?.position ?? null) && mapPosition(node.position))) {
        unique.set(key, { ...node, role: 2 })
      }
    }
    return [...unique.values()]
  }, [candidates])
  const selectedNodes = picked.map((key) => repeaters.find((node) => node.publicKey === key))
  const missing = source === 'saved' && selectedNodes.some((node) => !node)
  const ready = snapshot.phase === 'ready' && snapshot.device
  const audible = Boolean(ready && audibleFor?.radioKey === ready.publicKey &&
    audibleFor.route === route && audibleFor.width === selectedWidth)
  const resolved = resolvePath([...new Set(hashes)], candidates)
  const collisions = resolved.filter(({ matches, hash }) => matches.length > 1 || snapshot.device?.publicKey.startsWith(hash))

  if (mapRequest !== knownMapRequest) {
    setKnownMapRequest(mapRequest)
    setReverseReturn(false)
    setSource('saved')
    setPicked(mapSelection.map((node) => node.publicKey))
    setAudibleFor(null)
  }

  useEffect(() => {
    if (!active) pending.current?.abort(new Error('Stopped waiting for the trace when leaving Diagnostics.'))
    return () => pending.current?.abort(new Error('Stopped waiting for the trace.'))
  }, [active])

  function append(key: string) {
    if (running || !repeaters.some((node) => node.publicKey === key)) return
    setPicked([...picked, key])
    setSelectedRepeater('')
    setAudibleFor(null)
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || !route || missing || !audible || running || collisions.length) return
    setError('')
    setResult(null)
    setAudibleFor(null)
    const controller = new AbortController()
    try {
      pending.current = controller
      setRunning(true)
      const publicKeys = candidates.map(({ publicKey }) => publicKey)
      const trace = await session.tracePath(ready.publicKey, route, selectedWidth, controller.signal, publicKeys)
      setResult({ trace, width: selectedWidth })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The trace failed.')
    } finally {
      if (pending.current === controller) pending.current = null
      setRunning(false)
    }
  }

  return <section className="trace-workspace" aria-labelledby="trace-heading">
    <h2 id="trace-heading">Path tracing</h2>
    <p>Choose repeaters in hop order. You must be able to hear the final repeater directly.</p>
    {!ready && <p>Connect a companion radio and finish syncing to send a trace.</p>}
    <form onSubmit={(event) => void start(event)}>
      <div className="trace-layout">
        {active && source === 'saved' && <Suspense fallback={<p role="status">Loading repeater map…</p>}>
          <TraceMap nodes={repeaters} picked={mapKeys} onAdd={append} />
        </Suspense>}
        <fieldset disabled={running}>
          <legend>Trace route</legend>
          <div className="trace-settings">
            <label>Route source
              <select value={source} onChange={(event) => {
                const value = event.currentTarget.value
                setSource(value === 'manual' ? value : 'saved')
                setReverseReturn(false)
                setAudibleFor(null)
              }}>
                <option value="saved">Repeater map and list</option>
                <option value="manual">Manual entry (advanced)</option>
              </select>
            </label>
            <label>Trace hash width
              <select value={selectedWidth} onChange={(event) => {
                const value = Number(event.currentTarget.value)
                setAudibleFor(null)
                if (value === 1 || value === 2 || value === 4) setWidth(value)
              }}>
                <option value="1">1 byte</option>
                {(!snapshot.device || firmware >= 10) && <><option value="2">2 bytes</option><option value="4">4 bytes</option></>}
              </select>
            </label>
          </div>
          {source === 'saved' ? <>
            {!picked.length && <p>Click a map pin or choose a repeater below.</p>}
            {picked.length > 0 && <ol aria-label="Selected repeaters">
              {selectedNodes.map((node, index) => <li key={index}>
                {node?.name ?? 'Unavailable repeater'} · <code>{picked[index].slice(0, selectedWidth * 2)}</code>
                {!mapPosition(node?.position ?? null) && ' (no position)'}
                {' '}<button type="button" aria-label={`Remove hop ${index + 1}`} onClick={() => {
                  setPicked(picked.filter((_, i) => i !== index))
                  setAudibleFor(null)
                }}>Remove</button>
              </li>)}
            </ol>}
            {missing && <p role="alert">Remove unavailable repeaters before tracing.</p>}

            <div className="path-actions trace-add">
              <label><span className="visually-hidden">Repeater to append to trace</span>
                <select value={selectedRepeater} onChange={(event) => setSelectedRepeater(event.currentTarget.value)}>
                  <option value="">Select a repeater</option>
                  {repeaters.map(({ publicKey, name }) => <option key={publicKey} value={publicKey}>
                    {name} ({publicKey.slice(0, selectedWidth * 2)})
                  </option>)}
                </select>
              </label>
              <button type="button" disabled={!selectedRepeater} onClick={() => append(selectedRepeater)}>Append to trace</button>
            </div>
          </> : <label>Repeater hashes in order
            <textarea rows={2} value={text} onChange={(event) => { setText(event.currentTarget.value); setAudibleFor(null) }} />
          </label>}
          <label className="trace-audible">
            <input type="checkbox" checked={reverseReturn} onChange={(event) => {
              setReverseReturn(event.currentTarget.checked)
              setAudibleFor(null)
            }} />
            Use reverse return path
          </label>
          {reverseReturn && !validationError && <p className="trace-preview" role="status">{hashes.length > 1
            ? `${hashes.length} hops · ${source === 'manual' ? hashes.join(' → ') : withReturn(selectedNodes).map((node) => node?.name ?? 'Unavailable').join(' → ')}`
            : 'Add two or more repeaters to retrace the route back to the first hop.'}</p>}
          {validationError && <p role="alert">{validationError}</p>}
          {collisions.length > 0 && <p role="alert">These hashes match multiple known nodes or the connected radio:
            {' '}{collisions.map(({ hash }) => hash).join(', ')}. Choose wider hashes or a different route.</p>}
          <label className="trace-audible">
            <input type="checkbox" checked={audible} disabled={!ready}
              onChange={(event) => setAudibleFor(event.currentTarget.checked && ready
                ? { radioKey: ready.publicKey, route, width: selectedWidth } : null)} />
            I can hear the final repeater directly
          </label>
          <div className="path-actions">
            <button type="submit" disabled={!ready || missing || !route.trim() || !audible || collisions.length > 0}>Send trace</button>
            <button type="button" onClick={() => {
              setReverseReturn(false)
              setPicked([])
              setText('')
              setAudibleFor(null)
              setResult(null)
              setError('')
              setSelectedRepeater('')
            }}>Reset trace</button>
          </div>
        </fieldset>
      </div>
    </form>
    {running && <div className="path-actions">
      <p role="status">Waiting for a trace reply…</p>
      <button type="button" onClick={() => pending.current?.abort(new Error('Stopped waiting. A sent trace cannot be recalled.'))}>
        Stop waiting
      </button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {result && <section aria-label="Trace result">
      <h3>Trace result</h3>
      <p>Reply in {result.trace.elapsedMs} ms · Return SNR {result.trace.returnSnrDb} dB</p>
      <PathDetails title="Trace" width={result.width} hashes={result.trace.hops.map(({ hash }) => hash)}
        snr={result.trace.hops.map(({ snrDb }) => snrDb)} nodes={candidates} onMap={onMap} />
    </section>}
  </section>
}

function withReturn<T>(outbound: T[]) {
  return [...outbound, ...outbound.slice(0, -1).reverse()]
}

function traceRoute(text: string, width: TraceHashWidth, reverse: boolean) {
  if (!text.trim()) return { route: '', hashes: [], validationError: '' }
  try {
    const outbound = parseTracePath(text, width)
    const hashes = reverse ? withReturn(outbound) : outbound
    const route = hashes.join(',')
    if (reverse) parseTracePath(route, width)
    return { route, hashes, validationError: '' }
  } catch (error) {
    return { route: '', hashes: [], validationError: error instanceof Error ? error.message : 'Invalid trace route.' }
  }
}
