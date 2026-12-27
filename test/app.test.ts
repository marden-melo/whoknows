import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { suite, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  app,
  execute,
  factsOf,
  folder,
  serveNothing,
  serveRaw,
  watch,
  whoknows,
} from './helpers.ts'

/** Runs the same app with and without the tool. */
async function compare(code: string) {
  const [alone, watched] = [
    await execute(process.execPath, app(code)),
    await whoknows(['--local', '--', process.execPath, ...app(code)]),
  ]
  assert.equal(watched.stdout, alone.stdout)
  assert.equal(watched.code, alone.code)
  // The report comes after everything that the app wrote. The trace of an error has one line more.
  const withoutTraces = (output: string) => output.replace(/^ +at .*\n/gm, '')
  assert.ok(withoutTraces(watched.stderr).startsWith(withoutTraces(alone.stderr)), watched.stderr)
  return { alone, watched }
}

const END = 'END-OF-REQUEST'
const SENDERS: [name: string, code: string][] = [
  [
    'http with a connection that is reused, in chunks and with trailers',
    `const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
     for (const size of [1, 1000, 100_000]) {
       const headers = { trailer: 'x-end' }
       const request = http.request(url, { method: 'POST', agent, headers })
       console.log(request.write('a'.repeat(size)), request.write(Buffer.alloc(size, 'é')))
       request.addTrailers({ 'x-end': 'yes' })
       request.end('${END}')
       const [response] = await once(request, 'response')
       console.log(response.statusCode, await text(response))
     }
     agent.destroy()`,
  ],
  [
    'fetch, compressed and as a stream',
    `async function* parts() { for (let i = 0; i < 50; i++) yield Buffer.alloc(5000, i) ; yield Buffer.from('${END}') }
     const answer = await fetch(url, { method: 'POST', body: parts(), duplex: 'half' })
     console.log(answer.status, await answer.text())
     const headers = { 'content-encoding': 'gzip', 'x-end': '${END}' }
     const body = zlib.gzipSync('maria@example.com')
     console.log(await (await fetch(url, { method: 'POST', body, headers })).text())`,
  ],
  [
    'a socket that writes text, bytes and lists, with pauses',
    `const socket = net.connect({ port: new URL(url).port, host: 'localhost', highWaterMark: 1000 })
     let drained = 0
     socket.on('drain', () => drained++)
     socket.cork()
     console.log(socket.write('POST / HTTP/1.1\\r\\n'), socket.write('é', 'latin1'), socket.write('ff00', 'hex'))
     socket.uncork()
     const memory = Buffer.alloc(5000, 1)
     await new Promise((done) => socket.write(memory, done))
     memory.fill(2)
     console.log(socket.write(memory), socket.writableLength > 0)
     socket.write('${END}')
     await once(socket, 'data')
     console.log(drained > 0, socket.bytesWritten)
     socket.destroy()`,
  ],
]

const IMPORTS = `import http from 'node:http'; import net from 'node:net'; import zlib from 'node:zlib'
  import { once } from 'node:events'; import { text } from 'node:stream/consumers'`

