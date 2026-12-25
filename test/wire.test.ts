import assert from 'node:assert/strict'
import { suite, test } from 'node:test'
import zlib from 'node:zlib'
import { BODY_LIMIT, Scanner } from '../src/content.ts'
import { createTracker } from '../src/track.ts'
import { Conversation, isLocal, parseAuthority, type Target } from '../src/wire.ts'

const EMAIL = 'maria@example.com'
const API: Target = { host: 'api.example.com', port: 443 }

/** Sends the pieces through one connection and returns what is known about each host. */
function talk(pieces: Uint8Array[], target = API) {
  const hosts: Record<string, string[]> = {}
  const counts = { opened: 0, closed: 0 }
  const conversation = new Conversation(
    {
      scanner: new Scanner(createTracker([])),
      later: (action) => action(),
      destination: ({ host, port }) => {
        const facts = (hosts[`${host}:${port}`] ??= [])
        const add = (fact: string) => void (facts.includes(fact) || facts.push(fact))
        return {
          opened: () => counts.opened++,
          closed: () => counts.closed++,
          found: ({ kind, part, field }) => add([kind, part, field ?? ''].join(' ').trim()),
          unread: (reason) => add(`? ${reason}`),
        }
      },
    },
    target,
  )
  for (const piece of pieces) conversation.write(piece)
  conversation.end()
  assert.equal(counts.opened, counts.closed)
  return { hosts, sent: counts.opened }
}

const bytes = (text: string) => Buffer.from(text, 'latin1')
const post = (body: string, headers = `Content-Length: ${body.length}`, url = '/') =>
  `POST ${url} HTTP/1.1\r\nHost: api.example.com\r\n${headers}\r\n\r\n${body}`
const chunked = (body: string, size: number) =>
  body.replace(
    new RegExp(`.{1,${size}}`, 'gs'),
    (part) => `${part.length.toString(16)}\r\n${part}\r\n`,
  )

/** A frame as a browser or a client sends it. */
function frame(payload: Buffer | string, first = 0x81) {
  const content = Buffer.from(payload)
  const mask = Buffer.from([1, 2, 3, 4])
  const size =
    content.length < 126
      ? [0x80 | content.length]
      : [0x80 | 126, content.length >> 8, content.length & 255]
  return Buffer.concat([
    Buffer.from([first, ...size]),
    mask,
    content.map((b, i) => b ^ mask[i % 4]!),
  ])
}
const upgrade = bytes(
  'GET /live HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
)

const user = JSON.stringify({ user: { email: EMAIL } })
const cases: [name: string, stream: Buffer, facts: string[], sent: number][] = [
  [
    'several requests in one connection',
    bytes(post(user) + post('{}') + post('a=1', undefined, `/?to=${EMAIL}`) + post('')),
    ['email body user.email', 'email url to'],
    4,
  ],
  [
    'a body in chunks, with extensions and trailers',
    bytes(
      post(
        `${chunked(user, 7).replace('\r\n', ';x=1\r\n')}0\r\nX-End: 1\r\n\r\n`,
        'Transfer-Encoding: chunked',
      ) + post('card=4242424242424242'),
    ),
    ['email body user.email', 'card body'],
    2,
  ],
  [
    'data in the trailers',
    bytes(
      post(
        `${chunked('hello', 7)}0\r\nX-User: ${EMAIL}\r\nX-End: 1\r\n\r\n`,
        'Transfer-Encoding: chunked',
      ),
    ),
    ['email header x-user'],
    1,
  ],
  [
    'WebSocket messages, whole and in fragments',
    Buffer.concat([
      upgrade,
      frame(user),
      frame('ping', 0x89),
      frame('{"note":"CPF 529.982.', 0x01),
      frame('', 0x8a),
      frame('247-25"}', 0x80),
      frame(Buffer.from([0, 1, 2]), 0x82),
      frame('x'.repeat(300)),
    ]),
    ['email message user.email', 'cpf message note', '? binary content'],
    5,
  ],
  [
    'a refused WebSocket',
    Buffer.concat([upgrade, bytes(post(user))]),
    ['email body user.email'],
    2,
  ],
  [
    'an e-mail by SMTP',
    bytes(
      `EHLO me\r\nMAIL FROM:<shop@example.com>\r\nDATA\r\nTo: ${EMAIL}\r\n\r\nCPF 529.982.247-25\r\n.\r\nQUIT\r\n`,
    ),
    ['email envelope', 'email header to', 'cpf body'],
    2,
  ],
  [
    'PostgreSQL',
    Buffer.concat([Buffer.from([0, 0, 0, 40, 0, 3, 0, 0]), Buffer.from(`user\0${EMAIL}\0`)]),
    ['? PostgreSQL traffic'],
    1,
  ],
  ['something else', bytes('\x01\x02\x03 whatever'), ['? a protocol other than HTTP'], 1],
]

