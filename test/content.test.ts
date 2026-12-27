import assert from 'node:assert/strict'
import { suite, test } from 'node:test'
import zlib from 'node:zlib'
import { BODY_LIMIT, Scanner, type Body, type Output } from '../src/content.ts'
import { createTracker } from '../src/track.ts'

const EMAIL = 'maria@example.com'
const scanner = new Scanner(createTracker([{ name: 'name', value: 'Joaquina' }]))

function collect(action: (out: Output) => void) {
  const result: string[] = []
  action({
    found: ({ kind, part, field, as }) => {
      result.push([kind, part, field, as].filter((item) => item !== null).join(' '))
    },
    unread: (reason) => void result.push(`? ${reason}`),
  })
  return [...new Set(result)]
}
const body = (content: string | Buffer, options: Body = {}) =>
  collect((out) => scanner.body(Buffer.from(content), options, 'body', out))
const base64 = (text: string) => Buffer.from(text).toString('base64')

suite('where it was', () => {
  test('JSON', () => {
    const text = JSON.stringify({ users: [{ email: EMAIL }], total: 4242424242424242 })
    assert.deepEqual(body(text), ['email body users[].email', 'card body total'])
  })

  test('JSON inside JSON, and base64', () => {
    const inner = JSON.stringify({ user: { mail: EMAIL } })
    assert.deepEqual(body(JSON.stringify({ data: inner })), ['email body data.user.mail'])
    assert.deepEqual(body(JSON.stringify({ data: base64(inner) })), [
      'email body data.user.mail base64',
    ])
  })

  test('one JSON per line, and JSON that was cut', () => {
    const lines = `{"dsn":"x"}\n{"type":"event"}\n{"user":{"email":"${EMAIL}"}}\n`
    assert.deepEqual(body(lines), ['email body user.email'])
    assert.deepEqual(body(String.raw`{"a":"maria\u0040example.com","b`), ['email body'])
  })

  test('forms', () => {
    const type = 'application/x-www-form-urlencoded'
    const text = 'card[number]=4242424242424242&items[0][note]=maria%40example.com&a=1+2'
    assert.deepEqual(body(text, { type }), ['card body card.number', 'email body items[].note'])
  })

  test('HTML with entities', () => {
    assert.deepEqual(body('<b>maria&#64;example.com</b>'), ['email body'])
    assert.deepEqual(body('<b>maria&#x40;example.com &#99999999;</b>'), ['email body'])
  })

  test('plain text and other text types', () => {
    assert.deepEqual(body(`<user mail="${EMAIL}"/>`, { type: 'application/xml' }), ['email body'])
    const latin = Buffer.from(`José ${EMAIL}`, 'latin1')
    assert.deepEqual(body(latin, { type: 'text/plain; charset=ISO-8859-1' }), ['email body'])
  })

  test('the address and the headers', () => {
    assert.deepEqual(
      collect((out) => scanner.url(`/users/maria%40example.com?q=cpf+529.982.247-25`, out)),
      ['email url', 'cpf url q'],
    )
    const token = `Bearer e30.${base64(JSON.stringify({ email: EMAIL }))}.c2ln`
    assert.deepEqual(
      collect((out) => scanner.header('Authorization', token, out)),
      ['email header authorization.email base64'],
    )
  })

  test('base64 after a path or a prefix', () => {
    const url = (text: string) => collect((out) => scanner.url(text, out))
    const data = Buffer.from(EMAIL).toString('base64url')
    assert.deepEqual(url(`/unsubscribe/${data}`), ['email url base64'])
    assert.deepEqual(url(`/u/${data}/confirm?a=1`), ['email url base64'])
    assert.deepEqual(url(`/a/b/c/d/${data}`), ['email url base64'])
    assert.deepEqual(
      collect((out) => scanner.header('x-session', `session_${data}`, out)),
      ['email header x-session base64'],
    )
    // Its own alphabet has the same characters.
    const text = '>>>???~~~ maria@example.com'
    for (const encoding of ['base64', 'base64url'] as const) {
      const own = Buffer.from(text).toString(encoding)
      assert.match(own, /[/_]/)
      assert.deepEqual(body(`key-${own}`), ['email body base64'])
    }
  })

  test('paths, names and random keys are not taken for base64', () => {
    let state = 42
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647
    const key = () => {
      const bytes = Buffer.from(Array.from({ length: 48 }, () => Math.floor(random() * 256)))
      return bytes.toString('base64url')
    }
    for (let round = 0; round < 5000; round++) {
      assert.deepEqual(body(`/v1/${key()}/sk_live_${key()}`), [])
    }
    const names =
      '/assets/some-long-name_of-a-file/another-long-name/3f1c2b9a-1111-4222-8333-444455556666'
    assert.deepEqual(body(names), [])
  })

  test('a CPF that lost its first zeros as a number', () => {
    const cpf = 1234567890
    assert.deepEqual(body(JSON.stringify({ cpf })), ['cpf body cpf'])
    assert.deepEqual(body(JSON.stringify({ order: cpf, cpf: cpf + 1, cpfs: { total: 12 } })), [])
  })

  test('names never carry a value', () => {
    const data = {
      [EMAIL]: { ok: EMAIL },
      52998224725: EMAIL,
      '529.982.247-25': EMAIL,
      Joaquina: { mail: EMAIL },
    }
    const found = body(JSON.stringify(data))
    assert.ok(found.includes('email body *.ok'), found.join())
    const form = body(`${EMAIL}=${EMAIL}&529.982.247-25=${EMAIL}&a[${EMAIL}][x]=${EMAIL}`, {
      type: 'application/x-www-form-urlencoded',
    })
    assert.ok(form.includes('email body a.*.x'), form.join())
    assert.ok(!/maria|example|529|joaquina/i.test([...found, ...form].join()), found.join())
  })
})

