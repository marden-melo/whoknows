import assert from 'node:assert/strict'
import { suite, test } from 'node:test'
import { factsOf, serveRaw, serveTls, watch } from './helpers.ts'

const DATA = `const data = JSON.stringify({ user: { email: 'maria@example.com' } })
  const headers = { 'content-type': 'application/json' }`
const FOUND = ['email body user.email']

/** Every way in which a Node.js app usually sends a request, against a real TLS server. */
const clients: [name: string, code: string][] = [
  ['fetch', `await (await fetch(url, { method: 'POST', body: data })).text()`],
  [
    'fetch with a stream',
    `const body = new Blob([data]).stream()
     await (await fetch(url, { method: 'POST', body, duplex: 'half' })).text()`,
  ],
  [
    'https',
    `import https from 'node:https'
     await new Promise((done) => {
       const request = https.request(url, { method: 'POST' }, (r) => r.resume().on('end', done))
       request.write(data.slice(0, 20))
       request.end(data.slice(20))
     })`,
  ],
  [
    'undici',
    `import { request } from 'undici'
     await (await request(url, { method: 'POST', body: data })).body.text()`,
  ],
  ['axios', `import axios from 'axios'; await axios.post(url, data, { headers })`],
  [
    'axios with fetch',
    `import axios from 'axios'; await axios.post(url, data, { headers, adapter: 'fetch' })`,
  ],
  [
    'HTTP/2',
    `import { connect } from 'node:http2'
     const session = connect(url)
     const stream = session.request({ ':method': 'POST', ':path': '/' })
     stream.write(data.slice(0, 20))
     stream.end(data.slice(20))
     for await (const _ of stream);
     session.close()`,
  ],
  [
    'HTTP/2 with a promise',
    `import http2 from 'node:http2'
     import { promisify } from 'node:util'
     const session = await promisify(http2.connect)(url)
     const stream = session.request({ ':method': 'POST', ':path': '/' })
     stream.end(data)
     for await (const _ of stream);
     session.close()
     const refused = await promisify(http2.connect)('https://localhost:1').catch(({ code }) => code)
     if (refused !== 'ECONNREFUSED') throw new Error(refused)`,
  ],
  [
    'undici with HTTP/2',
    `import { Agent, request } from 'undici'
     const dispatcher = new Agent({ allowH2: true })
     const answer = await request(url, { method: 'POST', body: data, dispatcher })
     await answer.body.text()
     if (answer.headers['x-version'] !== '2.0') throw new Error('not HTTP/2')
     await dispatcher.close()`,
  ],
  [
    'a socket',
    `import tls from 'node:tls'
     const { port } = new URL(url)
     const socket = tls.connect({ port, host: 'localhost', ALPNProtocols: ['http/1.1'] })
     const head = 'POST / HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n'
     socket.end(head + 'Content-Length: ' + data.length + '\\r\\n\\r\\n' + data)
     for await (const _ of socket);`,
  ],
  [
    'a child process',
    `import { spawnSync } from 'node:child_process'
     const code = 'fetch(' + JSON.stringify(url) + ', ' + JSON.stringify({ method: 'POST', body: data }) + ')'
     spawnSync(process.execPath, ['--eval', code], { stdio: 'inherit' })`,
  ],
  [
    'a worker thread',
    `import { Worker } from 'node:worker_threads'
     const code = 'fetch(' + JSON.stringify(url) + ', ' + JSON.stringify({ method: 'POST', body: data }) + ')'
     new Worker(code, { eval: true })`,
  ],
]

