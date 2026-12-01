import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterTerminalOutput, parseTerminalLine, terminalCompletions, terminalHelp } from './node-terminal.ts'
import { roomCliCommand } from '../radio/remote-nodes.ts'

const catalog = [{ command: 'get name', description: 'Read name' },
  { command: 'get role', description: 'Read role' }, { command: 'ver', description: 'Read firmware' }]

test('pipes belong to the client and can compose case, inversion and line numbers', () => {
  const { command, filters } = parseTerminalLine('get name | grep -in "relay|room" | grep -v skip')
  assert.equal(command, 'get name')
  assert.equal(filterTerminalOutput('Relay|Room\r\nother\r\nrelay|room skip', filters), '1:Relay|Room')
  assert.equal(parseTerminalLine("room.post It's online | grep ok").command, "room.post It's online")
  assert.equal(filterTerminalOutput('-name\nother', parseTerminalLine('help | grep -- -name').filters), '-name')
  for (const invalid of ['get name |', 'get name | clear', 'help | grep -x text', 'help | grep "open']) {
    assert.throws(() => parseTerminalLine(invalid))
  }
})

test('help, manuals, and completion use only the node command catalog and local tools', () => {
  assert.match(terminalHelp(catalog), /LOCAL[\s\S]*?grep[\s\S]*?NODE[\s\S]*?get name/)
  assert.match(terminalHelp(catalog, 'get name', true), /USAGE\n  get name/)
  assert.match(terminalHelp(catalog, 'grep', true), /OPTIONS\n  -i/)
  assert.throws(() => terminalHelp(catalog, 'reboot', true))
  assert.deepEqual(terminalCompletions('get ', catalog), ['get name', 'get role'])
  assert.deepEqual(terminalCompletions('man gr', catalog), ['man grep'])
  assert.deepEqual(terminalCompletions('help | gr', catalog), ['help | grep'])
})

test('room commands validate text and permissions and require confirmation for writes', () => {
  assert.equal(roomCliCommand('get allow.read.only').confirm, false)
  assert.equal(roomCliCommand('set allow.read.only on').confirm, true)
  assert.equal(roomCliCommand('set name West Room').command, 'set name West Room')
  const key = 'A1'.repeat(32)
  assert.equal(roomCliCommand(`setperm ${key} 3`).command, `setperm ${key.toLowerCase()} 3`)
  for (const invalid of ['help', 'get private.key', 'set password secret', `setperm ${key} 4`, 'room.post ' + 'x'.repeat(155)]) {
    assert.throws(() => roomCliCommand(invalid))
  }
})
