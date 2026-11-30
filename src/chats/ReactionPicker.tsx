import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isReactionEmoji } from '../radio/reactions.ts'

const quick = [
  ['👍', 'Thumbs up'], ['❤️', 'Heart'], ['😂', 'Laugh'], ['🎉', 'Celebrate'], ['👏', 'Clap'], ['🔥', 'Fire'],
] as const

function restoreTriggerFocus(trigger: HTMLElement) {
  if (!trigger.isConnected) return
  const target = trigger instanceof HTMLButtonElement && trigger.disabled
    ? trigger.closest<HTMLElement>('[data-receipt-id]') : trigger
  target?.focus({ preventScroll: true })
}

export function ReactionIcon() {
  return <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor"
    strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M22 11v1a10 10 0 1 1-9-10" />
    <path d="M8 14s1.5 2 4 2 4-2 4-2" />
    <line x1="9" x2="9.01" y1="9" y2="9" />
    <line x1="15" x2="15.01" y1="9" y2="9" />
    <path d="M16 5h6" />
    <path d="M19 2v6" />
  </svg>
}

export function ReactionControls({ onSend, onSent, disabled, disabledReason, error }: {
  onSend: (emoji: string) => Promise<boolean>
  onSent: () => void
  disabled: boolean
  disabledReason: string
  error: string | null
}) {
  const noteId = useId()
  const [emoji, setEmoji] = useState('')
  const [sending, setSending] = useState(false)
  const [attempted, setAttempted] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const candidate = emoji.trim()
  const valid = isReactionEmoji(candidate)
  const invalid = emoji.length > 0 && !valid
  const sendError = attempted ? localError ?? error : null
  const note = invalid ? 'Enter one emoji.' : sendError ?? (disabled && !sending ? disabledReason : null)
  const isAlert = invalid || Boolean(sendError)

  async function send(value: string) {
    setSending(true)
    setAttempted(true)
    setLocalError(null)
    try {
      if (await onSend(value)) onSent()
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Could not send reaction.')
    } finally {
      setSending(false)
    }
  }

  return <div className="chat-reaction-controls">
    <div className="chat-reaction-quick" role="group" aria-label="Quick reactions" onKeyDown={(event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
      const current = buttons.indexOf(event.target as HTMLButtonElement)
      if (current < 0) return
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
      buttons[next]?.focus({ preventScroll: true })
    }}>
      {quick.map(([value, name]) => <button key={name} type="button" title={name} aria-label={`React with ${name}`}
        disabled={disabled || sending} onClick={() => void send(value)}>{value}</button>)}
    </div>
    <form className="chat-reaction-custom" onSubmit={(event) => {
      event.preventDefault()
      if (!disabled && !sending && valid) void send(candidate)
    }}>
      <input type="text" aria-label="Custom emoji" placeholder="Custom emoji…" value={emoji}
        disabled={disabled || sending} aria-invalid={invalid || undefined}
        aria-describedby={note ? noteId : undefined}
        onChange={(event) => {
          setEmoji(event.currentTarget.value)
          if (attempted) {
            setAttempted(false)
            setLocalError(null)
          }
        }} />
      <button type="submit" className="chat-reaction-send" aria-label="Send reaction"
        disabled={disabled || sending || !valid}>Send</button>
    </form>
    {note && <p id={noteId}
      className={isAlert ? 'chat-reaction-note chat-reaction-note--error' : 'chat-reaction-note'}
      role={isAlert ? 'alert' : 'status'}>{note}</p>}
  </div>
}

export function ReactionPicker({ trigger, onSend, onClose, disabled, disabledReason, error }: {
  trigger: HTMLElement
  onSend: (emoji: string) => Promise<boolean>
  onClose: () => void
  disabled: boolean
  disabledReason: string
  error: string | null
}) {
  const popover = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = popover.current
    if (!element) return
    const place = () => {
      const bounds = element.getBoundingClientRect()
      const anchor = trigger.getBoundingClientRect()
      const padX = Math.min(8, Math.max(0, Math.floor((window.innerWidth - bounds.width) / 2)))
      const padY = Math.min(8, Math.max(0, Math.floor((window.innerHeight - bounds.height) / 2)))
      const outgoing = Boolean(trigger.closest('.chat-message--outgoing'))
      const x = outgoing ? anchor.right - bounds.width : anchor.left
      let y = anchor.bottom + 4
      if (y + bounds.height > window.innerHeight - padY && anchor.top - bounds.height - 4 >= padY) {
        y = anchor.top - bounds.height - 4
      }
      element.style.left = `${Math.max(padX, Math.min(x, window.innerWidth - bounds.width - padX))}px`
      element.style.top = `${Math.max(padY, Math.min(y, window.innerHeight - bounds.height - padY))}px`
    }
    place()
    const initial = element.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? element
    initial.focus({ preventScroll: true })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null
    observer?.observe(element)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [trigger])

  useEffect(() => {
    const element = popover.current
    if (disabled && element && !element.contains(document.activeElement)) {
      element.focus({ preventScroll: true })
    }
  }, [disabled])

  useEffect(() => {
    function dismiss(event: PointerEvent) {
      const target = event.target as Node | null
      if (!target || trigger.contains(target)) return
      if (!popover.current?.contains(target)) onClose()
    }
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        restoreTriggerFocus(trigger)
        onClose()
      }
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', keydown)
    }
  }, [trigger, onClose])

  return createPortal(
    <div ref={popover} className="chat-reaction-popover" role="dialog" aria-label="Add reaction" tabIndex={-1}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null
        if (next && !event.currentTarget.contains(next) && next !== trigger) onClose()
      }}>
      <ReactionControls onSend={onSend} disabled={disabled} disabledReason={disabledReason} error={error}
        onSent={() => {
          restoreTriggerFocus(trigger)
          onClose()
        }} />
    </div>,
    document.body,
  )
}

