import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readdirSync, readFileSync, readSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { Finding } from './content.ts'
import type { Tracked } from './track.ts'

/**
 * What a watched process tells the command line. Every thread adds lines to a file of its own,
 * so nothing is lost if it is killed. There are never values in it.
 */
export type Entry =
  | { type: 'start'; pid: number; thread: number }
  /** It started a worker thread, which should tell that it is being watched. */
  | { type: 'worker'; pid: number; thread: number }
  /** It started a Node.js process that can't be watched. */
  | { type: 'escaped'; script: string | null }
  | { type: 'host'; id: number; name: string; local: boolean }
  /** Something started to be sent. */
  | { type: 'open'; id: number }
  /** It has been read to its end. */
  | { type: 'close'; id: number }
  | { type: 'found'; id: number; finding: Finding }
  | { type: 'unread'; id: number; reason: string }
  | { type: 'end' }
  /** It could not watch its process. */
  | { type: 'failed'; reason: string }

export const FOLDER_VARIABLE = 'WHOKNOWS_DIR'
export const SETTINGS_FILE = 'settings.json'
const EXTENSION = '.log'

export interface Settings {
  tracked: Tracked[]
}

export const readSettings = (folder: string): Settings =>
  JSON.parse(readFileSync(join(folder, SETTINGS_FILE), 'utf8')) as Settings

/** Opens the file of this thread. */
export function createLog(folder: string): (entry: Entry) => void {
  const file = openSync(join(folder, `${randomUUID()}${EXTENSION}`), 'ax', 0o600)
  return (entry) => void writeSync(file, `${JSON.stringify(entry)}\n`)
}

/** Reads what is new in the files each time it is called. */
export class LogReader {
  readonly #folder: string
  readonly #files = new Map<string, { position: number; rest: Buffer }>()

  constructor(folder: string) {
    this.#folder = folder
  }

  /** Every entry comes with the name of the file it is from. */
  *read(): Generator<[file: string, entry: Entry]> {
    for (const name of readdirSync(this.#folder)) {
      if (!name.endsWith(EXTENSION)) continue
      const state = this.#files.get(name) ?? { position: 0, rest: Buffer.alloc(0) }
      this.#files.set(name, state)
      const file = openSync(join(this.#folder, name), 'r')
      try {
        const buffer = Buffer.alloc(64 * 1024)
        for (let size; (size = readSync(file, buffer, 0, buffer.length, state.position));) {
          state.position += size
          const bytes = Buffer.concat([state.rest, buffer.subarray(0, size)])
          // What comes after the last line break is still being written.
          const end = bytes.lastIndexOf('\n') + 1
          state.rest = bytes.subarray(end)
          for (const line of bytes.toString('utf8', 0, end).split('\n')) {
            if (line) yield [name, JSON.parse(line) as Entry]
          }
        }
      } finally {
        closeSync(file)
      }
    }
  }
}
