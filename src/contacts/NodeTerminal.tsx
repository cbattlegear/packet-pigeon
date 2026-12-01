import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { filterTerminalOutput, parseTerminalLine, terminalCompletions, terminalHelp } from './node-terminal.ts'
import type { CommandHelp } from './node-terminal.ts'
import type { NodeCliEntry, TerminalInvocation } from './use-node-cli-replies.ts'


type Props = {
  active: boolean
  name: string
  commands: readonly CommandHelp[]
  history: readonly NodeCliEntry[]
  now: number
  ready: boolean
  pending: boolean
  onCommand: (command: string, invocation: TerminalInvocation) => void
}

export function NodeTerminal({ active, name, commands, history, now, ready, pending, onCommand }: Props) {
  const [line, setLine] = useState('')
  const [local, setLocal] = useState<{ line: string; output: string; enteredAt: number }[]>([])
  const [cleared, setCleared] = useState<ReadonlySet<string>>(() => new Set())
  const [completions, setCompletions] = useState<string[]>([])
  const entries = useRef<string[]>([])
  const navigation = useRef({ index: 0, draft: '' })
  const prompt = useRef<HTMLInputElement>(null)
  const output = useRef<HTMLDivElement>(null)
  const following = useRef(true)

  useEffect(() => {
    if (active) prompt.current?.focus({ preventScroll: true })
  }, [active])

  useEffect(() => {
    const transcript = output.current
    if (active && transcript && following.current) {
      transcript.scrollTop = transcript.scrollHeight
    }
  }, [active, history, local])

  function clear() {
    setLocal([])
    setCleared(new Set(history.map((item) => item.tag)))
    setCompletions([])
  }

  function append(line: string, output: string, enteredAt: number) {
    setLocal((items) => [...items.slice(-59), { line, output, enteredAt }])
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = line.trim()
    if (!text) return
    setLine('')
    setCompletions([])
    const enteredAt = Date.now()
    try {
      const { command, filters } = parseTerminalLine(text)
      const [word, ...args] = command.split(/ +/)
      const topic = args.join(' ').replace(/^(['"])(.*)\1$/, '$2')
      const invocation = { line: text, enteredAt, filters }
      let result: string | undefined
      switch (word === 'clear' && topic ? command : word) {
        case 'help':
        case 'man': result = terminalHelp(commands, topic, word === 'man'); break
        case 'grep': throw new Error('Pipe a command into grep, for example help | grep name.')
        case 'history':
          if (topic) throw new Error('Usage: history')
          result = entries.current.map((value, index) => `${index + 1}  ${value}`).join('\n'); break
        case 'clear':
          if (filters.length) throw new Error('Usage: clear')
          clear(); break
        default:
          if (/\b(?:password|private\.key|secret)\b/i.test(command.split(/ +/, 3).join(' '))) {
            throw new Error('Use Admin tools for credentials.')
          }
          if (!ready) throw new Error('Connect and wait for the current radio action to finish.')
          onCommand(command, invocation)
      }
      if (result !== undefined) append(text, filterTerminalOutput(result, filters) || (filters.length ? '(no matches)' : ''), enteredAt)
      if (entries.current.at(-1) !== text) entries.current = [...entries.current.slice(-99), text]
    } catch (reason) {
      append('', reason instanceof Error ? reason.message : 'Could not run the command.', enteredAt)
    }
    navigation.current = { index: entries.current.length, draft: '' }
    following.current = true
  }

  function onPromptKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'l') {
      event.preventDefault()
      clear()
    } else if (event.key === 'Escape') setCompletions([])
    else if (event.ctrlKey && event.key.toLowerCase() === 'c' && line && !window.getSelection()?.toString() &&
      event.currentTarget.selectionStart === event.currentTarget.selectionEnd) {
      event.preventDefault()
      setLine('')
      setCompletions([])
      navigation.current = { index: entries.current.length, draft: '' }
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (!entries.current.length) return
      event.preventDefault()
      const state = navigation.current
      if (state.index === entries.current.length) state.draft = line
      state.index = Math.min(entries.current.length, Math.max(0, state.index + (event.key === 'ArrowUp' ? -1 : 1)))
      setLine(entries.current[state.index] ?? state.draft)
      setCompletions([])
    } else if (event.key === 'Tab' && !event.shiftKey && line.trim() && event.currentTarget.selectionEnd === line.length) {
      const candidates = terminalCompletions(line, commands)
      if (!candidates.length || (candidates.length === 1 && candidates[0] === line)) return
      if (candidates.length > 1 && completions.length) { setCompletions([]); return }
      event.preventDefault()
      let prefix = candidates[0]
      while (!candidates.every((candidate) => candidate.startsWith(prefix))) prefix = prefix.slice(0, -1)
      if (prefix.length > line.length || candidates.length === 1) setLine(prefix)
      setCompletions(candidates.length > 1 ? candidates : [])
    }
  }

  if (!active) return null

  const transcript: { key: string; line: string; enteredAt: number; output: string; status?: string; waiting?: string }[] = [
    ...local.map((item, index) => ({ key: `local:${index}:${item.enteredAt}`, ...item })),
    ...history.filter((item) => !cleared.has(item.tag)).map((item) => ({
      key: item.tag,
      line: item.invocation?.line ?? item.command,
      enteredAt: item.invocation?.enteredAt ?? item.startedAt,
      output: item.reply ? filterTerminalOutput(item.reply.text, item.invocation?.filters ?? []) ||
        (item.invocation?.filters.length ? '(no matches)' : '(empty reply)') : '',
      status: item.unconfirmed ? 'Send unconfirmed' : `Accepted by radio (${item.route})`,
      waiting: item.reply === null ? now >= item.deadline ? 'No reply yet. A late reply may still arrive.' : 'Waiting for reply…' : '',
    })),
  ].sort((a, b) => a.enteredAt - b.enteredAt)

  return <div className="node-terminal">
    <div className="node-terminal-output" aria-label="Terminal output" role="log" tabIndex={0} ref={output}
      onScroll={(event) => {
        const transcript = event.currentTarget
        following.current = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40
      }}>
      {!transcript.length && <p>Type <kbd>help</kbd> for commands.</p>}
      {transcript.map((entry) => <div className="node-terminal-entry" key={entry.key}>
        {entry.line && <div className="node-terminal-echo"><span aria-hidden="true">{name} ›</span> {entry.line}</div>}
        {entry.status && <div className="node-terminal-status">{entry.status}{entry.waiting && ` · ${entry.waiting}`}</div>}
        {entry.output && <pre>{entry.output}</pre>}
      </div>)}
      {pending && <p>Sending…</p>}
    </div>
    {completions.length > 0 && <p className="node-terminal-completions" role="status">{completions.join('  ·  ')}</p>}
    <form className="node-terminal-prompt" onSubmit={submit}>
      <span aria-hidden="true">{name} ›</span>
      <input ref={prompt} aria-label="CLI command" value={line} onKeyDown={onPromptKey} onChange={(event) => {
        setLine(event.currentTarget.value)
        setCompletions([])
        navigation.current = { index: entries.current.length, draft: '' }
      }} autoComplete="off" spellCheck={false} autoCapitalize="off" maxLength={512} />
      <button type="submit" disabled={!line.trim()}>Run</button>
    </form>
  </div>
}
