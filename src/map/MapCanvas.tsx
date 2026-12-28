import { useEffect, useRef } from 'react'
import {
  circleMarker, control, divIcon, latLngBounds, layerGroup, map as createMap, marker, polyline, tileLayer, tooltip,
} from 'leaflet'
import type { CircleMarker, LatLngExpression, LeafletMouseEvent, Map as LeafletMap, TileEvent, TileLayer } from 'leaflet'
import { mapPosition, mercatorLatitude } from './nodes.ts'
import type { Coordinates, MapNode } from './nodes.ts'
import { coverageSamples } from './terrain.ts'
import type { CoverageLayer, ProfileResult } from './terrain.ts'
import { mapSegments } from '../paths/model.ts'
import type { MapPath, TraceSignal } from '../paths/model.ts'
import {
  consumeWheelZoom, mapMaxZoom, mapMinZoom, normalizedWheelDelta, pointerAnchoredCenter, shouldHandleMapWheel,
} from './wheel-zoom.ts'
import 'leaflet/dist/leaflet.css'

export type TileProblem = 'partial' | 'unavailable' | null

type Pin = Pick<MapNode, 'publicKey' | 'name' | 'position' | 'role'>

type MapCanvasProps<T extends Pin> = {
  nodes: readonly T[]
  traceKeys?: readonly string[]
  fitRequest?: number
  selectedKey: string | null
  self: Coordinates | null
  focus: Coordinates | readonly Coordinates[] | null
  picking: boolean
  profile: ProfileResult | null
  layers: readonly CoverageLayer[]
  displayPath: MapPath | null
  pathOnly?: boolean
  onSelect: (node: T) => void
  onPick: (point: Coordinates) => void
  tileRetry: number
  onTileProblem: (problem: TileProblem) => void
}

const point = ({ lat, lon }: Coordinates): [number, number] => [lat, lon]

function drawTraceSignal(map: LeafletMap, overlay: ReturnType<typeof layerGroup>,
  hops: (Coordinates | null)[], signal: TraceSignal) {
  const origin = mapPosition(signal.origin) ? signal.origin : null
  const route = [origin, ...hops, origin]
  const labels = new Map<string, { anchors: LatLngExpression[]; lines: string[]; endpoint: boolean }>()
  const arrows = ['→', '↘', '↓', '↙', '←', '↖', '↑', '↗']
  signal.readings.forEach((db, i) => {
    const from = route[i]
    const to = route[i + 1]
    const endpoint = i === 0 || i === hops.length
    if (!from || !to) {
      const pin = from ?? to
      if (!endpoint || origin || !pin) return
      const key = `pin:${pin.lat},${pin.lon}`
      const entry = labels.get(key) ?? { anchors: [point(pin)], lines: [], endpoint: true }
      entry.lines.push(`${i === 0 ? 'Out' : 'Return'} ${db} dB`)
      labels.set(key, entry)
      return
    }
    if (Math.abs(from.lon - to.lon) > 180) return
    const a = map.project(point(from), 0)
    const b = map.project(point(to), 0)
    const key = [`${a.x},${a.y}`, `${b.x},${b.y}`].sort().join(':')
    let entry = labels.get(key)
    if (!entry) {
      const anchors = [0.5, 0.25, 0.75].map((fraction) => map.unproject(a.add(b.subtract(a).multiplyBy(fraction)), 0))
      entry = { anchors, lines: [], endpoint: false }
      labels.set(key, entry)
    }
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    entry.lines.push(`${arrows[(Math.round(angle * 4 / Math.PI) + 8) % 8]} ${db} dB`)
    if (endpoint) polyline([point(from), point(to)], { color: '#6047a6', weight: 4, interactive: false }).addTo(overlay)
  })
  if (origin) {
    circleMarker(point(origin), { radius: 6, color: '#087962', fillOpacity: 1, interactive: false }).addTo(overlay)
    tooltip({ direction: 'bottom', offset: [0, 8], className: 'path-hop-tooltip' })
      .setLatLng(point(origin)).setContent('Radio').addTo(overlay)
  }
  const badges = [...labels.values()].map(({ anchors, lines, endpoint }) => {
    const label = document.createElement('span')
    label.textContent = lines.join('\n')
    const tip = tooltip({ direction: 'center', className: 'trace-snr', opacity: 1 })
      .setLatLng(anchors[0]).setContent(label).addTo(overlay)
    return { anchors, endpoint, tip }
  })
  const leaders = layerGroup().addTo(overlay)
  function placeBadges() {
    leaders.clearLayers()
    const placed: { x: number; y: number; width: number; height: number }[] = []
    for (const { anchors, endpoint, tip } of badges) {
      const element = tip.getElement()
      if (!element) continue
      const { offsetWidth: width, offsetHeight: height } = element
      const candidates = anchors.map((at) => {
        const pixel = map.latLngToLayerPoint(at)
        if (endpoint) pixel.y += Math.ceil(height / 2) + 12
        return pixel
      })
      const mid = candidates[0]
      // When the entire link is crowded, try the nearest free edge of a placed badge.
      const offsets = placed.flatMap((box) => {
        const dx = Math.ceil((width + box.width) / 2) + 5
        const dy = Math.ceil((height + box.height) / 2) + 5
        return [mid.add([box.x - mid.x + dx, 0]), mid.add([box.x - mid.x - dx, 0]),
          mid.add([0, box.y - mid.y + dy]), mid.add([0, box.y - mid.y - dy])]
      }).sort((a, b) => a.distanceTo(mid) - b.distanceTo(mid))
      const target = [...candidates, ...offsets].find(({ x, y }) => placed.every((box) =>
        Math.abs(x - box.x) >= (width + box.width) / 2 + 4 || Math.abs(y - box.y) >= (height + box.height) / 2 + 4))
      if (!target) continue
      const at = map.layerPointToLatLng(target)
      tip.setLatLng(at)
      if (!candidates.includes(target)) {
        polyline([anchors[0], at], { color: '#6047a6', weight: 2, interactive: false }).addTo(leaders)
      }
      placed.push({ x: target.x, y: target.y, width, height })
    }
  }
  placeBadges()
  map.on('zoomend resize', placeBadges)
  return () => map.off('zoomend resize', placeBadges)
}

