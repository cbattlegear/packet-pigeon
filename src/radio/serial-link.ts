import { CompanionError, Response } from './protocol.ts'
import { encodeCommand, SerialFrameDecoder } from './web-serial.ts'
import type { CompanionTransport } from './transport.ts'

export interface CompanionLinkPort extends EventTarget {
  readonly readable: ReadableStream<Uint8Array> | null
  readonly writable: WritableStream<Uint8Array> | null
  close(): Promise<void>
}

interface PendingCommand {
  receive(frame: Uint8Array): void
  reject(error: CompanionError): void
  matchesPush?: (frame: Uint8Array) => boolean
  onChunk?: (hasPartialFrame: boolean) => void
}

export interface SerialRequestOptions {
  readonly initialTimeoutMs?: number
  readonly timeoutMs?: number
  readonly partialFrameIdleMs?: number
  readonly nonFatalFailure?: boolean
}

export interface SerialLinkOptions {
  readonly now?: () => number
  readonly sleepOvershootMs?: number
  readonly onSleepWake?: (now: number) => void
}

const defaultSleepOvershootMs = 10_000

export class SerialLink {
  private readonly port: CompanionLinkPort
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>
  private onPush: (frame: Uint8Array) => void
  private onError: (error: CompanionError) => void
  private readonly reading: Promise<void>
  private readonly timeoutMs: number
  private readonly transport: CompanionTransport
  private readonly decoder: SerialFrameDecoder | null
  private readonly now: () => number
  private readonly sleepOvershootMs: number
  private readonly onSleepWake?: (now: number) => void
  private pending?: PendingCommand
  private decoderGeneration = 0
  private halted = false
  private closed = false
  private writing = false
  private closing?: Promise<void>

  constructor(
    port: CompanionLinkPort,
    timeoutMs: number,
    onPush: (frame: Uint8Array) => void,
    onError: (error: CompanionError) => void,
    transport: CompanionTransport = 'usb',
    options: SerialLinkOptions = {},
  ) {
    if (!port.readable || !port.writable) {
      throw new CompanionError('open-failed', 'The radio connection did not expose both streams.')
    }
    this.port = port
    this.onPush = onPush
    this.onError = onError
    this.timeoutMs = timeoutMs
    this.transport = transport
    this.decoder = transport === 'bluetooth' ? null : new SerialFrameDecoder()
    this.now = options.now ?? Date.now
    this.sleepOvershootMs = options.sleepOvershootMs ?? defaultSleepOvershootMs
    this.onSleepWake = options.onSleepWake
    this.writer = port.writable.getWriter()
    try {
      this.reader = port.readable.getReader()
    } catch (error) {
      this.writer.releaseLock()
      throw error
    }
    port.addEventListener('disconnect', this.onDisconnect)
    this.reading = this.read()
  }

  get canReuse() {
    return this.transport === 'usb' && !this.closed && !this.closing && !this.writing
  }

  canRetain(code: CompanionError['code']) {
    return this.transport === 'usb' && !this.closed && !this.closing && (code === 'protocol' || !this.writing)
  }

  halt() {
    if (this.closed) return
    this.halted = true
    this.pending?.reject(new CompanionError('disconnected', 'The radio connection was reset.'))
  }

  abort(error: CompanionError) {
    this.fail(error)
  }

  reset(
    onPush?: (frame: Uint8Array) => void,
    onError?: (error: CompanionError) => void,
  ) {
    if (!this.canReuse) {
      throw new CompanionError('disconnected', 'The radio connection cannot be reused.')
    }
    this.pending = undefined
    this.resetDecoder()
    if (onPush) this.onPush = onPush
    if (onError) this.onError = onError
    this.halted = false
  }

  private resetDecoder() {
    this.decoderGeneration++
    this.decoder?.reset()
  }

  private readonly onDisconnect = () => {
    this.failStream(new CompanionError('disconnected', 'The radio disconnected.'))
  }

