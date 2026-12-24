import { createHash } from 'node:crypto'

/** A test value that the user wants to follow. */
export interface Tracked {
  name: string
  value: string
}

/** How a value was written. Null when it was there as it is. */
export type Encoding = 'base64' | 'hex' | 'md5' | 'sha1' | 'sha256' | null

export type Tracker = (text: string) => { name: string; as: Encoding }[]

const MINIMUM = 4

/** Reads `value` or `name=value`, as given to `--track`. */
export function parseTracked(option: string, index: number): Tracked {
  const named = /^([a-z][\w-]{0,30})=(?!=*$)(.+)$/is.exec(option)
  const name = named ? named[1]! : `tracked-${index + 1}`
  const value = (named ? named[2]! : option).trim()
  if (value.length < MINIMUM) {
    throw new Error(
      `A tracked value needs at least ${MINIMUM} characters, to not be found by chance.`,
    )
  }
  return { name, value }
}

/** Prepares the search for the tracked values, written as they are or in a common encoding. */
export function createTracker(tracked: readonly Tracked[]): Tracker {
  const searches = tracked.map(({ name, value }) => ({ name, find: createSearch(value) }))
  return (text) => {
    const found: ReturnType<Tracker> = []
    if (!searches.length) return found
    const lower = text.normalize('NFC').toLowerCase()
    for (const { name, find } of searches) {
      for (const as of find(text, lower)) found.push({ name, as })
    }
    return found
  }
}

function createSearch(value: string) {
  const lower = value.normalize('NFC').toLowerCase()
  const digits = /^[\d\s.()/+-]+$/.test(value) ? value.replace(/\D/g, '') : ''
  // Services that match people by e-mail or phone get the hash of the value in lower case.
  const written = new Set([value, lower, ...(digits.length >= 8 ? [digits] : [])])
  /** The forms that ignore case, and the ones in base64, which do not. */
  const encoded: { as: Exclude<Encoding, null>; form: string; isHex: boolean }[] = []
  const add = (as: Exclude<Encoding, null>, form: string, isHex: boolean) =>
    encoded.push({ as, form, isHex })
  for (const form of written) {
    add('hex', Buffer.from(form).toString('hex'), true)
    for (const piece of base64Pieces(form)) add('base64', piece, false)
    for (const algorithm of ['md5', 'sha1', 'sha256'] as const) {
      const hash = createHash(algorithm).update(form).digest()
      add(algorithm, hash.toString('hex'), true)
      add(algorithm, hash.toString('base64url'), false)
    }
  }
  const shortest = Math.min(...encoded.map(({ form }) => form.length))
  return (text: string, lowerText: string): Set<Encoding> => {
    const found = new Set<Encoding>()
    if (lowerText.includes(lower)) found.add(null)
    else if (digits.length >= 8 && text.replace(/[\s.()/+-]/g, '').includes(digits)) found.add(null)
    if (text.length < shortest) return found
    // Base64 comes in two alphabets.
    const base64 = /[+/]/.test(text) ? text.replaceAll('+', '-').replaceAll('/', '_') : text
    for (const { as, form, isHex } of encoded) {
      if ((isHex ? lowerText : base64).includes(form)) found.add(as)
    }
    return found
  }
}

/** The part of the base64 that does not depend on what is around the value. */
function base64Pieces(value: string): string[] {
  const bytes = Buffer.from(value)
  const pieces = [bytes.toString('base64url')]
  for (const before of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64url')
    const start = Math.ceil((before * 8) / 6)
    const end = Math.floor(((before + bytes.length) * 8) / 6)
    pieces.push(text.slice(start, end))
  }
  return pieces.filter((piece) => piece.length >= 6)
}
