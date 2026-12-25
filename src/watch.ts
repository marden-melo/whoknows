import childProcess, { ChildProcess } from 'node:child_process'
import dgram from 'node:dgram'
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2'
import { syncBuiltinESMExports } from 'node:module'
import net, { type Socket } from 'node:net'
import tls, { type TLSSocket } from 'node:tls'
import { basename } from 'node:path'
import { threadId, type Worker } from 'node:worker_threads'
import { safeName, Scanner, type Finding } from './content.ts'
import { createLog, FOLDER_VARIABLE, readSettings, type Entry } from './log.ts'
import { findKinds } from './kinds.ts'
import { createTracker, type Tracker } from './track.ts'
import {
  Conversation,
  isLocal,
  parseAuthority,
  Request,
  type Context,
  type Destination,
  type Target,
} from './wire.ts'

// Kept from the start, because tests often replace the timers of the app.
const { setImmediate } = globalThis

/** After this many names in the same place of the same host, the name is left out. */
const MAX_FIELDS = 25

/** Starts watching this thread, if the command line asked for it. */
export function start(): void {
  const folder = process.env[FOLDER_VARIABLE]
  if (!folder) return
  const { tracked } = readSettings(folder)
  const log = createLog(folder)
  const queue = createQueue()
  const tracker = createTracker(tracked)
  const context: Context = {
    scanner: new Scanner(tracker),
    destination: createDestinations(log, tracker),
    later: queue.add,
  }
  log({ type: 'start', pid: process.pid, thread: threadId })
  let endSockets: () => void
  try {
    endSockets = watchSockets(context)
    watchHttp2(context)
    watchDatagrams(context)
    watchProcesses(log)
    syncBuiltinESMExports()
  } catch (error) {
    log({ type: 'failed', reason: (error as Error).message })
    return
  }
  process.on('exit', () => {
    quietly(endSockets)
    queue.flush()
    quietly(() => log({ type: 'end' }))
  })
}

/** Runs one action at a time, between the events of the app. */
function createQueue() {
  const waiting: (() => void)[] = []
  let isScheduled = false
  const schedule = () => {
    isScheduled = true
    // Not with unref(): in an idle server, it would then wait for the next request.
    setImmediate(() => {
      isScheduled = false
      const action = waiting.shift()
      if (waiting.length) schedule()
      if (action) quietly(action)
    })
  }
  return {
    add: (action: () => void) => {
      waiting.push(action)
      if (!isScheduled) schedule()
    },
    flush: () => {
      for (let action; (action = waiting.shift());) quietly(action)
    },
  }
}

/** Writes each host, and each new thing about it, once. */
function createDestinations(log: (entry: Entry) => void, tracker: Tracker): Context['destination'] {
  const known = new Map<string, Destination>()
  return (target) => {
    const { name, kinds } = hideData(describeTarget(target), tracker)
    let destination = known.get(name)
    if (!destination) {
      const id = known.size
      log({ type: 'host', id, name, local: isLocal(target) })
      known.set(name, (destination = createDestination(id, log)))
      for (const kind of kinds) destination.found({ kind, part: 'url', field: null, as: null })
    }
    return destination
  }
}

/** Data can be in the name of the host too, as in `my-user.example.com`. */
function hideData(name: string, tracker: Tracker): { name: string; kinds: string[] } {
  const labels = name.split('.')
  const own = labels.slice(0, -2).join('.')
  // Documents have no punctuation there.
  const kinds = [...findKinds(own, 'cpf iban'), ...tracker(own).map((item) => item.name)]
  // Not `*`, which stands for any name in the file of accepted data.
  return { name: kinds.length ? `***.${labels.slice(-2).join('.')}` : name, kinds }
}