suite('compressed', () => {
  const text = JSON.stringify({ email: EMAIL })
  const forms: [string, Buffer][] = [
    ['gzip', zlib.gzipSync(text)],
    ['deflate', zlib.deflateSync(text)],
    ['deflate', zlib.deflateRawSync(text)],
    ['br', zlib.brotliCompressSync(text)],
    ['zstd', zlib.zstdCompressSync(text)],
    ['gzip, br', zlib.brotliCompressSync(zlib.gzipSync(text))],
    // Without a header that says so.
    ['', zlib.gzipSync(text)],
    ['', zlib.zstdCompressSync(text)],
  ]
  for (const [encoding, bytes] of forms) {
    test(encoding || 'not declared', () =>
      assert.deepEqual(body(bytes, { encoding }), ['email body email']),
    )
  }

  test('encoded many times', () => {
    const encode = (times: number) => {
      let text = EMAIL
      for (let round = 0; round < times; round++) text = Buffer.from(text).toString('base64')
      return body(text)
    }
    assert.deepEqual(encode(5), ['email body base64'])
    assert.deepEqual(encode(12), ['? content inside too many encodings'])
  })

  test('inside base64, whatever the size', () => {
    const data = zlib.gzipSync(EMAIL).toString('base64')
    assert.deepEqual(body(JSON.stringify({ data })), ['email body data base64'])
  })

  test('uploads to S3 in pieces', () => {
    const pieces = `10;chunk-signature=ab\r\n{"email":"maria@\r\nd\r\nexample.com"}\r\n0\r\nx-amz:1\r\n\r\n`
    assert.deepEqual(body(pieces, { encoding: 'aws-chunked' }), ['email body email'])
    assert.deepEqual(body('nonsense', { encoding: 'aws-chunked' }), [
      '? compressed content that could not be read',
    ])
  })

  test('what cannot be decompressed is not called clean', () => {
    assert.deepEqual(body('nonsense', { encoding: 'gzip' }), [
      '? compressed content that could not be read',
    ])
    assert.deepEqual(body('nonsense', { encoding: 'maria@example.com' }), [
      '? unknown content-encoding',
    ])
    assert.deepEqual(body('nonsense', { encoding: 'secret' }), ['? secret content-encoding'])
    const bomb = zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024))
    assert.deepEqual(body(bomb, { encoding: 'gzip' }), ['? a body over 5 MB'])
  })
})

