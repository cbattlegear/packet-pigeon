import { useEffect, useState } from 'react'
import type { MessageSync } from '../integration/message-sync.ts'
import type { RepeaterCliReceipt } from '../radio/repeater-cli.ts'
import type { GrepFilter } from './node-terminal.ts'

export type TerminalInvocation = { line: string; filters: readonly GrepFilter[]; enteredAt: number }

export type NodeCliEntry = {
  command: string
  description: string
  tag: string
  route: RepeaterCliReceipt['route'] | null
  startedAt: number
  deadline: number
  reply: { text: string; syncedAt: number } | null
  unconfirmed: boolean
  invocation?: TerminalInvocation
}

export function useNodeCliReplies(messageSync: Pick<MessageSync, 'subscribeToSavedReceipts'>, radioKey: string, nodeKey: string) {
  const [history, setHistory] = useState<NodeCliEntry[]>([])
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => messageSync.subscribeToSavedReceipts((key, message) => {
    const receipt = message.receipt
    if (key !== radioKey || receipt?.kind !== 'direct-text' || receipt.textType !== 1 ||
      receipt.senderKeyPrefix !== nodeKey.slice(0, 12) || receipt.text[2] !== '|') return
    const tag = receipt.text.slice(0, 2)
    const syncedAt = Date.now()
    setHistory((current) => current.some((item) => item.tag === tag && item.reply === null)
      ? current.map((item) => item.tag === tag && item.reply === null
        ? { ...item, reply: { text: receipt.text.slice(3).trimStart(), syncedAt } } : item)
      : current)
  }), [messageSync, radioKey, nodeKey])

  useEffect(() => {
    const next = history.reduce((earliest, item) =>
      item.reply === null && item.deadline > now ? Math.min(earliest, item.deadline) : earliest, Infinity)
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, next - Date.now()))
    return () => clearTimeout(timer)
  }, [history, now])

  function record(entry: Omit<NodeCliEntry, 'reply' | 'startedAt'>) {
    const startedAt = Date.now()
    setNow(startedAt)
    setHistory((items) => [...items.slice(-99), { ...entry, startedAt, reply: null }])
  }

  return { history, now, record, clearHistory: () => setHistory([]) }
}