function createDestination(id: number, log: (entry: Entry) => void): Destination {
  const seen = new Set<string>()
  const fields = new Map<string, number>()
  const isNew = (key: string) => !seen.has(key) && Boolean(seen.add(key))
  return {
    opened: () => log({ type: 'open', id }),
    closed: () => log({ type: 'close', id }),
    unread: (reason) => {
      if (isNew(reason)) log({ type: 'unread', id, reason })
    },
    found: (original) => {
      const { kind, part, as } = original
      const place = JSON.stringify([kind, part, as])
      const count = fields.get(place) ?? 0
      const finding: Finding = count < MAX_FIELDS ? original : { ...original, field: null }
      if (!isNew(`${place} ${finding.field}`)) return
      fields.set(place, count + 1)
      log({ type: 'found', id, finding })
    },
  }
}

/** The name in the report. The port is only there when it is not the usual one. */
function describeTarget({ host, port }: Target): string {
  if (host === null) return 'local socket'
  const name = host
    .toLowerCase()
    .replace(/[\p{C}\s]/gu, '')
    .replace(/\.$/, '')
  if (port === null || port === 443 || port === 80) return name
  return name.includes(':') ? `[${name}]:${port}` : `${name}:${port}`
}

interface Connection {
  target: Target
  /** It goes through another socket, which can belong to a proxy. */
  isInside: boolean
  /** Undefined until the first byte. */
  conversation?: Conversation
  /** Given by the app before the TLS connection was accepted. If it is refused, they never leave. */
  early?: Uint8Array[] | undefined
}

/** The parts of `net` that are not in its documentation, checked before they are used. */
interface Internals {
  _writeGeneric: (writev: boolean, data: unknown, encoding: string, callback?: unknown) => unknown
  _destroy: Socket['_destroy']
  _tlsOptions?: { isServer?: boolean }
  _secureEstablished?: boolean
  _handle?: { _parentWrap?: { stream?: unknown } } | null
  servername?: unknown
}

/**
 * Watches the bytes that each connection of the app is given to send. TLS connections are sockets
 * too, and what they are given is not encrypted yet. This is below every HTTP library, so it does
 * not matter which one the app uses.
 */
function watchSockets(context: Context): () => void {
  const prototype = net.Socket.prototype as unknown as Internals & Pick<Socket, 'connect'>
  const { _writeGeneric: write, _destroy: destroy, connect } = prototype
  if (typeof write !== 'function' || typeof destroy !== 'function') {
    throw new Error('This version of Node.js has other internals.')
  }
  const connections = new WeakMap<object, Connection>()
  const active = new Set<Conversation>()
  /** Sockets that only carry the encrypted bytes of another one. */
  const carriers = new WeakSet<object>()

  const open = (socket: object, target: Target): Connection => {
    const connection: Connection = { target, isInside: false }
    connections.set(socket, connection)
    return connection
  }

  prototype.connect = like(connect, function (this: Socket, ...args: unknown[]) {
    quietly(() => open(this, readTarget(args)))
    return Reflect.apply(connect, this, args) as Socket
  } as typeof connect)

  /** A TLS connection over a socket that was already there, as with STARTTLS and proxies. */
  const adopt = (socket: Internals): Connection | undefined => {
    if (!socket._tlsOptions || socket._tlsOptions.isServer) return undefined
    const wrap = socket._handle?._parentWrap
    const below = (wrap?.stream ?? wrap) as object | undefined
    const outer = below && connections.get(below)?.target
    const connection = open(socket, outer ?? { host: 'unknown host', port: null })
    connection.isInside = true
    return connection
  }

  const send = (socket: Socket, connection: Connection, chunks: Uint8Array[]) => {
    if (!connection.conversation) {
      connection.target = nameServer(connection, (socket as { servername?: unknown }).servername)
      const tunneled = (next: Target) => (connection.target = next)
      connection.conversation = new Conversation({ ...context, tunneled }, connection.target)
      active.add(connection.conversation)
    }
    try {
      for (const chunk of chunks) connection.conversation.write(chunk)
    } catch {
      const to = context.destination(connection.target)
      to.opened()
      to.unread('content that could not be read')
      to.closed()
    }
  }

  const receive = (socket: Socket & Internals, connection: Connection, chunks: Uint8Array[]) => {
    if (socket._secureEstablished !== false) return send(socket, connection, chunks)
    const early = (connection.early ??= [])
    if (!early.length) {
      socket.once('secure', () => {
        connection.early = undefined
        if (!socket.destroyed) send(socket, connection, early)
      })
    }
    // Not copied: the app can't change them before Node.js says that they were written.
    early.push(...chunks)
  }

  prototype._writeGeneric = like(write, function (this: Socket & Internals, ...args) {
    // While it connects, Node.js keeps the data and calls this again.
    if (!this.connecting && !carriers.has(this)) {
      quietly(() => {
        const connection = connections.get(this) ?? adopt(this)
        if (connection) receive(this, connection, readChunks(args[0], args[1], args[2]))
      })
    }
    return Reflect.apply(write, this, args)
  })

  prototype._destroy = like(destroy, function (this: Socket, ...args) {
    quietly(() => {
      const conversation = connections.get(this)?.conversation
      if (conversation && active.delete(conversation)) conversation.end()
    })
    return Reflect.apply(destroy, this, args)
  })

  const { connect: connectTls } = tls
  tls.connect = like(connectTls, function (this: unknown, ...args: unknown[]) {
    quietly(() => {
      const options = args.find((item) => typeof item === 'object' && item !== null)
      const below = (options as { socket?: object } | undefined)?.socket
      if (below) carriers.add(below)
    })
    return Reflect.apply(connectTls, this, args)
  } as typeof connectTls)

  return () => {
    for (const conversation of active) quietly(() => conversation.end())
  }
}

