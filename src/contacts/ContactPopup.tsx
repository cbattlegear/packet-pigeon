import { useId, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'

export function ContactPopup({ label, icon, buttonRef, menu = true, children }:
  { label: string; icon?: 'add' | 'dots'; buttonRef?: Ref<HTMLButtonElement>; menu?: boolean; children: ReactNode }) {
  const id = useId()
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  return <>
    <button type="button" className={`contact-tool${icon ? ` contact-tool--${icon}` : ''}`} ref={buttonRef}
      aria-label={label} title={icon ? label : undefined} aria-controls={id} aria-expanded={open}
      aria-haspopup={menu ? 'menu' : undefined} onClick={(event) => {
        const panel = popup.current
        if (!panel) return
        if (panel.matches(':popover-open')) { panel.hidePopover(); return }
        const trigger = event.currentTarget
        const bounds = trigger.getBoundingClientRect()
        panel.showPopover({ source: trigger })
        const size = panel.getBoundingClientRect()
        panel.style.left = `${Math.max(8, Math.min(bounds.right - size.width, window.innerWidth - size.width - 8))}px`
        panel.style.top = `${Math.max(8, Math.min(bounds.bottom + 4, window.innerHeight - size.height - 8))}px`
        panel.querySelector<HTMLElement>(menu ? '[role="menuitem"]:not(:disabled)' : 'select')?.focus({ preventScroll: true })
      }}>{icon ? <span aria-hidden="true" /> : label}</button>
    <div id={id} ref={popup} className="contact-popup" popover="auto" role={menu ? 'menu' : 'group'} aria-label={label}
      onToggle={(event) => setOpen(event.currentTarget.matches(':popover-open'))}
      onClick={(event) => {
        if (menu && (event.target as HTMLElement).closest('[role="menuitem"]')) event.currentTarget.hidePopover()
      }}
      onKeyDown={(event) => {
        if (menu && event.key === 'Tab') { event.currentTarget.hidePopover(); return }
        if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
        if (!items.length) return
        event.preventDefault()
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        items[next].focus()
      }}>{children}</div>
  </>
}
