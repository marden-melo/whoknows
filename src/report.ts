import type { Finding } from './content.ts'
import type { Entry } from './log.ts'

export interface HostReport {
  host: string
  /** Whether it is this same computer. */
  local: boolean
  /** How many requests, messages or connections with other protocols went there. */
  sent: number
  found: Finding[]
  /** What could not be read. Empty when everything that was sent was read. */
  notInspected: string[]
}

export interface Report {
  format: 1
  hosts: HostReport[]
}

const WORKER = '(a worker thread)'
const OWN_ENV = 'the app started it with an env that leaves out NODE_OPTIONS'

/** Puts together what all the processes and threads have told. */
export class Collector {
  readonly #hosts = new Map<string, HostReport>()
  readonly #threads = new Map<string, Thread>()
  /** The worker threads that were created, and all that said that they are watched. */
  readonly #workers = new Set<string>()
  readonly #started = new Set<string>()
  /** Why some process could not be watched. */
  failure: string | undefined

  /** Returns what is new in the report. */
  add(file: string, entry: Entry): News | undefined {
    let thread = this.#threads.get(file)
    if (!thread) this.#threads.set(file, (thread = { hosts: new Map(), open: new Map() }))
    if (entry.type === 'start') {
      thread.pid = entry.pid
      this.#started.add(`${entry.pid} ${entry.thread}`)
    } else if (entry.type === 'worker') this.#workers.add(`${entry.pid} ${entry.thread}`)
    else if (entry.type === 'escaped') {
      this.addUnwatched(`(child process ${entry.script ?? 'of node'})`, OWN_ENV)
    } else if (entry.type === 'end') thread.pid = undefined
    else if (entry.type === 'failed') this.failure = entry.reason
    else if (entry.type === 'host') {
      const { name, local } = entry
      const host = this.#hosts.get(name) ?? {
        ...{ host: name, local, sent: 0, found: [], notInspected: [] },
      }
      this.#hosts.set(name, host)
      thread.hosts.set(entry.id, host)
    } else return this.#addToHost(thread, thread.hosts.get(entry.id)!, entry)
    return undefined
  }

  #addToHost(
    thread: Thread,
    host: HostReport,
    entry: Extract<Entry, { type: 'open' | 'close' | 'found' | 'unread' }>,
  ): News | undefined {
    const open = thread.open.get(host) ?? 0
    if (entry.type === 'open') {
      host.sent++
      thread.open.set(host, open + 1)
    } else if (entry.type === 'close') thread.open.set(host, open - 1)
    else if (entry.type === 'unread') {
      if (host.notInspected.includes(entry.reason)) return undefined
      host.notInspected.push(entry.reason)
      return { host, reason: entry.reason }
    } else {
      const { finding } = entry
      const key = JSON.stringify(finding)
      if (host.found.some((item) => JSON.stringify(item) === key)) return undefined
      host.found.push(finding)
      return { host, finding }
    }
    return undefined
  }

  /** Adds something that ran without being watched. It has a line, because it is not clean. */
  addUnwatched(name: string, reason: string): void {
    this.#hosts.set(name, { host: name, local: false, sent: 0, found: [], notInspected: [reason] })
  }

  /** The processes that have not said that they ended. */
  get running(): number[] {
    return [...this.#threads.values()].flatMap(({ pid }) => pid ?? [])
  }

  /** Undefined when no process was watched. */
  finish(): Report | undefined {
    if (!this.#threads.size) return undefined
    if ([...this.#workers].some((worker) => !this.#started.has(worker))) {
      this.addUnwatched(WORKER, OWN_ENV)
    }
    for (const { open } of this.#threads.values()) {
      for (const [host, count] of open) {
        const reason = 'something that was still being read when the process ended'
        if (count > 0 && !host.notInspected.includes(reason)) host.notInspected.push(reason)
      }
    }
    const hosts = [...this.#hosts.values()].sort((a, b) => compare(a.host, b.host))
    for (const { found, notInspected } of hosts) {
      found.sort((a, b) => compare(placeOf(a), placeOf(b)))
      notInspected.sort(compare)
    }
    return { format: 1, hosts }
  }
}

interface Thread {
  /** Undefined after it has ended. */
  pid?: number | undefined
  hosts: Map<number, HostReport>
  /** How much of what went to each host is still being read. */
  open: Map<HostReport, number>
}

export interface News {
  host: HostReport
  finding?: Finding
  reason?: string
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const placeOf = ({ kind, part, field, as }: Finding) => [kind, part, field, as].join(' ')
