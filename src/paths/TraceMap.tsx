import { useMemo, useState } from 'react'
import { MapCanvas } from '../map/MapCanvas.tsx'
import type { TileProblem } from '../map/MapCanvas.tsx'
import { mapPosition } from '../map/nodes.ts'
import type { MapNode } from '../map/nodes.ts'
import type { TraceSignal } from './model.ts'
import '../map/map.css'

type Repeater = Pick<MapNode, 'name' | 'publicKey' | 'position' | 'role'>

export default function TraceMap({ nodes, picked, signal, onAdd }: {
  nodes: Repeater[]
  picked: string[]
  signal?: TraceSignal
  onAdd: (key: string) => void
}) {
  const [problem, setProblem] = useState<TileProblem>(null)
  const [retry, setRetry] = useState(0)
  const positions = useMemo(() => nodes.map((node) => node.position).filter(mapPosition), [nodes])
  const [fitRequest, setFitRequest] = useState(0)
  if (!positions.length) return <p className="trace-empty">No repeaters with known positions. Add a repeater by name or enter hashes manually.</p>
  const points = picked.map((key) => {
    const node = nodes.find((entry) => entry.publicKey === key)
    return { label: node?.name ?? key, position: node?.position ?? null }
  })
  return <div className="trace-map">
    <MapCanvas nodes={nodes} traceKeys={picked} focus={positions} fitRequest={fitRequest} selectedKey={null} self={null}
      picking={false} profile={null} layers={[]} displayPath={{ title: 'Trace route', points, signal }}
      onPick={() => {}} onSelect={(node) => onAdd(node.publicKey)}
      tileRetry={retry} onTileProblem={setProblem} />
    <div className="path-actions">
      <span>{positions.length} of {nodes.length} repeaters mapped</span>
      <button type="button" onClick={() => setFitRequest(fitRequest + 1)}>Fit repeaters</button>
      {problem && <button type="button" onClick={() => setRetry(retry + 1)}>Retry map tiles</button>}
    </div>
  </div>
}