  private fail(error: CompanionError) {
    if (this.halted || this.closed) return
    this.halted = true
    this.pending?.reject(error)
    this.onError(error)
  }

  private failStream(error: CompanionError) {
    if (this.closed) return
    const alreadyHalted = this.halted
    this.closed = true
    this.halted = true
    this.pending?.reject(error)
    if (!alreadyHalted) this.onError(error)
  }

  private async read() {
    try {
      while (!this.closed) {
        const { done, value } = await this.reader.read()
        if (done) {
          this.onDisconnect()
          return
        }
        const generation = this.decoderGeneration
        for (const frame of this.decoder ? this.decoder.read(value) : value.length ? [value] : []) {
          if (this.closed) return
          if (this.halted || this.decoderGeneration !== generation) break
          if (frame[0] >= 0x80) {
            const pending = this.pending
            if (pending?.matchesPush?.(frame)) pending.receive(frame)
            if (this.closed) return
            if (this.halted || this.decoderGeneration !== generation) break
            this.onPush(frame)
          } else this.pending?.receive(frame)
        }
        if (!this.closed && !this.halted && this.decoder) {
          this.pending?.onChunk?.(this.decoder.hasPartialFrame)
        }
      }
    } catch (error) {
      this.failStream(new CompanionError('serial-io', 'Could not read from the radio.', { cause: error }))
    } finally {
      this.reader.releaseLock()
    }
  }

  request<T>(
    command: Uint8Array,
    receive: (frame: Uint8Array) => { value: T } | undefined,
    matchesPushOrOptions?: ((frame: Uint8Array) => boolean) | SerialRequestOptions,
    maybeOptions?: SerialRequestOptions,
  ): Promise<T> {
    if (this.halted || this.closed) {
      return Promise.reject(new CompanionError('disconnected', 'The radio connection is closed.'))
    }
    if (this.pending || this.writing) {
      return Promise.reject(new CompanionError('protocol', 'A companion command is already pending.'))
    }
    const matchesPush = typeof matchesPushOrOptions === 'function' ? matchesPushOrOptions : undefined
    const options = typeof matchesPushOrOptions === 'function' ? maybeOptions : matchesPushOrOptions
    const steadyTimeoutMs = options?.timeoutMs ?? this.timeoutMs
    const firstTimeoutMs = options?.initialTimeoutMs ?? steadyTimeoutMs
    const partialIdleMs = this.decoder ? options?.partialFrameIdleMs : undefined
    const nonFatal = options?.nonFatalFailure === true
    const packet = this.transport === 'bluetooth' ? command : encodeCommand(command)

    return new Promise((resolve, reject) => {
      let written = false
      let receivedFrame = false
      let extendedAfterSleep = false
      let extendedPartialAfterSleep = false
      let result: { value: T } | undefined
      let nonFatalError: CompanionError | undefined
      let timer: ReturnType<typeof setTimeout>
      let partialTimer: ReturnType<typeof setTimeout> | undefined
      let expectedFireAt = 0
      let expectedPartialFireAt = 0
      const clear = () => {
        clearTimeout(timer)
        clearTimeout(partialTimer)
        partialTimer = undefined
        this.pending = undefined
      }
      const settle = () => {
        if (!written || this.pending !== pending) return
        if (nonFatalError) {
          const error = nonFatalError
          clear()
          this.resetDecoder()
          reject(error)
          return
        }
        if (result) {
          clear()
          resolve(result.value)
        }
      }
      const failRequest = (error: CompanionError) => {
        if (this.pending !== pending) return
        const recoverable = nonFatal
          && !this.closed
          && !this.halted
          && (error.code === 'protocol' || (error.code === 'timeout' && written))
        if (!recoverable) {
          this.fail(error)
          return
        }
        clearTimeout(partialTimer)
        partialTimer = undefined
        this.resetDecoder()
        nonFatalError = error
        if (written) settle()
      }
      const syncPartialTimer = (hasPartialFrame: boolean) => {
        clearTimeout(partialTimer)
        partialTimer = undefined
        if (!hasPartialFrame || partialIdleMs === undefined || result || nonFatalError || this.pending !== pending) {
          return
        }
        expectedPartialFireAt = this.now() + partialIdleMs
        partialTimer = setTimeout(() => {
          partialTimer = undefined
          if (this.pending !== pending || result || nonFatalError) return
          if (!this.decoder?.hasPartialFrame) return
          if (this.transport === 'usb') {
            const current = this.now()
            if (current - expectedPartialFireAt >= this.sleepOvershootMs) {
              this.onSleepWake?.(current)
              if (!extendedPartialAfterSleep) {
                extendedPartialAfterSleep = true
                syncPartialTimer(this.decoder.hasPartialFrame)
                return
              }
            }
          }
          failRequest(new CompanionError('protocol', 'Truncated companion response frame.'))
        }, partialIdleMs)
      }
      const deadline = () => {
        const durationMs = receivedFrame ? steadyTimeoutMs : firstTimeoutMs
        expectedFireAt = this.now() + durationMs
        return setTimeout(() => {
          if (this.transport === 'usb') {
            const current = this.now()
            if (current - expectedFireAt >= this.sleepOvershootMs) {
              this.onSleepWake?.(current)
              if (!extendedAfterSleep) {
                extendedAfterSleep = true
                timer = deadline()
                return
              }
            }
          }
          // A late reply cannot be distinguished from the next command's reply.
          failRequest(new CompanionError('timeout', `Companion command ${command[0]} timed out. Reconnect before retrying.`))
        }, durationMs)
      }
      const pending: PendingCommand = {
        matchesPush,
        onChunk: syncPartialTimer,
        reject: (error) => {
          clear()
          reject(error)
        },
        receive: (frame) => {
          try {
            if (nonFatalError) return
            if (result) throw new CompanionError('protocol', 'Received an extra companion response.')
            result = receive(frame)
            if (this.pending !== pending) return
            receivedFrame = true
            if (!result) {
              clearTimeout(timer)
              timer = deadline()
            }
            settle()
          } catch (error) {
            failRequest(error instanceof CompanionError ? error :
              new CompanionError('protocol', 'Could not decode the companion response.', { cause: error }))
          }
        },
      }
      this.pending = pending
      timer = deadline()
      if (this.decoder?.hasPartialFrame) syncPartialTimer(true)
      this.writing = true
      void this.writer.write(packet).then(() => {
        this.writing = false
        written = true
        settle()
      }, (error) => {
        this.writing = false
        this.failStream(new CompanionError('serial-io', 'Could not write to the radio.', { cause: error }))
      })
    })
  }