suite('the app does not change', { concurrency: 4 }, () => {
  for (const [name, code] of SENDERS) {
    test(`the server gets the same bytes: ${name}`, async () => {
      const { port, received } = await serveRaw()
      await compare(`${IMPORTS}\nconst url = 'http://localhost:${port}/'\n${code}`)
      assert.equal(received.length % 2, 0)
      const half = received.length / 2
      const [alone, watched] = [received.slice(0, half), received.slice(half)]
      assert.ok(alone.length > 0 && alone[0]!.length > 0)
      for (const [index, bytes] of alone.entries()) assert.ok(bytes.equals(watched[index]!), name)
    })
  }

  test('what was sent is read at once, even if nothing else happens in the app', async () => {
    const port = await serveNothing()
    const request = `POST / HTTP/1.1\\r\\nHost: localhost:${port}\\r\\nContent-Length: 17\\r\\n\\r\\nmaria@example.com`
    const idle = `require('net').createServer().listen(0)
      const socket = require('net').connect(${port}, 'localhost')
      setTimeout(() => socket.write('${request}'), 500)`
    const { report } = await watch(`
      import { spawn } from 'node:child_process'
      import { readdirSync, readFileSync } from 'node:fs'
      const child = spawn(process.execPath, ['--eval', ${JSON.stringify(idle)}])
      const folder = process.env.WHOKNOWS_DIR
      const until = async (word, seconds) => {
        const has = () => readdirSync(folder).some((name) => readFileSync(folder + '/' + name, 'utf8').includes(word))
        for (let round = 0; round < seconds * 20 && !has(); round++) await new Promise((done) => setTimeout(done, 50))
      }
      await until('"open"', 60)
      await until('"found"', 4)
      child.kill('SIGKILL')`)
    assert.deepEqual(factsOf(report, port)[0], 'email body')
  })

  test('its errors', async () => {
    const { port } = await serveRaw('nonsense\r\n\r\n')
    const { alone } = await compare(`${IMPORTS}
      const show = (error) => console.log(error.name, error.code, error.message, error.cause?.code)
      const url = 'http://localhost:${port}/'
      await once(http.get('http://localhost:1'), 'error').then(([error]) => show({ name: error.name, code: error.code }))
      await fetch('http://localhost:1').catch(show)
      await fetch(url, { method: 'POST', body: '${END}' }).catch(show)
      await fetch(url, { method: 'POST', body: 'x', signal: AbortSignal.timeout(100) }).catch(show)
      await fetch('http://name.invalid').catch((error) => console.log(error.message))
      for (const wrong of [() => net.connect({}), () => new net.Socket().write(5), () => http.request('x:')]) {
        try { wrong() } catch (error) { show(error) }
      }
      const socket = new net.Socket()
      socket.on('error', show)
      socket.write('early')
      await new Promise((done) => socket.on('close', done))
      throw new TypeError('the end')`)
    assert.equal(alone.code, 1)
    assert.match(alone.stdout, /ERR_INVALID_ARG_TYPE/)
  })

  test('what it can see of Node.js', async () => {
    await compare(
      `${IMPORTS}
      import http2, { connect } from 'node:http2'
      import tls from 'node:tls'
      import dgram from 'node:dgram'
      const all = [
        net.Socket.prototype.connect, net.Socket.prototype._writeGeneric,
        net.Socket.prototype._destroy, tls.connect, http2.connect, dgram.Socket.prototype.send,
      ]
      console.log(all.map((item) => [item.name, item.length]), connect === http2.connect)
      console.log(all.map((item) => Object.getOwnPropertySymbols(item).map(String)))
      console.log(process.execArgv, process.argv.length)`.replace(', require === undefined', ''),
    )
  })

  test('its exit code and signals', async () => {
    assert.equal((await compare('process.exit(7)')).alone.code, 7)
    if (process.platform === 'win32') return
    const killed = `process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000)`
    const { code } = await whoknows(['--', process.execPath, ...app(killed)])
    assert.equal(code, 128 + 15)
  })

  test('replaced timers do not stop the report', async () => {
    const { port } = await serveRaw()
    const { report } = await watch(`${IMPORTS}
      globalThis.setImmediate = () => { throw new Error('fake') }
      const url = 'http://localhost:${port}/${END}?a=maria@example.com'
      await (await fetch(url)).text()`)
    assert.deepEqual(factsOf(report, port), ['email url a'])
  })
})

test('memory stays within the limit with a big body', async () => {
  const port = await serveNothing()
  const { report, stderr } = await watch(`
    import http from 'node:http'
    import { once } from 'node:events'
    let most = 0
    const piece = Buffer.alloc(1024 * 1024, 'x ')
    const requests = Array.from({ length: 4 }, () => http.request('http://localhost:${port}/', { method: 'POST' }))
    for (const request of requests) request.on('error', () => {})
    for (let index = 0; index < 25; index++) {
      for (const request of requests) {
        if (!request.write(piece)) await once(request, 'drain')
      }
      most = Math.max(most, process.memoryUsage().arrayBuffers)
    }
    console.error(Math.round(most / 1024 / 1024))
    process.exit()`)
  assert.deepEqual(factsOf(report, port), ['? a body over 5 MB'])
  // 100 MB went out. Four bodies of up to 5 MB are kept, besides what the app itself holds.
  assert.ok(Number(stderr) < 60, stderr)
})

test('a process that is killed in the middle is not called clean', async () => {
  const { port } = await serveRaw()
  const { report } = await watch(`
    import http from 'node:http'
    const request = http.request('http://localhost:${port}/', { method: 'POST' })
    request.on('error', () => {})
    request.write('{"email":"maria@exam', () => process.kill(process.pid, 'SIGKILL'))`)
  assert.deepEqual(factsOf(report, port), [
    '? something that was still being read when the process ended',
  ])
})

