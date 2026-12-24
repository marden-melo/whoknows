import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createSecureServer } from 'node:http2'
import net, { type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Report } from '../src/report.ts'
import { createCertificate } from './certificate.ts'

export const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const project = fileURLToPath(new URL('..', import.meta.url))

export const folder = mkdtempSync(join(tmpdir(), 'whoknows-test-'))
const { key, cert } = createCertificate()
const ca = join(folder, 'ca.pem')
writeFileSync(ca, cert)

const servers: Server[] = []
const sockets = new Set<Socket>()
after(() => {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
  // On Windows a file that something still has open can't be deleted. The system cleans it later.
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10 })
  } catch {
    // It has nothing that matters.
  }
})

async function listen(server: Server): Promise<number> {
  servers.push(server)
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket)).on('error', () => {})
  })
  // No fixed ports, and no assumption about which family `localhost` is.
  await once(server.listen(0), 'listening')
  server.unref()
  return (server.address() as AddressInfo).port
}

/** A server for HTTP/1 and HTTP/2 over TLS that answers with what it got. */
export function serveTls(): Promise<number> {
  const server = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      response.setHeader('x-version', request.httpVersion)
      response.end(Buffer.concat(chunks))
    })
  })
  server.on('sessionError', () => {}).on('tlsClientError', () => {})
  return listen(server as unknown as Server)
}

/** A server that keeps the raw bytes it gets and gives the same answer to each request. */
export async function serveRaw(answer = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok') {
  const received: Buffer[] = []
  const server = net.createServer((socket) => {
    const index = received.push(Buffer.alloc(0)) - 1
    let answered = 0
    socket.on('data', (chunk) => {
      received[index] = Buffer.concat([received[index]!, chunk])
      const requests = received[index].toString('latin1').split('END-OF-REQUEST').length - 1
      for (; answered < requests; answered++) socket.write(answer)
    })
  })
  return { port: await listen(server), received }
}

/** A server that takes everything and never answers. */
export const serveNothing = (): Promise<number> =>
  listen(net.createServer((socket) => socket.resume()))

export interface Options {
  env?: Record<string, string>
  cwd?: string
}

/** Runs a program to its end and returns what it printed. */
export async function execute(program: string, args: string[], { env, cwd }: Options = {}) {
  const child = spawn(program, args, {
    // From here, the apps in the tests find the packages of this project.
    cwd: cwd ?? project,
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: ca,
      NODE_OPTIONS: '',
      NODE_TEST_CONTEXT: undefined,
      NO_COLOR: '1',
      FORCE_COLOR: undefined,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const [stdout, stderr] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    child.exitCode === null && child.signalCode === null && once(child, 'exit'),
  ])
  return { stdout, stderr, code: child.exitCode, signal: child.signalCode }
}

/** Arguments that make Node.js run this code as an app. */
export const app = (code: string) => ['--input-type=module', '--eval', code]

export const whoknows = (args: string[], options?: Options) =>
  execute(process.execPath, [cli, ...args], options)

/** Runs the code under the command line and returns the report. */
export async function watch(code: string, args: string[] = [], options?: Options) {
  const command = ['--json', '--local', ...args, '--', process.execPath, ...app(code)]
  const result = await whoknows(command, options)
  assert.match(result.stdout, /^\{/, result.stderr)
  return { ...result, report: JSON.parse(result.stdout) as Report }
}

/** What the report says about a host, in short. */
export function factsOf(report: Report, name: string | number): string[] {
  const host = report.hosts.find((item) => item.host === name || item.host.endsWith(`:${name}`))
  assert.ok(host, `${name} is not in ${JSON.stringify(report)}`)
  return [
    ...host.found.map(({ kind, part, field, as }) =>
      [kind, part, field, as].filter((item) => item !== null).join(' '),
    ),
    ...host.notInspected.map((reason) => `? ${reason}`),
  ]
}
