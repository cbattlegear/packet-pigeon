import type { ReactNode } from 'react'
import { OfflineStatus } from './offline/OfflineStatus.tsx'
import { primarySections, secondarySections } from './workspace-navigation.ts'
import type { Section } from './workspace-navigation.ts'

function WorkspaceMenu({ name, label, children, current = false }: {
  name: string
  label: ReactNode
  children: ReactNode
  current?: boolean
}) {
  return <details className="workspace-menu" name="workspace-menu" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
  }} onKeyDown={(event) => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.stopPropagation()
      event.currentTarget.open = false
      event.currentTarget.querySelector('summary')?.focus()
    }
  }} onClick={(event) => {
    if (!(event.target as Element).closest('a, button:not(:disabled)')) return
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary')?.focus({ preventScroll: true })
  }}>
    <summary aria-label={name} data-current={current || undefined}>{label}</summary>
    <div className="workspace-menu-items">{children}</div>
  </details>
}

export function WorkspaceHeader({ section, connection, deviceLabel, connected, controls, onSelectSection, unread = 0,
  alertsEnabled, onNotifications, capturing }: {
  unread?: number
  alertsEnabled?: boolean
  onNotifications?: () => void
  capturing?: boolean
  section: Section
  connection: string
  deviceLabel: string
  connected: boolean
  controls: ReactNode
  onSelectSection?: (section: Section) => void
}) {
  const link = (destination: Section) => <a key={destination} href={`#${destination.toLowerCase()}`}
    onClick={() => onSelectSection?.(destination)}
    aria-current={section === destination ? 'page' : undefined}>{destination === 'Tools' ? 'Terrain & coverage' : destination}</a>
  return <header className="app-header">
    <a href="#chats" className="brand" onClick={() => onSelectSection?.('Chats')}>Packet Pigeon</a>
    <nav className="workspace-nav" aria-label="Main navigation">
      {primarySections.map(link)}
      <WorkspaceMenu name="More" label={<>More {capturing && <span className="status-dot status-dot--connected" title="Packet capture active" />}<span className="menu-chevron" aria-hidden="true" /></>}
        current={secondarySections.some((item) => item === section)}>
        {capturing && <p role="status">Packet capture active</p>}
        {secondarySections.map(link)}
      </WorkspaceMenu>
    </nav>
    <div className="connection-area">
      <span className="visually-hidden" role="status">{connection}</span>
      <button className="alert-bell" type="button" onClick={onNotifications}
        aria-label={`Notifications, message alerts ${alertsEnabled ? 'on' : 'off'}, ${unread} unread`}
        title={`Notification settings · Message alerts ${alertsEnabled ? 'on' : 'off'}`}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M5 10a7 7 0 0 1 14 0v4l2 4H3l2-4zM10 21h4" />
          {!alertsEnabled && <path d="M2 2l20 20" />}
        </svg>
        {unread > 0 && <span>{unread > 99 ? '99+' : unread}</span>}
      </button>
      <WorkspaceMenu name="Radio connection" label={<>
        <span className={`status-dot${connected ? ' status-dot--connected' : ''}`} aria-hidden="true" />
        <span className="radio-summary">{deviceLabel}</span>
        <span className="menu-chevron" aria-hidden="true" />
      </>}>
        {controls}
      </WorkspaceMenu>
    </div>
    <div className="header-notice"><OfflineStatus quiet /></div>
  </header>
}