  probe<T>(
    command: Uint8Array,
    receive: (frame: Uint8Array) => { value: T } | undefined,
    options: { timeoutMs: number; retryDelays: readonly number[] },
  ): Promise<T> {
    if (this.halted || this.closed) {
      return Promise.reject(new CompanionError('disconnected', 'The radio connection is closed.'))
    }
    if (this.pending || this.writing) {
      return Promise.reject(new CompanionError('protocol', 'A companion command is already pending.'))
    }
    const packet = this.transport === 'bluetooth' ? command : encodeCommand(command)
    const windowMs = options.timeoutMs

    return new Promise((resolve, reject) => {
      let attemptIndex = 0
      let writingProbe = false
      let extendedAfterSleep = false
      let result: { value: T } | undefined
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let deadlineTimer: ReturnType<typeof setTimeout>
      let deadlineAt = this.now() + windowMs
      let expectedDeadlineFireAt = deadlineAt

      const clear = () => {
        clearTimeout(retryTimer)
        clearTimeout(deadlineTimer)
        this.pending = undefined
      }
      const complete = () => {
        if (!writingProbe && result && this.pending === pending) {
          clear()
          resolve(result.value)
        }
      }
      const scheduleNextProbe = () => {
        if (this.pending !== pending || result || writingProbe) return
        if (attemptIndex >= options.retryDelays.length) return
        const delay = options.retryDelays[attemptIndex]
        const remaining = deadlineAt - this.now()
        if (delay >= remaining) return
        attemptIndex++
        clearTimeout(retryTimer)
        retryTimer = setTimeout(() => {
          if (this.pending !== pending || result) return
          if (this.now() >= deadlineAt) return
          writeProbe()
        }, delay)
      }
      const armDeadline = (durationMs: number) => {
        expectedDeadlineFireAt = this.now() + durationMs
        return setTimeout(() => {
          if (this.transport === 'usb') {
            const current = this.now()
            if (current - expectedDeadlineFireAt >= this.sleepOvershootMs) {
              this.onSleepWake?.(current)
              if (!extendedAfterSleep) {
                extendedAfterSleep = true
                attemptIndex = 0
                deadlineAt = current + windowMs
                deadlineTimer = armDeadline(windowMs)
                if (!writingProbe && !result) writeProbe()
                return
              }
            }
          }
          this.fail(new CompanionError('timeout', `Companion command ${command[0]} timed out. Reconnect before retrying.`))
        }, durationMs)
      }
      const writeProbe = () => {
        if (this.pending !== pending || result || writingProbe) return
        writingProbe = true
        this.writing = true
        void this.writer.write(packet).then(() => {
          this.writing = false
          writingProbe = false
          if (this.pending !== pending) return
          if (result) {
            complete()
            return
          }
          scheduleNextProbe()
        }, (error) => {
          this.writing = false
          writingProbe = false
          this.failStream(new CompanionError('serial-io', 'Could not write to the radio.', { cause: error }))
        })
      }
      const pending: PendingCommand = {
        reject: (error) => {
          clear()
          reject(error)
        },
        receive: (frame) => {
          try {
            if (result) return
            const decoded = receive(frame)
            if (!decoded || this.pending !== pending) return
            result = decoded
            clearTimeout(retryTimer)
            complete()
          } catch (error) {
            this.fail(error instanceof CompanionError ? error :
              new CompanionError('protocol', 'Could not decode the companion response.', { cause: error }))
          }
        },
      }
      this.pending = pending
      deadlineTimer = armDeadline(windowMs)
      writeProbe()
    })
  }