suite('clients', { concurrency: 4 }, () => {
  for (const [name, code] of clients) {
    test(name, async () => {
      const port = await serveTls()
      const {
        report,
        code: exit,
        stderr,
      } = await watch(`const url = 'https://localhost:${port}/'\n${DATA}\n${code}`)
      assert.equal(exit, 0, stderr)
      assert.equal(stderr, '')
      assert.deepEqual(factsOf(report, port), FOUND)
      assert.equal(report.hosts.length, 1)
      assert.equal(report.hosts[0]!.sent, 1)
    })
  }

  test('the trailers of HTTP/2', async () => {
    const port = await serveTls()
    const { report, stderr } = await watch(`
      import { connect } from 'node:http2'
      const session = connect('https://localhost:${port}/')
      const stream = session.request({ ':method': 'POST' }, { waitForTrailers: true })
      stream.on('wantTrailers', () => stream.sendTrailers({ 'x-user': 'maria@example.com' }))
      stream.end('hello')
      for await (const _ of stream);
      session.close()`)
    assert.equal(stderr, '')
    assert.deepEqual(factsOf(report, port), ['email header x-user'])
  })

  test('ws, with compression and binary messages', async () => {
    const { report, stderr } = await watch(`
      import { WebSocket, WebSocketServer } from 'ws'
      const server = new WebSocketServer({ port: 0, perMessageDeflate: { threshold: 0 } })
      await new Promise((done) => server.on('listening', done))
      const client = new WebSocket('ws://localhost:' + server.address().port, {
        perMessageDeflate: { threshold: 0 },
      })
      await new Promise((done) => client.on('open', done))
      if (!client.extensions.includes('permessage-deflate')) throw new Error('not compressed')
      const text = 'a text that is repeated '.repeat(20)
      client.send(JSON.stringify({ text }))
      client.send(JSON.stringify({ text, email: 'maria@example.com' }))
      client.send(new Uint8Array([0, 1, 2, 255]))
      client.close()
      client.on('close', () => server.close())`)
    assert.equal(report.hosts.length, 1, stderr)
    const { host, sent } = report.hosts[0]!
    assert.deepEqual(factsOf(report, host), ['email message email', '? binary content'])
    assert.equal(sent, 4)
  })

  test('the WebSocket of Node.js', async () => {
    const { report, stderr } = await watch(`
      import { WebSocketServer } from 'ws'
      const server = new WebSocketServer({ port: 0 })
      await new Promise((done) => server.on('listening', done))
      const client = new WebSocket('ws://localhost:' + server.address().port)
      client.onopen = () => {
        client.send('{"email":"maria@example.com"}')
        client.close()
      }
      client.onclose = () => server.close()`)
    assert.equal(report.hosts.length, 1, stderr)
    assert.deepEqual(factsOf(report, report.hosts[0]!.host), ['email message email'])
  })

  test('nodemailer', async () => {
    const { report, stderr } = await watch(`
      import net from 'node:net'
      import nodemailer from 'nodemailer'
      const server = net.createServer((socket) => {
        let isMessage = false
        let text = ''
        socket.write('220 ready\\r\\n')
        socket.on('data', (data) => {
          // The end of the message can come in more than one piece.
          text += data
          if (isMessage ? !text.endsWith('\\r\\n.\\r\\n') : !text.endsWith('\\n')) return
          isMessage = /^DATA/.test(text)
          socket.write(isMessage ? '354 go\\r\\n' : /^QUIT/.test(text) ? '221 bye\\r\\n' : '250 ok\\r\\n')
          text = ''
        }).on('error', () => {})
      })
      await new Promise((done) => server.listen(0, done))
      const { port } = server.address()
      const transport = nodemailer.createTransport({ host: 'localhost', port, ignoreTLS: true })
      await transport.sendMail({
        from: 'shop@example.com',
        to: 'maria@example.com',
        text: 'Olá! Seu CPF é 529.982.247-25',
        attachments: [{ filename: 'a.png', content: Buffer.from([137, 80, 78, 71, 0, 0, 1]) }],
      })
      server.close()`)
    assert.equal(report.hosts.length, 1, stderr)
    const facts = factsOf(report, report.hosts[0]!.host)
    for (const fact of ['cpf body', 'email envelope', 'email header to', '? image/png content']) {
      assert.ok(facts.includes(fact), `${fact} is not in ${facts.join(', ')}`)
    }
  })
})

suite('what is not a request', { concurrency: 4 }, () => {
  test('the answers of the app to its own visitors are not in the report', async () => {
    const { report } = await watch(`
      import http from 'node:http'
      const server = http.createServer((_, response) => response.end('maria@example.com'))
      await new Promise((done) => server.listen(0, done))
      await (await fetch('http://localhost:' + server.address().port)).text()
      server.close()`)
    assert.deepEqual(report.hosts[0]!.found, [])
    assert.equal(report.hosts.length, 1)
  })

  test('a certificate that is refused means that nothing was sent', async () => {
    const port = await serveTls()
    const { report, stdout } = await watch(
      `import https from 'node:https'
       import http2 from 'node:http2'
       const url = 'https://127.0.0.1:${port}/maria@example.com'
       await fetch(url).catch(() => console.error('refused'))
       await new Promise((done) => https.get(url).on('error', done))
       const session = http2.connect(url).on('error', () => {})
       await new Promise((done) => session.request({ ':path': '/maria@example.com' }).on('error', done))`,
    )
    assert.deepEqual(report.hosts, [], stdout)
  })

  test('other protocols and UDP are not called clean', async () => {
    const { port } = await serveRaw()
    const { report } = await watch(`
      import net from 'node:net'
      import dgram from 'node:dgram'
      const socket = net.connect(${port}, 'localhost')
      socket.write('hello maria@example.com\\n', () => socket.destroy())
      const udp = dgram.createSocket('udp4')
      udp.send('hello', ${port}, '127.0.0.1', () => udp.close())`)
    assert.deepEqual(
      report.hosts.map((host) => [host.host, host.notInspected]),
      [
        [`127.0.0.1:${port}`, ['UDP traffic']],
        [`localhost:${port}`, ['a protocol other than HTTP']],
      ],
    )
  })

  test('TLS through a proxy and inside another connection', async () => {
    const port = await serveTls()
    const { report, stderr } = await watch(`
      import net from 'node:net'
      import { ProxyAgent, request } from 'undici'
      const proxy = net.createServer((client) => {
        client.once('data', () => {
          const server = net.connect(${port}, 'localhost')
          client.write('HTTP/1.1 200 OK\\r\\n\\r\\n')
          client.pipe(server).pipe(client)
          client.on('error', () => {})
          server.on('error', () => {})
        })
      })
      await new Promise((done) => proxy.listen(0, done))
      const uri = 'http://localhost:' + proxy.address().port
      const dispatcher = new ProxyAgent({ uri, requestTls: { rejectUnauthorized: false } })
      const body = '{"email":"maria@example.com"}'
      const answer = await request('https://api.example.com/', { method: 'POST', body, dispatcher })
      await answer.body.text()
      await dispatcher.close()
      proxy.close()`)
    assert.deepEqual(factsOf(report, 'api.example.com'), ['email body email'], stderr)
  })
})
