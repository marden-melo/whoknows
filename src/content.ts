import { isUtf8 } from 'node:buffer'
import zlib from 'node:zlib'
import { findKinds } from './kinds.ts'
import type { Encoding, Tracker } from './track.ts'

/** Where in a transmission something was found. */
export type Part = 'url' | 'header' | 'body' | 'message' | 'envelope'

export interface Finding {
  /** One of the known kinds, or the name of a tracked value. */
  kind: string
  part: Part
  /** The name of the field, header or parameter. Null when there is none. */
  field: string | null
  as: Encoding
}

/** Receives what was found. It never gets a value. */
export interface Output {
  found: (finding: Finding) => void
  /** Something was sent that could not be read. */
  unread: (reason: string) => void
}

export interface Body {
  type?: string | undefined
  encoding?: string | undefined
  /** Only the beginning was kept. */
  cut?: boolean
}

export const MB = 1024 * 1024
/** How much of each body is kept, and how much it can grow when it is decompressed. */
export const BODY_LIMIT = 5 * MB
const DECODED_LIMIT = 20 * MB
export const TOO_BIG = `a body over ${BODY_LIMIT / MB} MB`

const MAX_DEPTH = 8
const BASE64 = /[\w+/-]{16,}={0,2}/g
/** What comes before a file that is written inside the text, as in `data:image/png;base64,`. */
const DATA_URL = /data:([\w.+/-]*)[^,\s"']{0,100},$/
/** Nothing shorter can be any of the kinds, or a tracked value. */
const SHORTEST = 4
/** From this size on, base64 that is not text is taken for a file and not for a key. */
const FILE_IN_BASE64 = 1024
/** Shorter pieces of such a text can't have any of the kinds in them. */
const SHORTEST_BASE64 = 16
const MOST_PREFIXES = 16

/** Reads the content of transmissions and reports what is in them. */
export class Scanner {
  readonly #track: Tracker
  readonly #plainNames = new Map<string, boolean>()

  constructor(track: Tracker) {
    this.#track = track
  }

  #isPlain(name: string): boolean {
    return remember(
      this.#plainNames,
      name,
      () => !findKinds(name).size && !this.#track(name).length,
    )
  }

  /** A content type or encoding for the report, or nothing if it is not a usual one. */
  #format(type: string): string {
    const name = type.split(';')[0]!.trim()
    return /^[\w.+/-]{1,80}$/.test(name) && !/\d{5}/.test(name) && this.#isPlain(name) ? name : ''
  }

  /** Runs one step of the reading. If it fails, the content counts as not read. */
  #attempt(out: Output, action: () => void): void {
    try {
      action()
    } catch {
      out.unread('content that could not be read')
    }
  }

  url(target: string, out: Output): void {
    this.#attempt(out, () => {
      const [path = '', ...query] = target.split('?')
      this.#text(path, null, 'url', out)
      this.#parameters(query.join('?'), 'url', out)
    })
  }

  header(name: string, value: string, out: Output): void {
    this.#attempt(out, () => this.#text(value, safeName(name.toLowerCase()), 'header', out))
  }

  envelope(line: string, out: Output): void {
    this.#attempt(out, () => this.#text(line, null, 'envelope', out))
  }

  body(bytes: Buffer, body: Body, part: Part, out: Output): void {
    this.#attempt(out, () => this.#body(bytes, body, null, part, out))
  }

  /** An e-mail message, or a part of one: headers, an empty line and the content. */
  mail(bytes: Buffer, cut: boolean, out: Output): void {
    if (cut) out.unread(TOO_BIG)
    this.#attempt(out, () => {
      const { headers, content } = readPart(bytes)
      for (const [name, value] of headers) this.#text(value, safeName(name), 'header', out)
      this.#part(headers, content, cut, null, 'body', out, 0)
    })
  }

  #body(bytes: Buffer, body: Body, field: string | null, part: Part, out: Output, level = 0): void {
    const { type = '', encoding = '', cut = false } = body
    if (cut) out.unread(TOO_BIG)
    const encodings = encoding.toLowerCase().split(',').reverse()
    let content = bytes
    for (const name of encodings.map((item) => item.trim())) {
      if (!name || name === 'identity') continue
      if (cut) return
      const decode = DECODERS[name]
      if (!decode) return out.unread(`${this.#format(name) || 'unknown'} content-encoding`)
      const decoded = decompress(decode, content, out)
      if (!decoded) return
      content = decoded
    }
    // Some services take compressed data without a header that says so.
    const decode = findCompression(content)
    if (decode && !cut) {
      const decoded = decompress(decode, content, out)
      if (!decoded) return
      content = decoded
    }

    const boundary = /^multipart\/.*?boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type)
    if (boundary && level < MAX_DEPTH) {
      return this.#multipart(content, boundary[1] ?? boundary[2]!, field, part, out, level)
    }
    const text = readText(content, type, cut)
    if (text === undefined) {
      out.unread(`${this.#format(type) || 'binary'} content`)
      // Names and addresses are often in there as plain text.
      return this.#leaf(content.toString('utf8').replace(/\p{Cc}/gu, '\n'), field, part, out, null)
    }
    if (/^application\/x-www-form-urlencoded/i.test(type) && !/^\s*[[{]/.test(text)) {
      return this.#parameters(text, part, out)
    }
    if (this.#json(text, field, part, out, null, 0)) return
    // One JSON document per line, as in logs, batches and error reports.
    if (/^\s*[[{]/.test(text)) {
      for (const line of text.split('\n')) if (line.trim()) this.#text(line, field, part, out)
      return
    }
    this.#text(text, field, part, out)
  }

  #multipart(
    bytes: Buffer,
    boundary: string,
    parent: string | null,
    part: Part,
    out: Output,
    level: number,
  ): void {
    const mark = Buffer.from(`--${boundary}`)
    let start = bytes.indexOf(mark)
    while (start !== -1) {
      const end = bytes.indexOf(mark, start + mark.length)
      const piece = bytes.subarray(start + mark.length, end === -1 ? undefined : end)
      // The end of the form. Without it the sending was cut, but the last part may have left.
      if (end === -1 && piece.toString('latin1', 0, 2) === '--') break
      const { headers, content } = readPart(piece.subarray(2))
      const disposition = headers.get('content-disposition') ?? ''
      const name = /\bname="?([^";]+)/i.exec(disposition)?.[1]
      const field = name === undefined ? parent : formName(name, parent)
      if (disposition) this.#text(disposition, field, part, out)
      this.#part(headers, content, false, field, part, out, level + 1)
      start = end
    }
  }

  #part(
    headers: Map<string, string>,
    content: Buffer,
    cut: boolean,
    field: string | null,
    part: Part,
    out: Output,
    level: number,
  ): void {
    const transfer = headers.get('content-transfer-encoding')?.trim().toLowerCase()
    let bytes = content
    if (transfer === 'base64') bytes = Buffer.from(content.toString('latin1'), 'base64')
    if (transfer === 'quoted-printable') bytes = readQuotedPrintable(content)
    // The caller has already said that it was cut.
    const type = headers.get('content-type')
    this.#body(cut ? bytes.subarray(0, -4) : bytes, { type }, field, part, out, level)
  }

  /** `a=1&b[c]=2`, from a form or from the address. */
  #parameters(text: string, part: Part, out: Output): void {
    for (const [name, value] of new URLSearchParams(text)) {
      this.#text(name, null, part, out)
      this.#text(value, formName(name), part, out)
    }
  }

  /** Reads it as JSON, field by field. Returns false when it is something else. */
  #json(
    text: string,
    field: string | null,
    part: Part,
    out: Output,
    as: Encoding,
    depth: number,
  ): boolean {
    if (!/^\s*[[{"]/.test(text)) return false
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return false
    }
    this.#walk(value, field, part, out, as, depth)
    return true
  }

  #walk(
    value: unknown,
    field: string | null,
    part: Part,
    out: Output,
    as: Encoding,
    depth: number,
  ): void {
    if (typeof value === 'string') this.#text(value, field, part, out, as, depth + 1)
    else if (typeof value === 'number') this.#leaf(numberText(value, field), field, part, out, as)
    else if (Array.isArray(value)) {
      for (const item of value) this.#walk(item, `${field ?? ''}[]`, part, out, as, depth)
    } else if (typeof value === 'object' && value !== null) {
      for (const [name, item] of Object.entries(value)) {
        // The same names come again and again, and nearly all are just names.
        if (!this.#isPlain(name)) this.#leaf(name, `${field ? `${field}.` : ''}*`, part, out, as)
        this.#walk(item, join(field, name), part, out, as, depth)
      }
    }
  }

  /** A piece of text, which can have other text encoded inside. */
  #text(
    text: string,
    field: string | null,
    part: Part,
    out: Output,
    as: Encoding = null,
    depth = 0,
  ): void {
    if (text.length < SHORTEST) return
    if (depth < MAX_DEPTH && this.#json(text, field, part, out, as, depth + 1)) return
    this.#leaf(text, field, part, out, as)
    if (depth >= MAX_DEPTH) {
      const isEncoded = ([token]: RegExpExecArray) =>
        readText(Buffer.from(token.slice(0, FILE_IN_BASE64), 'base64'), '', true) !== undefined
      if (/%[\da-f]{2}/i.test(text) || [...text.matchAll(BASE64)].some(isEncoded)) {
        out.unread('content inside too many encodings')
      }
      return
    }
    if (/%[\da-f]{2}/i.test(text)) {
      const decoded = text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
        Buffer.from(run.replaceAll('%', ''), 'hex').toString(),
      )
      this.#text(decoded, field, part, out, as, depth + 1)
    }
    if (/&#x?[\da-f]+;/i.test(text)) {
      const decoded = text.replace(
        /&#(x?)([\da-f]{1,6});/gi,
        (entity, hex: string, code: string) => {
          const point = parseInt(code, hex ? 16 : 10)
          return point <= 0x10ffff ? String.fromCodePoint(point) : entity
        },
      )
      if (decoded !== text) this.#text(decoded, field, part, out, as, depth + 1)
    }
    // JSON that did not parse, usually because it was cut.
    if (/\\u[\da-f]{4}/i.test(text)) {
      const decoded = text.replace(/\\u([\da-f]{4})/gi, (_, code: string) =>
        String.fromCharCode(parseInt(code, 16)),
      )
      this.#text(decoded, field, part, out, as, depth + 1)
    }
    if (text.length < 16) return
    for (const { 0: token, index } of text.matchAll(BASE64)) {
      const before = text[index - 1] === ',' ? text.slice(Math.max(0, index - 150), index) : ''
      this.#base64(token, DATA_URL.exec(before)?.[1], field, part, out, depth)
    }
  }

  #base64(
    token: string,
    type: string | undefined,
    field: string | null,
    part: Part,
    out: Output,
    depth: number,
  ): void {
    // The beginning is enough to tell, and most of what looks like base64 is not.
    const start = Buffer.from(token.slice(0, FILE_IN_BASE64), 'base64')
    if (readText(start, '', true) !== undefined) {
      const text = readText(Buffer.from(token, 'base64'), '', true)
      if (text !== undefined) return this.#text(text, field, part, out, 'base64', depth + 1)
    }
    const decode = findCompression(start)
    if (!decode && type === undefined && token.length < FILE_IN_BASE64) {
      for (const piece of afterPrefixes(token)) {
        if (readText(Buffer.from(piece.slice(0, 64), 'base64'), '', true) === undefined) continue
        const text = readText(Buffer.from(piece, 'base64'), '', true)
        if (text !== undefined) this.#text(text, field, part, out, 'base64', depth + 1)
      }
      return
    }
    if (!decode) return out.unread(`${this.#format(type ?? '') || 'binary'} content in base64`)
    const bytes = decompress(decode, Buffer.from(token, 'base64'), out)
    const text = bytes && readText(bytes, '')
    if (text !== undefined) this.#text(text, field, part, out, 'base64', depth + 1)
    else if (bytes) out.unread('binary content in base64')
  }

  #leaf(text: string, field: string | null, part: Part, out: Output, as: Encoding): void {
    if (text.length < SHORTEST) return
    const report = (kind: string, encoding: Encoding) => {
      // A field name can carry a tracked value itself.
      const safe = field && !this.#track(field).length ? field : null
      out.found({ kind, part, field: safe, as: encoding })
    }
    for (const kind of findKinds(text, field ?? '')) report(kind, as)
    for (const { name, as: own } of this.#track(text)) report(name, own ?? as)
  }
}