suite('privacy', () => {
  const VALUES = ['maria@example.com', '4242424242424242', '529.982.247-25', 'my-secret-value']
  /** Looks for a value, or for a good part of it, in everything that came out. */
  const check = (text: string, where: string) => {
    // Shorter pieces of the numbers can be in a port or in the id of a process.
    for (const value of [...VALUES, 'maria', '424242', '529.', 'secret', 'example.com']) {
      assert.ok(!text.includes(value), `${value} is in ${where}: ${text}`)
    }
  }

  test('no value is printed, saved or written to the temporary files', async () => {
    const { port } = await serveRaw()
    const saved = join(folder, 'privacy.json')
    const code = `
      import { readdirSync, readFileSync } from 'node:fs'
      import { join } from 'node:path'
      const values = ${JSON.stringify(VALUES)}
      const body = JSON.stringify({ values, nested: Object.fromEntries(values.map((v) => [v, { v }])), end: '${END}' })
      const url = 'http://localhost:${port}/' + encodeURIComponent(values[0]) + '?' + new URLSearchParams(values.map((v) => [v, v]))
      const headers = { 'x-user': values.join(), authorization: 'Basic ' + btoa(values.join()) }
      await (await fetch(url, { method: 'POST', body, headers })).text()
      await new Promise((done) => setTimeout(done, 500))
      const folder = process.env.WHOKNOWS_DIR
      for (const name of readdirSync(folder)) {
        if (name.endsWith('.log')) console.log(readFileSync(join(folder, name), 'utf8'))
      }`
    const command = ['--', process.execPath, ...app(code)]
    const options = ['--local', '--live', '--save', saved, '--track', 'mine=my-secret-value']
    const { stdout, stderr } = await whoknows([...options, ...command])
    assert.match(stdout, /"found"/)
    assert.match(stderr, /mine/)
    check(stdout, 'the temporary files')
    check(stderr, 'the output')
    check(readFileSync(saved, 'utf8'), 'the saved file')
    const { report } = await watch(code, ['--track', 'mine=my-secret-value'])
    check(JSON.stringify(report), 'the JSON')
    assert.ok(factsOf(report, port).length > 5)
  })

  test('data in the name of a host or of a header is found, and not printed', async () => {
    const { port } = await serveRaw()
    const { report } = await watch(`
      import net from 'node:net'
      import { once } from 'node:events'
      const socket = net.connect(${port}, 'localhost')
      socket.write('GET http://52998224725.shop.example.org/ HTTP/1.1\\r\\nmaria@example.com: maria@example.com\\r\\nx-end: ${END}\\r\\n\\r\\n')
      await once(socket, 'data')
      socket.destroy()`)
    assert.deepEqual(factsOf(report, '***.example.org'), ['cpf url', 'email header *'])
  })

  test('it makes no connection of its own', async () => {
    const guard = join(folder, 'guard.mjs')
    const calls = join(folder, 'calls.txt')
    writeFileSync(calls, '')
    writeFileSync(
      guard,
      `import { appendFileSync } from 'node:fs'
       import dgram from 'node:dgram'; import dns from 'node:dns'; import net from 'node:net'
       appendFileSync(${JSON.stringify(calls)}, 'ready ')
       const note = (owner, name) => {
         const original = owner[name]
         owner[name] = function (...args) {
           appendFileSync(${JSON.stringify(calls)}, name + ' ')
           return Reflect.apply(original, this, args)
         }
       }
       note(net.Socket.prototype, 'connect'); note(dgram.Socket.prototype, 'send')
       note(dns, 'lookup'); note(dns, 'resolve')`,
    )
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(guard)}` }
    const run = (code: string) =>
      whoknows(['--live', '--track', 'abcdef', '--', process.execPath, ...app(code)], { env })
    await run('')
    // The guard was there in the tool and in the app, and saw nothing.
    assert.equal(readFileSync(calls, 'utf8'), 'ready ready ')
    const { port } = await serveRaw()
    await run(
      `import net from 'node:net'; net.connect(${port}, 'localhost', function () { this.destroy() })`,
    )
    assert.match(readFileSync(calls, 'utf8'), /connect/)
  })
})