  async sendWithoutReply(command: Uint8Array) {
    if (this.halted || this.closed) throw new CompanionError('disconnected', 'The radio connection is closed.')
    if (this.pending || this.writing) throw new CompanionError('protocol', 'A companion command is already pending.')
    const packet = this.transport === 'bluetooth' ? command : encodeCommand(command)
    this.writing = true
    try {
      await this.writer.write(packet)
    } catch (cause) {
      throw new CompanionError('serial-io', 'Could not confirm delivery of the radio command.', { cause })
    } finally {
      this.writing = false
    }
  }

  close() {
    if (this.closing) return this.closing
    this.closed = true
    this.halted = true
    const error = new CompanionError('disconnected', 'The radio connection was closed.')
    this.pending?.reject(error)
    this.port.removeEventListener('disconnect', this.onDisconnect)
    this.closing = this.closeStreams()
    return this.closing
  }

  private async closeStreams() {
    // A locked Web Serial write can keep abort() pending. Retain ownership
    // rather than presenting an unverified close as success.
    const closing = Promise.allSettled([this.reader.cancel(), this.writer.abort(), this.reading])
    let timer: ReturnType<typeof setTimeout>
    try {
      await Promise.race([
        closing,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(
            new Error('The serial streams did not release within the close deadline.'),
          ), this.timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer!)
    }
    this.writer.releaseLock()
    await this.port.close()
  }
}

export function expectResponse(frame: Uint8Array, ...expected: number[]) {
  const code = frame[0]
  if (code === Response.error || code === Response.disabled) {
    const detail = frame.length > 1 ? ` (device error ${frame[1]})` : ''
    throw new CompanionError('device-error', `The companion rejected the command${detail}.`)
  }
  if (!expected.includes(code)) {
    throw new CompanionError('protocol', `Unexpected companion response 0x${code.toString(16)}.`)
  }
}