/**
 * Keeps names that a program would use, such as `user.email`, and replaces what may be data, such
 * as an address or a document used as a key. It looks at the whole name before its parts.
 */
export const safeName = (name: string): string =>
  remember(safeNames, name, () => {
    const isName = /^[\w$-]{1,40}(?:\.[\w$-]{1,40})*$/.test(name)
    const hasNumber = /\d{4}|(?:\d.*){6}/.test(name)
    return isName && !hasNumber && !findKinds(name).size ? name : '*'
  })
const safeNames = new Map<string, string>()

/** Keeps the answers for the first names. An app that makes names up must not fill the memory. */
function remember<T>(answers: Map<string, T>, name: string, find: () => T): T {
  let answer = answers.get(name)
  if (answer === undefined) {
    answer = find()
    if (answers.size < 5000) answers.set(name, answer)
  }
  return answer
}

/** A CPF that is sent as a number loses the zeros at its start. */
const numberText = (value: number, field: string | null): string =>
  /cpf/i.test(field ?? '') && value >= 1e8 ? String(value).padStart(11, '0') : String(value)

/**
 * Base64 can come after a path or a prefix with characters of its own alphabet, as in
 * `/unsubscribe/bWFy` and `session_bWFy`, and before the rest of a path.
 */
function afterPrefixes(token: string): string[] {
  const starts = [0]
  for (const { index } of token.matchAll(/[/_-]/g)) {
    if (starts.push(index + 1) > MOST_PREFIXES) break
  }
  const pieces = starts.flatMap((start) => {
    const end = token.indexOf('/', start)
    return end === -1 ? [token.slice(start)] : [token.slice(start), token.slice(start, end)]
  })
  return pieces.filter((piece) => piece.length >= SHORTEST_BASE64 && piece !== token)
}

