import zlib from 'node:zlib'
import { BODY_LIMIT, MB, TOO_BIG, type Body, type Output, type Scanner } from './content.ts'

/** What the wire modules need from the outside. */
export interface Context {
  scanner: Scanner
  /** Says where something is going, once that is known. */
  destination: (target: Target) => Destination
  /** Runs it soon, outside of the call in which the app is sending. */
  later: (action: () => void) => void
  /** The connection is a tunnel to somewhere else from now on. */
  tunneled?: (target: Target) => void
}

export interface Target {
  /** A name, an address, or null for a socket or pipe of this computer. */
  host: string | null
  port: number | null
}

/** Whether it stays on this computer. */
export const isLocal = ({ host }: Target): boolean =>
  host === null ||
  /^(?:(?:.+\.)?localhost|(?:::ffff:)?127\.[\d.]+|0\.0\.0\.0|::1?)$/i.test(host.replace(/\.$/, ''))

/** One host, as the report sees it. */
export interface Destination extends Output {
  /** Something started to be sent. */
  opened: () => void
  /** All that was sent has been read, or its reading has failed. */
  closed: () => void
}

/** What all unfinished transmissions together may hold in memory. */
const TOTAL_LIMIT = 50 * MB
let held = 0

/** A copy of what is being sent, up to a limit. */
export class Copy {
  #chunks: Buffer[] = []
  #size = 0
  cut = false

  add(chunk: Uint8Array): void {
    const room = Math.max(0, Math.min(BODY_LIMIT - this.#size, TOTAL_LIMIT - held))
    if (chunk.length > room) this.cut = true
    const length = Math.min(chunk.length, room)
    if (!length) return
    // The app can reuse its memory as soon as the write is over.
    this.#chunks.push(Buffer.from(chunk.subarray(0, length)))
    this.#size += length
    held += length
  }

  /** Gives the bytes and stops counting them. */
  take(): Buffer {
    const bytes = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks)
    held -= this.#size
    this.#chunks = []
    this.#size = 0
    return bytes
  }
}

/** A request with its headers already known. */
export class Request {
  readonly #context: Context
  readonly #to: Destination
  readonly #copy = new Copy()
  readonly #body: Body
  #done = false

  constructor(context: Context, to: Destination, url: string, headers: [string, string][]) {
    const find = (name: string) => headers.find((item) => item[0].toLowerCase() === name)?.[1]
    this.#context = context
    this.#to = to
    this.#body = { type: find('content-type'), encoding: find('content-encoding') }
    to.opened()
    context.later(() => {
      context.scanner.url(url, to)
      for (const [name, value] of headers) {
        if (!/^(?:host|:.*)$/i.test(name)) context.scanner.header(name, value, to)
      }
    })
  }