suite('protocols', () => {
  for (const [name, stream, facts, sent] of cases) {
    test(name, () => {
      const expected = { hosts: { 'api.example.com:443': facts }, sent }
      assert.deepEqual(talk([stream]), expected)
      // The app decides where each write ends, so every way to cut it has to give the same.
      const single = Array.from(stream, (_, index) => stream.subarray(index, index + 1))
      if (name !== 'something else' && name !== 'PostgreSQL') {
        assert.deepEqual(talk(single), expected)
        for (let cut = 1; cut < stream.length; cut++) {
          assert.deepEqual(
            talk([stream.subarray(0, cut), stream.subarray(cut)]),
            expected,
            `${cut}`,
          )
        }
      }
    })
  }

  test('compressed WebSocket messages that refer to earlier ones', () => {
    const messages = [`{"a":"hello ${EMAIL}"}`, `{"b":"hello ${EMAIL}"}`]
    const output: Buffer[] = []
    let history = Buffer.alloc(0)
    for (const message of messages) {
      const options = history.length ? { dictionary: history } : {}
      const flush = { finishFlush: zlib.constants.Z_SYNC_FLUSH }
      const compressed = zlib.deflateRawSync(message, { ...options, ...flush })
      output.push(frame(compressed.subarray(0, -4), 0xc1))
      history = Buffer.concat([history, Buffer.from(message)])
    }
    assert.ok(!output[1]!.includes('hello'))
    const { hosts } = talk([upgrade, ...output])
    assert.deepEqual(hosts, { 'api.example.com:443': ['email message a', 'email message b'] })
  })

  test('a body that was never finished is read up to where it went', () => {
    const { hosts } = talk([bytes(post(`{"email":"${EMAIL}"`, 'Content-Length: 999'))])
    assert.deepEqual(hosts, { 'api.example.com:443': ['email body'] })
    const early = talk([bytes(`POST /${EMAIL} HT`)])
    assert.deepEqual(early.hosts, { 'api.example.com:443': ['? a request that was cut short'] })
  })

  test('a big body is kept only up to the limit', () => {
    const chunk = Buffer.alloc(1024 * 1024, 'a ')
    const total = BODY_LIMIT * 4
    const head = bytes(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${total}\r\n\r\n`)
    const chunks = Array.from({ length: total / chunk.length }, () => chunk)
    const { hosts, sent } = talk([head, ...chunks, bytes(post(user))])
    assert.deepEqual(hosts, {
      'api.example.com:443': ['? a body over 5 MB', 'email body user.email'],
    })
    assert.equal(sent, 2)
  })
})

suite('destinations', () => {
  const proxy: Target = { host: 'localhost', port: 8080 }

  test('through a proxy, the host is the one at the other end', () => {
    const whole = bytes(post('', undefined, `http://api.example.com:81/?a=${EMAIL}`))
    assert.deepEqual(talk([whole], proxy).hosts, { 'api.example.com:81': ['email url a'] })
    const tunnel = bytes(`CONNECT api.example.com:80 HTTP/1.1\r\nHost: x\r\n\r\n${post(user)}`)
    assert.deepEqual(talk([tunnel], proxy).hosts, {
      'api.example.com:80': ['email body user.email'],
    })
  })

  test('an address gets the name in the request', () => {
    const request = [bytes(post(''))]
    assert.deepEqual(Object.keys(talk(request, { host: '203.0.113.9', port: 443 }).hosts), [
      'api.example.com:443',
    ])
    // This computer is never presented as somewhere else.
    assert.deepEqual(Object.keys(talk(request, { host: '127.0.0.1', port: 80 }).hosts), [
      '127.0.0.1:80',
    ])
  })

  test('what is this computer', () => {
    const local = [null, 'localhost', 'app.localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']
    const others = ['example.com', 'localhost.example.com', '192.168.0.10', '10.0.0.1', '::2']
    for (const host of local) assert.ok(isLocal({ host, port: null }), String(host))
    for (const host of others) assert.ok(!isLocal({ host, port: null }), host)
  })

  test('addresses with ports', () => {
    assert.deepEqual(parseAuthority('[::1]:80'), { host: '::1', port: 80 })
    assert.deepEqual(parseAuthority('a.com', 443), { host: 'a.com', port: 443 })
    assert.equal(parseAuthority(''), undefined)
  })
})