const join = (parent: string | null, name: string): string =>
  parent ? `${parent}.${safeName(name)}` : safeName(name)

/** `card[number]` and `items[0][sku]`, as in forms, become `card.number` and `items[].sku`. */
function formName(name: string, parent: string | null = null): string | null {
  let path = parent
  for (const piece of name.match(/\[\d*\]|[^[\]]+/g) ?? []) {
    path = piece.startsWith('[') ? `${path ?? ''}[]` : join(path, piece)
  }
  return path
}

type Decoder = (bytes: Buffer, options: { maxOutputLength: number }) => Buffer

const DECODERS: Record<string, Decoder> = {
  gzip: zlib.gunzipSync,
  'x-gzip': zlib.gunzipSync,
  // Meant to have a zlib header, but some clients leave it out.
  deflate: (bytes, options) =>
    (bytes[0]! & 0x0f) === 8
      ? zlib.inflateSync(bytes, options)
      : zlib.inflateRawSync(bytes, options),
  br: zlib.brotliDecompressSync,
  zstd: zlib.zstdDecompressSync,
  'aws-chunked': readAwsChunks,
}

/** Uploads to S3 in pieces: a line with the size in hex and a signature, and then the data. */
function readAwsChunks(bytes: Buffer): Buffer {
  const pieces: Buffer[] = []
  for (let position = 0; ;) {
    const end = bytes.indexOf('\r\n', position)
    const size = parseInt(bytes.toString('latin1', position, end === -1 ? position : end), 16)
    if (!(size >= 0)) throw new Error('This is not in the expected format.')
    if (size === 0) return Buffer.concat(pieces)
    pieces.push(bytes.subarray(end + 2, end + 2 + size))
    position = end + 2 + size + 2
  }
}