/** The name that the app asked the server to prove, when it says more than the address. */
function nameServer({ target, isInside }: Connection, servername: unknown): Target {
  if (typeof servername !== 'string' || !servername || servername === target.host) return target
  if (isInside) return { host: servername, port: null }
  const isAddress = net.isIP(target.host ?? '') && !isLocal(target)
  return isAddress ? { ...target, host: servername } : target
}

/** Reads the arguments of `socket.connect` the way Node.js does. */
function readTarget(args: unknown[]): Target {
  // Node.js itself passes them already in a list.
  const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as unknown[]
  if (typeof first === 'object' && first !== null) {
    const { path, host, port } = first as { path?: unknown; host?: unknown; port?: unknown }
    if (path) return { host: null, port: null }
    return { host: String(host || 'localhost'), port: Number(port) || null }
  }
  if (typeof first === 'string' && !/^\s*\d+\s*$/.test(first)) return { host: null, port: null }
  return { host: typeof second === 'string' ? second : 'localhost', port: Number(first) || null }
}

function readChunks(writev: boolean, data: unknown, encoding: string): Uint8Array[] {
  const read = (chunk: unknown, name: string) =>
    typeof chunk === 'string' ? Buffer.from(chunk, name as BufferEncoding) : (chunk as Uint8Array)
  if (!writev) return [read(data, encoding)]
  return (data as { chunk: unknown; encoding: string }[]).map((item) =>
    // A list where everything is binary has the chunks themselves.
    item instanceof Uint8Array ? item : read(item.chunk, item.encoding),
  )
}

/** HTTP/2 goes from the streams straight to the native code, so it is watched there. */
function watchHttp2(context: Context): void {
  const { connect } = http2
  let isPrepared = false
  http2.connect = like(connect, function (this: unknown, ...args: unknown[]) {
    const session = Reflect.apply(connect, this, args) as ClientHttp2Session
    if (!isPrepared) {
      isPrepared = true
      // The class itself is not exported.
      quietly(() => watchSessions(Object.getPrototypeOf(session) as ClientHttp2Session, context))
    }
    return session
  } as typeof connect)
}

interface Sending {
  /** Undefined until the headers have left. */
  request: Request | undefined
  early: Uint8Array[]
  isOver: boolean
}