function pathTooltipMaxWidth(width: number) {
  return Math.min(200, Math.max(Math.min(96, Math.floor(width * 0.6)), Math.floor(width * 0.34)))
}

function syncPathTooltipMaxWidth(viewport: HTMLDivElement) {
  if (viewport.clientWidth > 0) {
    viewport.style.setProperty('--path-tooltip-max', `${pathTooltipMaxWidth(viewport.clientWidth)}px`)
  }
}

function refreshPathTooltips(pins: readonly CircleMarker[]) {
  for (const pin of pins) pin.getTooltip()?.update()
}

function routeFitPadding(viewport: HTMLDivElement, width: number, height: number) {
  const maxAllowedWidth = pathTooltipMaxWidth(width)
  let widestTooltip = 0
  let tallestTooltip = 0
  for (const element of viewport.querySelectorAll<HTMLElement>('.path-hop-tooltip')) {
    widestTooltip = Math.max(widestTooltip, element.offsetWidth, Math.ceil(element.getBoundingClientRect().width))
    tallestTooltip = Math.max(tallestTooltip, element.offsetHeight, Math.ceil(element.getBoundingClientRect().height))
  }
  const effectiveWidth = widestTooltip || maxAllowedWidth
  const effectiveHeight = tallestTooltip || 28
  const maxPadX = Math.max(24, Math.floor(width * 0.42))
  const maxPadTop = Math.max(24, Math.floor(height * 0.42))
  const maxPadBottom = Math.max(24, Math.floor(height * 0.3))
  const padX = Math.min(maxPadX, Math.max(24, Math.ceil(effectiveWidth / 2) + 12))
  const padTop = Math.min(maxPadTop, Math.max(36, effectiveHeight + 16))
  const padBottom = Math.min(maxPadBottom, Math.max(24, Math.floor(height * 0.12)))
  return {
    paddingTopLeft: [padX, padTop] as [number, number],
    paddingBottomRight: [padX, padBottom] as [number, number],
  }
}