function findCompression(bytes: Buffer): Decoder | undefined {
  if (bytes.length < 4) return undefined
  if (bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 8) return DECODERS['gzip']
  return bytes.readUInt32LE() === 0xfd2fb528 ? DECODERS['zstd'] : undefined
}

function decompress(decode: Decoder, bytes: Buffer, out: Output): Buffer | undefined {
  if (!bytes.length) return bytes
  try {
    return decode(bytes, { maxOutputLength: DECODED_LIMIT })
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    const tooBig = code === 'ERR_BUFFER_TOO_LARGE'
    out.unread(tooBig ? TOO_BIG : 'compressed content that could not be read')
    return undefined
  }
}

/** The text in these bytes, or undefined when they are something else, such as an image. */
function readText(bytes: Buffer, type: string, cut = false): string | undefined {
  let content = bytes
  // The cut may have been in the middle of a character.
  for (let extra = 1; cut && extra < 4 && !isUtf8(content); extra++) {
    content = bytes.subarray(0, -extra)
  }
  const isLatin = !isUtf8(content) && /charset="?(?:iso-8859-1|windows-1252|latin1)/i.test(type)
  if (!isLatin && !isUtf8(content)) return undefined
  const text = content.toString(isLatin ? 'latin1' : 'utf8')
  // Terminal colors are text too.
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x07\x0b\x0e-\x1a\x1c-\x1f]/.test(text) ? undefined : text
}

/** Splits a part of a form or of an e-mail into its headers and content. */
function readPart(bytes: Buffer): { headers: Map<string, string>; content: Buffer } {
  const headers = new Map<string, string>()
  const end = bytes.indexOf('\r\n\r\n')
  const head = bytes.subarray(0, end === -1 ? 0 : end).toString('utf8')
  // A line that starts with a space continues the one before.
  for (const line of head.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  return { headers, content: end === -1 ? bytes : bytes.subarray(end + 4) }
}

function readQuotedPrintable(bytes: Buffer): Buffer {
  const text = bytes.toString('latin1').replace(/=\r?\n/g, '')
  const decoded = text.replace(/=([\da-f]{2})/gi, (_, code: string) =>
    String.fromCharCode(parseInt(code, 16)),
  )
  return Buffer.from(decoded, 'latin1')
}
