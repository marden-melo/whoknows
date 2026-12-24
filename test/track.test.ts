import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { suite, test } from 'node:test'
import { createTracker, parseTracked } from '../src/track.ts'

const VALUE = 'Maria.Silva@example.com'
const find = (value: string, text: string) =>
  createTracker([{ name: 'x', value }])(text).map(({ as }) => as)
const hash = (algorithm: string, encoding: 'hex' | 'base64') =>
  createHash(algorithm).update(VALUE.toLowerCase()).digest(encoding)

suite('tracked values', () => {
  test('as they are, in any case', () => {
    assert.deepEqual(find(VALUE, `to: ${VALUE.toUpperCase()}!`), [null])
    assert.deepEqual(find('João Ávila', 'JOÃO ÁVILA'.normalize('NFD')), [null])
    assert.deepEqual(find(VALUE, 'maria@example.com'), [])
  })

  test('numbers, whatever the punctuation', () => {
    assert.deepEqual(find('529.982.247-25', 'id=52998224725'), [null])
    assert.deepEqual(find('52998224725', '529.982.247-25'), [null])
  })

  test('in base64, wherever they start', () => {
    for (const before of ['', 'a', 'ab', 'abc']) {
      const bytes = Buffer.from(`${before}${VALUE}???>>>`)
      assert.deepEqual(find(VALUE, bytes.toString('base64')), ['base64'])
      assert.deepEqual(find(VALUE, bytes.toString('base64url')), ['base64'])
    }
  })

  test('in hex and hashed', () => {
    assert.deepEqual(find(VALUE, Buffer.from(VALUE).toString('hex').toUpperCase()), ['hex'])
    for (const algorithm of ['md5', 'sha1', 'sha256']) {
      assert.deepEqual(find(VALUE, hash(algorithm, 'hex')), [algorithm])
      assert.deepEqual(find(VALUE, hash(algorithm, 'base64')), [algorithm])
    }
  })

  test('names', () => {
    assert.deepEqual(parseTracked('customer=maria@example.com', 0), {
      name: 'customer',
      value: 'maria@example.com',
    })
    assert.deepEqual(parseTracked('maria@example.com', 1), {
      name: 'tracked-2',
      value: 'maria@example.com',
    })
    assert.equal(parseTracked('bWFyaWE=', 0).value, 'bWFyaWE=')
    assert.throws(() => parseTracked('abc', 0), /at least 4 characters/)
  })
})