  /** Headers that come after the body. */
  trailers(trailers: [string, string][]): void {
    const { scanner, later } = this.#context
    if (!trailers.length) return
    later(() => {
      for (const [name, value] of trailers) scanner.header(name, value, this.#to)
    })
  }

  write(chunk: Uint8Array): void {
    if (!this.#done) this.#copy.add(chunk)
  }

  end(): void {
    if (this.#done) return
    this.#done = true
    const { scanner, later } = this.#context
    later(() => {
      try {
        const bytes = this.#copy.take()
        const body = { ...this.#body, cut: this.#copy.cut }
        if (bytes.length || body.cut) scanner.body(bytes, body, 'body', this.#to)
      } finally {
        this.#to.closed()
      }
    })
  }
}

/** Reads the bytes that the app sends through one connection. */
interface Reader {
  /** Returns what belongs to whoever reads next, or undefined to go on with the same reader. */
  read: (bytes: Buffer) => Next | undefined
  end: () => void
}

interface Next {
  reader: Reader
  rest: Buffer
}

/** Follows one outgoing connection, whatever protocol it speaks. */
export class Conversation {
  #reader: Reader

  constructor(context: Context, target: Target) {
    this.#reader = new Start({ ...context, target })
  }

  write(chunk: Uint8Array): void {
    let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)
    while (bytes.length) {
      const next = this.#reader.read(bytes)
      if (!next) return
      this.#reader = next.reader
      bytes = next.rest
    }
  }

  end(): void {
    this.#reader.end()
  }
}

interface Link extends Context {
  target: Target
}

const HEAD_LIMIT = MB
const HTTP = /^(?:\r\n)*([A-Z][A-Z-]*) (\S+) HTTP\/1\.[01]\r\n/
const NOTHING = Buffer.alloc(0)

/** Waits for the beginning of a request, or for enough to know that it is something else. */
class Start implements Reader {
  readonly #link: Link
  #bytes = NOTHING

  constructor(link: Link) {
    this.#link = link
  }

  read(chunk: Buffer): Next | undefined {
    const bytes = this.#bytes.length ? Buffer.concat([this.#bytes, chunk]) : chunk
    const lineEnd = bytes.indexOf('\n', bytes[0] === 13 ? 2 : 0)
    const beginning = bytes.toString('latin1', 0, lineEnd === -1 ? 64 : lineEnd + 1)
    if (lineEnd === -1 && bytes.length < HEAD_LIMIT && /^(?:\r\n)*[A-Z-]+(?: |$)/.test(beginning)) {
      return this.#wait(bytes)
    }
    if (/^(?:EHLO|HELO|LHLO) .*\r\n$/i.test(beginning)) {
      return { reader: new Mail(this.#link), rest: bytes }
    }
    if (lineEnd === -1 || !HTTP.test(beginning)) {
      return { reader: new Unread(this.#link, nameProtocol(bytes)), rest: bytes }
    }
    const end = bytes.indexOf('\r\n\r\n')
    if (end !== -1)
      return this.#request(bytes.toString('latin1', 0, end + 2), bytes.subarray(end + 4))
    if (bytes.length < HEAD_LIMIT) return this.#wait(bytes)
    return { reader: new Unread(this.#link, 'very long headers'), rest: bytes }
  }

  #wait(bytes: Buffer): undefined {
    // The first chunk belongs to the app. Later ones are already a copy.
    this.#bytes = Buffer.from(bytes)
  }

  #request(head: string, rest: Buffer): Next {
    const [, method, url] = HTTP.exec(head)!
    const lines = head.trimStart().split('\r\n').slice(1)
    const headers = lines.flatMap(readHeader)
    const find = (name: string) => headers.find((item) => item[0].toLowerCase() === name)?.[1]

    if (method === 'CONNECT') {
      // A proxy that opens a tunnel. Who matters is at the other end.
      const target = parseAuthority(url!)
      if (target) this.#link.tunneled?.(target)
      return { reader: new Start(target ? { ...this.#link, target } : this.#link), rest }
    }
    // A request through a proxy has the whole address in it.
    const whole = /^https?:\/\/(?:[^/?#]*@)?([^/?#]+)(.*)$/i.exec(url!)
    const target = parseAuthority(whole?.[1] ?? '', 80) ?? this.#link.target
    const to = this.#link.destination(nameTarget(target, find('host')))
    const request = new Request(this.#link, to, whole ? whole[2]! : url!, headers)

    const next = new Start(this.#link)
    if (find('upgrade')) {
      request.end()
      const isWebSocket = find('upgrade')!.toLowerCase() === 'websocket'
      return { reader: new Upgraded(this.#link, to, isWebSocket), rest }
    }
    if (/\bchunked\b/i.test(find('transfer-encoding') ?? '')) {
      return { reader: new ChunkedBody(request, next), rest }
    }
    const length = Number(find('content-length') ?? 0)
    if (length > 0) return { reader: new SizedBody(request, length, next), rest }
    request.end()
    return { reader: next, rest }
  }

  end(): void {
    // A request that never got past its headers.
    if (!this.#bytes.length) return
    const to = this.#link.destination(this.#link.target)
    to.opened()
    to.unread('a request that was cut short')
    to.closed()
    this.#bytes = NOTHING
  }
}

function readHeader(line: string): [string, string][] {
  const colon = line.indexOf(':')
  return colon > 0 ? [[line.slice(0, colon), line.slice(colon + 1).trim()]] : []
}

class SizedBody implements Reader {
  readonly #request: Request
  readonly #next: Reader
  #left: number

  constructor(request: Request, length: number, next: Reader) {
    this.#request = request
    this.#left = length
    this.#next = next
  }

  read(bytes: Buffer): Next | undefined {
    const piece = bytes.subarray(0, this.#left)
    this.#request.write(piece)
    this.#left -= piece.length
    if (this.#left) return undefined
    this.#request.end()
    return { reader: this.#next, rest: bytes.subarray(piece.length) }
  }

  end(): void {
    this.#request.end()
  }
}

class ChunkedBody implements Reader {
  readonly #request: Request
  readonly #next: Reader
  #line = ''
  #left = 0
  #state: 'size' | 'data' | 'after' | 'trailer' = 'size'

  constructor(request: Request, next: Reader) {
    this.#request = request
    this.#next = next
  }

  read(bytes: Buffer): Next | undefined {
    let position = 0
    while (position < bytes.length) {
      if (this.#state === 'data') {
        const piece = bytes.subarray(position, position + this.#left)
        this.#request.write(piece)
        position += piece.length
        this.#left -= piece.length
        if (!this.#left) this.#state = 'after'
        continue
      }
      const end = bytes.indexOf('\n', position)
      this.#line += bytes.toString('latin1', position, end === -1 ? undefined : end)
      if (end === -1) return undefined
      position = end + 1
      const line = this.#line.trim()
      this.#line = ''
      if (this.#state === 'after') this.#state = 'size'
      else if (this.#state === 'size') {
        this.#left = parseInt(line, 16) || 0
        this.#state = this.#left ? 'data' : 'trailer'
      } else if (line) this.#request.trailers(readHeader(line))
      else {
        this.#request.end()
        return { reader: this.#next, rest: bytes.subarray(position) }
      }
    }
    return undefined
  }

  end(): void {
    if (this.#state === 'trailer') this.#request.trailers(readHeader(this.#line))
    this.#request.end()
  }
}

/** After a request to change protocols. If the server refuses, HTTP goes on. */
class Upgraded implements Reader {
  readonly #link: Link
  readonly #to: Destination
  readonly #isWebSocket: boolean

  constructor(link: Link, to: Destination, isWebSocket: boolean) {
    this.#link = link
    this.#to = to
    this.#isWebSocket = isWebSocket
  }

  read(bytes: Buffer): Next {
    // No WebSocket frame starts with one of these letters, and nearly every HTTP method does.
    if (/^[C-Z]/.test(bytes.toString('latin1', 0, 1))) {
      return { reader: new Start(this.#link), rest: bytes }
    }
    const reader = this.#isWebSocket
      ? new WebSocketFrames(this.#link, this.#to)
      : new Unread(this.#link, 'a protocol other than HTTP')
    return { reader, rest: bytes }
  }

  end(): void {
    // Everything that was sent has already been read.
  }
}

/** How far back a compressed message can refer to the ones before it. */
const WINDOW = 32 * 1024

class WebSocketFrames implements Reader {
  readonly #link: Link
  readonly #to: Destination
  #bytes = NOTHING
  #frame:
    { left: number; mask: Buffer; position: number; final: boolean; data: boolean } | undefined
  #message: { copy: Copy; compressed: boolean } | undefined
  /** The end of the messages up to now, which the next compressed one can refer to. */
  #history: Buffer | undefined = NOTHING

  constructor(link: Link, to: Destination) {
    this.#link = link
    this.#to = to
  }

  read(chunk: Buffer): Next | undefined {
    let bytes = this.#bytes.length ? Buffer.concat([this.#bytes, chunk]) : chunk
    this.#bytes = NOTHING
    while (bytes.length) {
      if (!this.#frame) {
        const size = readFrameSize(bytes)
        if (size === undefined) {
          this.#bytes = Buffer.from(bytes)
          return undefined
        }
        if (size === null) {
          this.end()
          return { reader: new Unread(this.#link, 'a protocol other than HTTP'), rest: bytes }
        }
        this.#start(bytes, size)
        bytes = bytes.subarray(size.header)
      }
      const frame = this.#frame!
      const piece = Buffer.from(bytes.subarray(0, frame.left))
      for (let index = 0; index < piece.length; index++) {
        piece[index]! ^= frame.mask[(frame.position + index) % 4]!
      }
      if (frame.data) this.#message?.copy.add(piece)
      frame.position += piece.length
      frame.left -= piece.length
      bytes = bytes.subarray(piece.length)
      if (frame.left) return undefined
      this.#frame = undefined
      if (frame.data && frame.final) this.#finish()
    }
    return undefined
  }

  #start(bytes: Buffer, { header, length }: { header: number; length: number }): void {
    const opcode = bytes[0]! & 0x0f
    // Copied, because it is used after this write is over.
    const mask = Buffer.from(bytes.subarray(header - 4, header))
    const data = opcode < 8
    this.#frame = { left: length, mask, position: 0, final: bytes[0]! >= 0x80, data }
    if (data && !this.#message) {
      this.#message = { copy: new Copy(), compressed: Boolean(bytes[0]! & 0x40) }
      this.#to.opened()
    }
  }

  #finish(): void {
    const message = this.#message
    if (!message) return
    this.#message = undefined
    this.#link.later(() => {
      try {
        const { cut } = message.copy
        let bytes: Buffer | undefined = message.copy.take()
        if (message.compressed) bytes = this.#inflate(bytes, cut)
        if (bytes) this.#link.scanner.body(bytes, { cut }, 'message', this.#to)
        else this.#to.unread(cut ? TOO_BIG : 'compressed messages')
      } finally {
        this.#to.closed()
      }
    })
  }

  #inflate(bytes: Buffer, cut: boolean): Buffer | undefined {
    const history = this.#history
    this.#history = undefined
    if (!history || cut) return undefined
    try {
      const text = zlib.inflateRawSync(Buffer.concat([bytes, Buffer.from([0, 0, 0xff, 0xff])]), {
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
        maxOutputLength: BODY_LIMIT,
        ...(history.length && { dictionary: history }),
      })
      this.#history = Buffer.concat([history, text]).subarray(-WINDOW)
      return text
    } catch {
      return undefined
    }
  }

  end(): void {
    this.#finish()
  }
}

/** Undefined when more bytes are needed, null when this is not a frame that a client can send. */
function readFrameSize(bytes: Buffer): { header: number; length: number } | null | undefined {
  const opcode = bytes[0]! & 0x0f
  if (bytes[0]! & 0x30 || (opcode > 2 && opcode < 8) || opcode > 10) return null
  if (bytes.length < 2) return undefined
  if (bytes[1]! < 0x80) return null
  const short = bytes[1]! & 0x7f
  const header = short < 126 ? 6 : short === 126 ? 8 : 14
  if (bytes.length < header) return undefined
  if (short < 126) return { header, length: short }
  return {
    header,
    length: short === 126 ? bytes.readUInt16BE(2) : Number(bytes.readBigUInt64BE(2)),
  }
}

/** SMTP: commands in lines, and the message between `DATA` and a line with only a dot. */
class Mail implements Reader {
  readonly #link: Link
  readonly #to: Destination
  #line = ''
  #message: Copy | undefined
  /** The end of the previous chunk, because the final line can be split. */
  #tail = ''

  constructor(link: Link) {
    this.#link = link
    this.#to = link.destination(nameTarget(link.target))
    this.#to.opened()
    this.#to.closed()
  }

  read(bytes: Buffer): Next | undefined {
    let rest = bytes
    while (rest.length) {
      if (this.#message) {
        const text = this.#tail + rest.toString('latin1')
        const end = text.indexOf('\r\n.\r\n')
        if (end === -1) {
          this.#message.add(rest)
          this.#tail = text.slice(-4)
          return undefined
        }
        const used = end + 5 - this.#tail.length
        this.#message.add(rest.subarray(0, used))
        this.#finish()
        rest = rest.subarray(used)
        continue
      }
      const end = rest.indexOf('\n')
      this.#line += rest.toString('utf8', 0, end === -1 ? undefined : end)
      if (this.#line.length > HEAD_LIMIT) {
        return { reader: new Unread(this.#link, 'a protocol other than HTTP'), rest }
      }
      if (end === -1) return undefined
      rest = rest.subarray(end + 1)
      const next = this.#command(this.#line.trim())
      this.#line = ''
      if (next) return { reader: next, rest }
    }
    return undefined
  }

  #command(line: string): Reader | undefined {
    if (/^DATA$/i.test(line)) {
      this.#message = new Copy()
      // So that a message without headers ends the same way.
      this.#tail = '\r\n'
      this.#to.opened()
    } else if (/^BDAT\b/i.test(line)) {
      return new Unread(this.#link, 'an e-mail sent in chunks')
    } else {
      this.#link.later(() => this.#link.scanner.envelope(line, this.#to))
    }
    return undefined
  }

  #finish(): void {
    const message = this.#message
    if (!message) return
    this.#message = undefined
    this.#link.later(() => {
      try {
        this.#link.scanner.mail(message.take(), message.cut, this.#to)
      } finally {
        this.#to.closed()
      }
    })
  }

  end(): void {
    this.#finish()
  }
}

/** Something that this tool does not read. */
class Unread implements Reader {
  constructor(link: Link, reason: string) {
    const to = link.destination(nameTarget(link.target))
    to.opened()
    to.unread(reason)
    to.closed()
  }

  read(): undefined {
    return undefined
  }

  end(): void {
    // It was reported when it started.
  }
}

/** The app's own words are clearer than "unknown", when the first bytes give the protocol away. */
function nameProtocol(bytes: Buffer): string {
  const startsWith = (text: string) => bytes.toString('latin1', 0, text.length) === text
  if (startsWith('PRI * HTTP/2')) return 'HTTP/2 from outside of Node.js'
  if (bytes[0] === 0x16 && bytes[1] === 3) return 'TLS from outside of Node.js'
  if (bytes.length >= 8 && [196608, 196610, 80877103].includes(bytes.readUInt32BE(4))) {
    return 'PostgreSQL traffic'
  }
  if (/^\*\d+\r\n\$/.test(bytes.toString('latin1', 0, 12))) return 'Redis traffic'
  if (bytes.length >= 16 && [2004, 2013].includes(bytes.readUInt32LE(12))) return 'MongoDB traffic'
  if ((bytes[0] === 4 || bytes[0] === 5) && bytes[1]! < 4) return 'SOCKS proxy traffic'
  if (startsWith('AMQP')) return 'AMQP traffic'
  return 'a protocol other than HTTP'
}

/** Reads `host:port`, `[::1]:port` or `host`. */
export function parseAuthority(
  text: string,
  defaultPort: number | null = null,
): Target | undefined {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d+))?$/.exec(text)
  if (!match) return undefined
  return { host: match[1] ?? match[2]!, port: match[3] ? Number(match[3]) : defaultPort }
}

/** Prefers a name to a number: an app that connects by IP still says who it is calling. */
function nameTarget(target: Target, header = ''): Target {
  if (isLocal(target) || !/^[\d.]+$|:/.test(target.host!)) return target
  const named = parseAuthority(header)
  return named ? { ...target, host: named.host } : target
}