function applyMapFocus(
  map: LeafletMap,
  viewport: HTMLDivElement,
  target: Coordinates | readonly Coordinates[] | null,
  pathOnly: boolean,
  pathPins: readonly CircleMarker[],
): boolean {
  if (!target) return true
  const width = viewport.clientWidth
  const height = viewport.clientHeight
  if (width <= 0 || height <= 0) return false
  syncPathTooltipMaxWidth(viewport)
  map.invalidateSize({ pan: false })
  if ('lat' in target) {
    if (mapPosition(target)) map.setView(point(target), Math.max(map.getZoom(), 11), { animate: false })
    refreshPathTooltips(pathPins)
    return true
  }
  const bounds = latLngBounds(target.filter(mapPosition).map(point))
  if (bounds.isValid()) {
    map.fitBounds(bounds, pathOnly
      ? { animate: false, maxZoom: 16, ...routeFitPadding(viewport, width, height) }
      : { animate: false, maxZoom: 16, padding: [24, 24] })
  }
  refreshPathTooltips(pathPins)
  return true
}

export function MapCanvas<T extends Pin>({
  nodes, traceKeys, fitRequest, selectedKey, self, focus, picking, profile, layers, displayPath, pathOnly = false, onSelect, onPick, tileRetry, onTileProblem,
}: MapCanvasProps<T>) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<LeafletMap | null>(null)
  const tileLayerRef = useRef<TileLayer | null>(null)
  const pendingFocusRef = useRef<Coordinates | readonly Coordinates[] | null>(focus)
  const lastFit = useRef<number | undefined>(undefined)
  const pathOnlyRef = useRef(pathOnly)
  const pathPinsRef = useRef<CircleMarker[]>([])
  const focusedTraceKey = useRef<string | null>(null)

  useEffect(() => {
    if (!container.current) return
    const viewport = container.current
    syncPathTooltipMaxWidth(viewport)
    const limits = latLngBounds([-mercatorLatitude, -180], [mercatorLatitude, 180])
    const map = createMap(viewport, {
      center: [28, 0], zoom: 2, minZoom: mapMinZoom, maxZoom: mapMaxZoom,
      maxBounds: limits, maxBoundsViscosity: 1, scrollWheelZoom: false, trackResize: false,
    })
    mapRef.current = map
    lastFit.current = undefined
    control.scale({ imperial: false }).addTo(map)
    const observer = new ResizeObserver(() => {
      if (!viewport.clientWidth || !viewport.clientHeight) return
      syncPathTooltipMaxWidth(viewport)
      const target = pendingFocusRef.current
      if (target) {
        if (applyMapFocus(map, viewport, target, pathOnlyRef.current, pathPinsRef.current)) {
          pendingFocusRef.current = null
        }
      } else {
        map.invalidateSize({ animate: false })
        refreshPathTooltips(pathPinsRef.current)
      }
    })
    observer.observe(viewport)
    let wheelDelta = 0
    let lastWheelAt = 0
    function zoomWithWheel(event: WheelEvent) {
      if (!event.deltaY || !shouldHandleMapWheel(event.target, viewport)) return
      const elapsed = event.timeStamp - lastWheelAt
      const delta = normalizedWheelDelta(event.deltaY, event.deltaMode, viewport.clientHeight)
      if (elapsed > 250 || (wheelDelta && Math.sign(delta) !== Math.sign(wheelDelta))) wheelDelta = 0
      wheelDelta += delta
      lastWheelAt = event.timeStamp
      const currentZoom = map.getZoom()
      const next = consumeWheelZoom(currentZoom, wheelDelta)
      wheelDelta = next.remainingDelta
      event.preventDefault()
      if (next.zoom === currentZoom) return

      const pointer = map.mouseEventToContainerPoint(event)
      const projectedCenter = map.project(map.getCenter(), currentZoom)
      const size = map.getSize()
      const center = pointerAnchoredCenter(
        { x: projectedCenter.x, y: projectedCenter.y },
        { x: pointer.x, y: pointer.y },
        { x: size.x, y: size.y },
        currentZoom,
        next.zoom,
      )
      map.setView(map.unproject([center.x, center.y], next.zoom), next.zoom, { animate: false })
    }
    viewport.addEventListener('wheel', zoomWithWheel, { passive: false })
    return () => {
      viewport.removeEventListener('wheel', zoomWithWheel)
      observer.disconnect()
      map.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    pathOnlyRef.current = pathOnly
  }, [pathOnly])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !displayPath) {
      pathPinsRef.current = []
      return
    }
    if (container.current) syncPathTooltipMaxWidth(container.current)
    const overlay = layerGroup().addTo(map)
    const valid = displayPath.points.map((entry) => ({ ...entry, position: mapPosition(entry.position) ? entry.position : null }))
    for (const segment of mapSegments({ ...displayPath, points: valid })) {
      polyline(segment.map(point), { color: '#6047a6', weight: 4, interactive: false }).addTo(overlay)
    }
    const stopPlacement = displayPath.signal && drawTraceSignal(map, overlay, valid.map((entry) => entry.position), displayPath.signal)
    const pins = valid.flatMap(({ label, position }, index) => {
      if (!position) return []
      const pin = circleMarker(point(position), { radius: 6, color: '#6047a6', interactive: false }).addTo(overlay)
      if (pathOnly && label) {
        const tip = document.createElement('span')
        tip.textContent = displayPath.connect === false ? label : `${index + 1}. ${label}`
        pin.bindTooltip(tip, { permanent: true, direction: 'top', offset: [0, -8], className: 'path-hop-tooltip' })
      }
      return [pin]
    })
    pathPinsRef.current = pins
    return () => {
      stopPlacement?.()
      pathPinsRef.current = []
      for (const pin of pins) {
        const element = pin.getTooltip()?.getElement()
        pin.unbindTooltip()
        element?.remove()
      }
      overlay.clearLayers()
      overlay.remove()
    }
  }, [displayPath, pathOnly])

  useEffect(() => {
    // Trace contact refreshes can rebuild focus while a request is in flight.
    if (fitRequest !== undefined && lastFit.current === fitRequest) return
    lastFit.current = fitRequest
    pendingFocusRef.current = focus
    const map = mapRef.current
    const viewport = container.current
    if (!map || !viewport || !focus) return
    if (applyMapFocus(map, viewport, focus, pathOnlyRef.current, pathPinsRef.current)) {
      pendingFocusRef.current = null
    }
  }, [focus, fitRequest])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const tiles = tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      noWrap: true, maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin',
    })
    const results = new Map<HTMLElement, { coords: TileEvent['coords']; state: 'pending' | 'loaded' | 'failed' }>()
    const size = tiles.getTileSize()
    let frame: number | undefined
    const report = () => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        const zoom = map.getZoom()
        const { min, max } = map.getPixelBounds()
        if (!min || !max) return
        let loaded = false
        let failed = false
        for (const { coords, state } of results.values()) {
          const left = coords.x * size.x
          const top = coords.y * size.y
          // Leaflet retains tiles outside the current viewport when panning or zooming.
          if (coords.z !== zoom || left >= max.x || top >= max.y || left + size.x <= min.x || top + size.y <= min.y) continue
          if (state === 'pending') {
            onTileProblem(null)
            return
          }
          if (state === 'loaded') loaded = true
          else failed = true
        }
        onTileProblem(failed ? loaded ? 'partial' : 'unavailable' : null)
      })
    }
    function track(state: 'pending' | 'loaded' | 'failed') {
      return ({ tile, coords }: TileEvent) => {
        results.set(tile, { coords, state })
        report()
      }
    }
    function forget({ tile }: TileEvent) {
      results.delete(tile)
      report()
    }
    tiles.on('tileloadstart', track('pending')).on('tileload', track('loaded')).on('tileerror', track('failed'))
      .on('tileunload', forget).on('tileabort', forget)
    map.on('moveend resize', report)
    tiles.addTo(map)
    tileLayerRef.current = tiles
    return () => {
      map.off('moveend resize', report)
      tiles.remove()
      if (frame !== undefined) cancelAnimationFrame(frame)
      tileLayerRef.current = null
    }
  }, [onTileProblem])

  useEffect(() => {
    if (tileRetry) tileLayerRef.current?.redraw()
  }, [tileRetry])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !picking) return
    function pick(event: LeafletMouseEvent) {
      const { lat, lng: lon } = event.latlng.wrap()
      onPick({ lat, lon })
    }
    map.on('click', pick)
    return () => { map.off('click', pick) }
  }, [picking, onPick])

  useEffect(() => {
    const map = mapRef.current
    if (!map || pathOnly) return
    const overlay = layerGroup().addTo(map)
    const tracePins = new Map<Element, string>()
    function rememberFocus() {
      const active = document.activeElement
      focusedTraceKey.current = active ? tracePins.get(active) ?? null : null
      tracePins.clear()
    }
    function draw() {
      if (!map) return
      const bounds = map.getBounds().pad(0.15)
      const zoom = map.getZoom()
      const cells = new Map<string, { node: T; position: LatLngExpression }[]>()
      for (const node of nodes) {
        if (!mapPosition(node.position) || !bounds.contains(point(node.position))) continue
        const position = point(node.position)
        const pixel = map.project(position, zoom)
        const cell = zoom >= 17 ? node.publicKey : `${Math.floor(pixel.x / 44)}:${Math.floor(pixel.y / 44)}`
        const group = cells.get(cell) ?? []
        group.push({ node, position })
        cells.set(cell, group)
      }
      if (tracePins.size) rememberFocus()
      overlay.clearLayers()
      const restoreKey = focusedTraceKey.current
      focusedTraceKey.current = null
      for (const group of cells.values()) {
        if (group.length === 1) {
          const [{ node, position }] = group
          const hops = traceKeys?.flatMap((key, i) => key === node.publicKey ? [i + 1] : [])
          const size = traceKeys ? 22 : 16
          const selected = node.publicKey === selectedKey
          const pin = marker(position, {
            title: node.name,
            icon: hops?.length
              ? divIcon({ className: 'trace-pin', html: hops.join('·'), iconSize: [hops.length > 1 ? 46 : 26, 26] })
              : divIcon({ className: `node-pin node-role-${node.role}${selected ? ' node-pin--selected' : ''}`, iconSize: [size, size] }),
          }).on('click', () => {
            if (picking && mapPosition(node.position)) onPick(node.position)
            else onSelect(node)
          }).addTo(overlay)
          if (selected || traceKeys) {
            const label = document.createElement('span')
            label.textContent = node.name
            pin.bindTooltip(label, { permanent: selected, direction: 'right', offset: [8, 0], className: 'map-pin-label' })
          }
          const element = pin.getElement()
          if (traceKeys && element) {
            tracePins.set(element, node.publicKey)
            element.setAttribute('aria-label', node.name)
            element.addEventListener('keydown', (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              if (!event.repeat) onSelect(node)
            })
            if (node.publicKey === restoreKey) element.focus({ preventScroll: true })
          }
        } else {
          const bounds = latLngBounds(group.map(({ position }) => position))
          marker(bounds.getCenter(), {
            title: `Zoom to ${group.length} nodes`,
            icon: divIcon({ className: 'node-cluster', html: String(group.length), iconSize: [38, 38] }),
          }).on('click', () => map.fitBounds(bounds, { maxZoom: 17, padding: [24, 24] })).addTo(overlay)
        }
      }
      if (mapPosition(self)) {
        marker(point(self), {
          title: 'My location',
          interactive: false,
          keyboard: false,
          icon: divIcon({ className: 'self-pin', iconSize: [18, 18] }),
        }).addTo(overlay)
      }
    }
    draw()
    map.on('moveend', draw)
    return () => {
      map.off('moveend', draw)
      rememberFocus()
      overlay.remove()
    }
  }, [nodes, traceKeys, selectedKey, self, pathOnly, onSelect, picking, onPick])

  useEffect(() => {
    const map = mapRef.current
    if (!map || pathOnly) return
    const overlay = layerGroup().addTo(map)
    if (profile) {
      const segments: [number, number][][] = []
      let segment: [number, number][] = []
      for (const position of profile.positions) {
        if (segment.length && Math.abs(segment.at(-1)![1] - position.lon) > 180) {
          segments.push(segment)
          segment = []
        }
        segment.push(point(position))
      }
      segments.push(segment)
      polyline(segments, { color: profile.clear ? '#087962' : '#ad4d28', interactive: false }).addTo(overlay)
    }
    for (const layer of layers) {
      if (!layer.visible) continue
      circleMarker(point(layer.request.origin), {
        radius: 6, color: '#3351a2', fillOpacity: 0.8, interactive: false,
      }).addTo(overlay)
      for (const { position, clear } of coverageSamples(layer)) {
        const color = clear ? '#087962' : '#ad4d28'
        circleMarker(point(position), { radius: 4, color, fillOpacity: 0.82, weight: 1, interactive: false })
          .addTo(overlay)
      }
    }
    return () => { overlay.remove() }
  }, [profile, layers, pathOnly])

  return (
    <div
      ref={container}
      className="node-map"
      data-picking={picking || undefined}
      role="region"
      aria-label={traceKeys ? 'Trace repeater map' : 'Node and terrain map'}
    />
  )
}