suite('multipart', () => {
  const part = (head: string, content: string) => `--limit\r\n${head}\r\n\r\n${content}\r\n`
  const type = 'multipart/form-data; boundary=limit'

  test('fields and files', () => {
    const text =
      part('Content-Disposition: form-data; name="who[mail]"', EMAIL) +
      part('Content-Disposition: form-data; name="list"; filename="a.csv"', `x,${EMAIL}`) +
      part(
        'Content-Disposition: form-data; name="photo"; filename="a.png"\r\nContent-Type: image/png',
        '\u0089PNG\0\0\0',
      ) +
      '--limit--\r\n'
    assert.deepEqual(body(text, { type }), [
      'email body who.mail',
      'email body list',
      '? image/png content',
    ])
  })

  test('a form that was cut in the middle', () => {
    const field = part('Content-Disposition: form-data; name="who"', EMAIL)
    assert.deepEqual(body(field, { type }), ['email body who'])
    assert.deepEqual(body(field.trimEnd(), { type }), ['email body who'])
    // What comes after the end is not a part.
    assert.deepEqual(body('--limit--\r\n', { type }), [])
  })

  test('an e-mail message', () => {
    const mail = [
      `To: Maria <${EMAIL}>`,
      'Content-Type: multipart/mixed; boundary="limit"',
      '',
      part('Content-Transfer-Encoding: base64', base64('CPF 529.982.247-25')) +
        part('Content-Transfer-Encoding: quoted-printable', 'card 4242 4242 =\r\n4242 4242') +
        '--limit--',
    ].join('\r\n')
    assert.deepEqual(
      collect((out) => scanner.mail(Buffer.from(mail), false, out)),
      ['email header to', 'cpf body', 'card body'],
    )
  })
})

suite('not readable', () => {
  test('binary content, with what is visible in it', () => {
    const bytes = Buffer.concat([
      Buffer.from([0, 1, 0xff, 17]),
      Buffer.from(EMAIL),
      Buffer.from([0]),
    ])
    assert.deepEqual(body(bytes, { type: 'application/grpc+proto' }), [
      '? application/grpc+proto content',
      'email body',
    ])
    assert.deepEqual(body(bytes), ['? binary content', 'email body'])
  })

  test('files in base64', () => {
    const image = Buffer.alloc(2000, 0xf0).toString('base64')
    assert.deepEqual(body(JSON.stringify({ url: `data:image/png;base64,${image.slice(0, 60)}` })), [
      '? image/png content in base64',
    ])
    assert.deepEqual(body(JSON.stringify({ file: image })), ['? binary content in base64'])
    const signature = Buffer.alloc(256, 0xf0).toString('base64')
    assert.deepEqual(body(JSON.stringify({ signature })), [])
  })

  test('only the beginning of a big body', () => {
    assert.deepEqual(body(`{"email":"${EMAIL}","rest":"aaaa`, { cut: true }), [
      '? a body over 5 MB',
      'email body',
    ])
  })

  test('JSON too deep to follow', () => {
    const [first] = body('['.repeat(200_000) + ']'.repeat(200_000))
    assert.equal(first, '? content that could not be read')
  })
})

test('a big body is read in reasonable time', () => {
  const row = { id: 'a1b2c3', name: 'x'.repeat(50), value: 12.5, path: '/a/b/c-d_e' }
  const rows = JSON.stringify(Array.from({ length: BODY_LIMIT / 120 }, () => row))
  // What looks like base64 with a prefix, as many times as it fits.
  const words = `${'ab-c/'.repeat(200)} `
  for (const text of [rows, words.repeat(BODY_LIMIT / words.length)]) {
    const start = performance.now()
    assert.deepEqual(body(text), [])
    assert.ok(performance.now() - start < 10_000)
  }
})
