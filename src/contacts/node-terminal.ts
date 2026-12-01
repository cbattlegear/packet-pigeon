export type CommandHelp = { command: string; description: string; usage?: string; warning?: string }

const localCommands: readonly CommandHelp[] = [
  { command: 'help', description: 'List commands available on this node', usage: 'help [command]' },
  { command: 'man', description: 'Read a command manual', usage: 'man <command>' },
  { command: 'grep', description: 'Filter piped output by literal text', usage: 'command | grep [-i] [-v] [-n] [-F] [--] <text>' },
  { command: 'history', description: 'List commands entered in this session' },
  { command: 'clear', description: 'Clear the terminal display' },
]

export function terminalHelp(commands: readonly CommandHelp[], topic?: string, manual = false) {
  const catalog = [...localCommands, ...commands]
  if (!topic) {
    if (manual) throw new Error('Usage: man <command>')
    const rows = (items: readonly CommandHelp[]) => items.map(({ command, description }) => `  ${command.padEnd(25)} ${description}`).join('\n')
    return `LOCAL\n${rows(localCommands)}\n\nNODE\n${rows(commands)}`
  }
  const exact = catalog.find((item) => item.command === topic)
  if (exact) {
    return `NAME\n  ${exact.command} — ${exact.description}\n\nUSAGE\n  ${exact.usage ?? exact.command}` +
      (exact.warning ? `\n\nNOTES\n  ${exact.warning}` : '') +
      (exact.command === 'grep' ? '\n\nOPTIONS\n  -i  Ignore case\n  -v  Invert the match\n  -n  Show line numbers\n  -F  Match literal text (default)\n  --  End options\n\nEXAMPLE\n  help | grep -i "firmware version"' : '')
  }
  const family = catalog.filter((item) => item.command.startsWith(`${topic} `))
  if (family.length) return family.map(({ command, usage, description }) => `${usage ?? command} — ${description}`).join('\n')
  throw new Error('No manual for that command. Type help for available commands.')
}

export type GrepFilter = { text: string; ignoreCase: boolean; invert: boolean; lineNumbers: boolean }

function grep(stage: string): GrepFilter {
  const tokens = stage.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []
  if (tokens.shift() !== 'grep') throw new Error('Only grep is supported after a pipe.')
  const options = new Set<string>()
  while (tokens[0]?.startsWith('-') && tokens[0] !== '-') {
    const option = tokens.shift()!
    if (option === '--') break
    if (!/^-[ivnF]+$/.test(option)) throw new Error('Supported grep options are -i, -v, -n, and -F.')
    for (const letter of option.slice(1)) options.add(letter)
  }
  if (tokens.length !== 1) throw new Error('Usage: command | grep [-ivnF] <text>. Quote text containing spaces.')
  const text = tokens[0].replace(/"([^"]*)"|'([^']*)'/g, (_match, double, single) => double ?? single)
  return { text: options.has('i') ? text.toLowerCase() : text,
    ignoreCase: options.has('i'), invert: options.has('v'), lineNumbers: options.has('n') }
}

export function parseTerminalLine(line: string) {
  const stages: string[] = []
  let start = 0
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (quote) {
      if (quote === char) quote = ''
    } else if ((char === '"' || char === "'") && (i === start || /\s/.test(line[i - 1]))) {
      quote = char
    } else if (char === '|') {
      stages.push(line.slice(start, i).trim())
      start = i + 1
    }
  }
  if (quote) throw new Error('Close the quote before running the command.')
  stages.push(line.slice(start).trim())
  if (stages.some((stage) => !stage)) throw new Error('Enter a command on each side of the pipe.')
  const [command, ...filters] = stages
  return { command, filters: filters.map(grep) }
}

export function filterTerminalOutput(output: string, filters: readonly GrepFilter[]) {
  return filters.reduce((text, filter) => text ? text.split(/\r?\n/).flatMap((line, index) => {
    const matches = (filter.ignoreCase ? line.toLowerCase() : line).includes(filter.text)
    return matches !== filter.invert ? [filter.lineNumbers ? `${index + 1}:${line}` : line] : []
  }).join('\n') : '', output)
}

export function terminalCompletions(text: string, commands: readonly CommandHelp[]) {
  if (text.includes('|')) {
    const start = text.lastIndexOf('|') + 1
    const fragment = text.slice(start).trimStart()
    return 'grep'.startsWith(fragment) ? [`${text.slice(0, start)} grep`] : []
  }
  const topic = /^(man|help) +/.exec(text)?.[0] ?? ''
  const prefix = text.slice(topic.length)
  return [...localCommands, ...commands].map(({ command }) => `${topic}${command}`)
    .filter((candidate) => candidate.slice(topic.length).startsWith(prefix))
}