function watchSessions(prototype: ClientHttp2Session, context: Context): void {
  const { request } = prototype
  const requests = new WeakMap<object, Sending>()
  let isPrepared = false

  prototype.request = like(request, function (this: ClientHttp2Session, ...args) {
    const stream = Reflect.apply(request, this, args) as ClientHttp2Stream
    quietly(() => {
      if (!isPrepared) {
        isPrepared = true
        watchStreams(
          Object.getPrototypeOf(Object.getPrototypeOf(stream)) as StreamPrototype,
          requests,
        )
      }
      const headers = readHeaders(args[0])
      const find = (name: string) => headers.find((item) => item[0] === name)?.[1]
      const sending: Sending = { request: undefined, early: [], isOver: stream.writableEnded }
      requests.set(stream, sending)
      const begin = () => {
        // Node.js fills in what the app left out.
        const authority = stream.sentHeaders?.[':authority'] ?? find(':authority') ?? find('host')
        const target = parseAuthority(String(authority ?? ''), 443)
        const to = context.destination(target ?? readSessionTarget(this))
        sending.request = new Request(context, to, find(':path') ?? '/', headers)
        for (const chunk of sending.early.splice(0)) sending.request.write(chunk)
        if (sending.isOver) sending.request.end()
      }
      // If the connection fails, nothing has left.
      if (stream.pending) stream.once('ready', () => quietly(begin))
      else begin()
    })
    return stream
  } as typeof request)
}

type StreamPrototype = Pick<
  ClientHttp2Stream,
  '_write' | '_final' | '_destroy' | 'sendTrailers'
> & {
  _writev: NonNullable<ClientHttp2Stream['_writev']>
}

function watchStreams(prototype: StreamPrototype, requests: WeakMap<object, Sending>): void {
  const { _write: write, _writev: writev, _final: final, _destroy: destroy } = prototype
  const { sendTrailers } = prototype
  const add = (stream: object, isList: boolean, data: unknown, encoding: string) =>
    quietly(() => {
      const sending = requests.get(stream)
      if (!sending) return
      for (const chunk of readChunks(isList, data, encoding)) {
        if (sending.request) sending.request.write(chunk)
        else sending.early.push(chunk)
      }
    })
  const end = (stream: object) =>
    quietly(() => {
      const sending = requests.get(stream)
      if (!sending) return
      sending.isOver = true
      sending.request?.end()
    })
  prototype._write = like(write, function (this: object, ...args) {
    add(this, false, args[0], args[1])
    return Reflect.apply(write, this, args)
  })
  prototype._writev = like(writev, function (this: object, ...args) {
    add(this, true, args[0], '')
    return Reflect.apply(writev, this, args)
  })
  prototype._final = like(final, function (this: object, ...args) {
    end(this)
    return Reflect.apply(final, this, args)
  })
  prototype.sendTrailers = like(sendTrailers, function (this: object, ...args) {
    Reflect.apply(sendTrailers, this, args)
    quietly(() => requests.get(this)?.request?.trailers(readHeaders(args[0])))
  })
  prototype._destroy = like(destroy, function (this: object, ...args) {
    end(this)
    return Reflect.apply(destroy, this, args)
  })
}

/** Takes headers as an object or as a flat list of names and values. */
function readHeaders(given: unknown): [string, string][] {
  const pairs: [string, unknown][] = Array.isArray(given)
    ? given.flatMap((name, index) => (index % 2 ? [] : [[String(name), given[index + 1]]]))
    : Object.entries((given ?? {}) as object)
  return pairs.map(([name, value]) => [name.toLowerCase(), String(value)])
}

function readSessionTarget(session: ClientHttp2Session): Target {
  const { servername, remoteAddress, remotePort } = session.socket as TLSSocket & {
    servername?: string
  }
  return { host: servername || remoteAddress || 'unknown host', port: remotePort ?? null }
}

/** UDP has no requests to read, but its destinations count. */
function watchDatagrams(context: Context): void {
  const { send } = dgram.Socket.prototype
  const reported = new Set<string>()
  dgram.Socket.prototype.send = like(send, function (this: dgram.Socket, ...args: unknown[]) {
    quietly(() => {
      const target = readDatagramTarget(this, args)
      const key = describeTarget(target)
      if (reported.has(key)) return
      reported.add(key)
      const to = context.destination(target)
      to.opened()
      to.unread('UDP traffic')
      to.closed()
    })
    Reflect.apply(send, this, args)
  } as typeof send)
}

/** `send(message[, offset, length][, port][, address][, callback])` */
function readDatagramTarget(socket: dgram.Socket, args: unknown[]): Target {
  try {
    const { address, port } = socket.remoteAddress()
    return { host: address, port }
  } catch {
    // It is not a connected socket, so the destination is in the arguments.
  }
  const address = args.slice(1).find((item) => typeof item === 'string')
  const port = args.slice(1).findLast((item) => typeof item === 'number')
  return { host: address ?? 'localhost', port: port ?? null }
}

/**
 * A process or a thread gets the preload from its environment. When the app gives it another one,
 * nobody watches it, and the report has to say so.
 */
function watchProcesses(log: (entry: Entry) => void): void {
  process.on('worker', (worker: Worker) =>
    quietly(() => log({ type: 'worker', pid: process.pid, thread: worker.threadId })),
  )
  const check = (program: unknown, args: unknown, env: string[]) => {
    const isNode =
      program === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/i.test(String(program))
    const isWatched =
      env.some((item) => item.startsWith(`${FOLDER_VARIABLE}=`)) &&
      env.some((item) => /^NODE_OPTIONS=.*preload\.c[jt]s/i.test(item))
    if (isNode && !isWatched) log({ type: 'escaped', script: findScript(args) })
  }

  const prototype = ChildProcess.prototype as unknown as {
    spawn: (options: { file?: unknown; args?: unknown; envPairs?: string[] }) => unknown
  }
  const { spawn } = prototype
  prototype.spawn = like(spawn, function (this: unknown, ...args) {
    quietly(() => {
      const { file, args: list, envPairs } = args[0]
      if (envPairs) check(file, list, envPairs)
    })
    return Reflect.apply(spawn, this, args)
  })

  for (const name of ['spawnSync', 'execFileSync', 'execSync'] as const) {
    const original = childProcess[name] as (...args: unknown[]) => unknown
    const wrapper = like(original, function (this: unknown, ...args: unknown[]) {
      quietly(() => {
        const isOptions = (item: unknown) => typeof item === 'object' && !Array.isArray(item)
        const { env } = (args.slice(1).find(isOptions) ?? {}) as { env?: NodeJS.ProcessEnv }
        const pairs = Object.entries(env ?? process.env).map(([key, value]) => `${key}=${value}`)
        // A command for the shell starts with the name of the program.
        const words = name === 'execSync' ? String(args[0]).trim().split(' ') : undefined
        check(words?.[0] ?? args[0], words ?? args[1], pairs)
      })
      return Reflect.apply(original, this, args)
    })
    Object.assign(childProcess, { [name]: wrapper })
  }
}

/** The name of the file that Node.js was asked to run, to say which process it was. */
function findScript(args: unknown): string | null {
  if (!Array.isArray(args)) return null
  const isScript = (item: unknown, index: number) =>
    /^[^-].*\.[cm]?[jt]s$/.test(String(item)) &&
    !/^(?:-r|--require|--import|--(?:experimental-)?loader)$/.test(String(args[index - 1]))
  const script = args.find(isScript) as string | undefined
  return script === undefined ? null : safeName(basename(script))
}

/** Gives a wrapper the name and length of the function it stands for. */
function like<T extends (...args: never[]) => unknown>(original: T, wrapper: T): T {
  for (const property of ['name', 'length'] as const) {
    Object.defineProperty(wrapper, property, { value: original[property], configurable: true })
  }
  return wrapper
}

function quietly(action: () => void): void {
  try {
    action()
  } catch {
    // The app matters more than the report.
  }
}
