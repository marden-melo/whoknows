import assert from 'node:assert/strict'
import { suite, test } from 'node:test'
import { findKinds } from '../src/kinds.ts'

const kinds = (text: string, field?: string) => [...findKinds(text, field)].sort().join(' ')

/** Every number and address here was made up, or is published for tests. */
suite('found', () => {
  const cases: [name: string, kind: string, text: string, field?: string][] = [
    ['e-mail', 'email', 'maria@example.com'],
    ['e-mail in a sentence', 'email', 'Write to Maria <maria.silva+shop@mail.example.com.br>.'],
    ['e-mail in an address without a path', 'email', 'https://example.com?to=maria@example.com'],
    ['e-mail after a #', 'email', 'https://example.com#maria@example.com'],
    ['card', 'card', '4242424242424242'],
    ['card with spaces', 'card', 'card 4242 4242 4242 4242, thanks'],
    ['card with dashes', 'card', '5555-5555-5555-4444'],
    ['American Express card', 'card', '3782 822463 10005'],
    ['Elo card', 'card', '6362970000457013'],
    ['CPF', 'cpf', 'CPF: 529.982.247-25'],
    ['CPF with part of the punctuation, after its name', 'cpf', 'CPF 529982247-25'],
    ['CNPJ with part of the punctuation', 'cnpj', '11222333/0001-81'],
    ['e-mail with accents', 'email', 'josé@exämple.com'],
    ['card with dots', 'card', '4242.4242.4242.4242'],
    ['CPF without punctuation, in its field', 'cpf', '52998224725', 'customer.cpf'],
    ['CPF without punctuation, after its name', 'cpf', 'my cpf is: 52998224725', 'note'],
    ['CNPJ', 'cnpj', '11.222.333/0001-81'],
    ['CNPJ without punctuation', 'cnpj', '11222333000181'],
    ['CNPJ with letters', 'cnpj', '12.ABC.345/01DE-35'],
    ['CNPJ with letters, in its field', 'cnpj', '12ABC34501DE35', 'tax_id'],
    ['phone', 'phone', '+5511987654321'],
    ['phone with punctuation', 'phone', 'call +55 (11) 98765-4321'],
    ['phone in its field', 'phone', '11987654321', 'customer.phone_number'],
    ...['tel', 'customer.tel', 'homeTel', 'cell_number', 'contacts[].cel', 'fone'].map(
      (field): [string, string, string, string] => [
        `phone in ${field}`,
        'phone',
        '11987654321',
        field,
      ],
    ),
    ['IBAN', 'iban', 'DE89 3704 0044 0532 0130 00'],
    ['IBAN without spaces', 'iban', 'GB82WEST12345698765432'],
    ['IBAN in lower case, in its field', 'iban', 'de89370400440532013000', 'iban'],
    ['IBAN before a word', 'iban', 'Transfer to ES9121000418450200051332 from Maria'],
    ['IBAN with spaces before a word', 'iban', 'to ES91 2100 0418 4502 0005 1332 for Maria'],
    ['phone before a date', 'phone', 'Call +55 11 98765-4321 2026-12-27'],
    ['phone before a time', 'phone', '+1 415 555 2671 10:30'],
    ['phone after another number', 'phone', '20 +55 11 98765-4321'],
    ['card after a date', 'card', '2026-12-27 4242 4242 4242 4242'],
    ['card before a date', 'card', '3782 822463 10005 12/27'],
    ['two cards', 'card', '4242 4242 4242 4243 5555 5555 5555 4444'],
    ...['phones[]', 'phone.number', 'phoneNumbers[]', 'phones[].number', 'homeTel.number'].map(
      (field): [string, string, string, string] => [
        `phone in ${field}`,
        'phone',
        '11987654321',
        field,
      ],
    ),
    ['more than one', 'cpf email', 'maria@example.com 529.982.247-25'],
  ]
  for (const [name, kind, text, field] of cases) {
    test(name, () => assert.equal(kinds(text, field), kind))
  }
})

suite('left alone', () => {
  const cases: [name: string, text: string, field?: string][] = [
    ['package version', 'react@19.3.1 @types/node@22.20.8 next@16.5.3_react-dom@19.3.1'],
    ['file name', 'logo@2x.png'],
    ['name inside a network', 'root@ip-10-0-0-1.ec2.internal'],
    ['id of a message', '<3f1c2b9a-1111-4222-8333-444455556666@example.com>'],
    ['path on another computer', 'deploy@git.example.com:team/project.git'],
    ['git address', 'git@github.com:someone/project.git'],
    ['password in an address', 'postgres://app:secret@db.example.com/shop'],
    ['Sentry DSN', 'https://0123456789abcdef0123456789abcdef@o1.ingest.sentry.io/1'],
    ['handle', 'thanks @maria, see https://social.example/@maria'],
    ['card with a wrong digit', '4242424242424243'],
    ['card number in an id', '4242424242424242', 'order.id'],
    ['number of a brand that does not exist', '9999999999999995'],
    ['time in milliseconds', '1766534400000'],
    ['time in nanoseconds', '1766534400000000000'],
    ['decimal number', '0.4242424242424242'],
    ['UUID', '52998224-7250-4242-8242-424242424242'],
    ['CPF with a wrong digit', '529.982.247-26'],
    ['CPF with one repeated digit', '111.111.111-11'],
    ['eleven digits that only look like a CPF', '52998224725', 'order'],
    ['part of the punctuation without a name', '529982247-25'],
    ['CNPJ with a wrong digit', '11.222.333/0001-82'],
    ['sum with a sign', '+1000000000000'],
    ['card number in the number of an order', '4242424242424242', 'orderNumber'],
    ...['hotel', 'parcel', 'booking.hotel', 'excel'].map((field): [string, string, string] => [
      `number in ${field}`,
      '11987654321',
      field,
    ]),
    ['time zone', '2026-12-23T10:00:00+0300'],
    ['IBAN with a wrong digit', 'DE88370400440532013000'],
    ['IBAN in lower case without a name', 'de89370400440532013000'],
    ['IBAN with a wrong digit before a word', 'ES9021000418450200051332 from Maria'],
    ['IBAN that is too long', 'ES91210004184502000513321'],
    ['short number with a sign before a date', '+12 345 2026-12-27 10:30'],
    ['numbers in a row', '1200 3400 5600 7800 9100 2300 4500'],
    ['dates and times', '2026-12-27 10:30:00 2026-12-28 11:45:00 2027-01-31'],
    ['card with a wrong digit after a date', '2026-12-27 4242 4242 4242 4243'],
    ['amount in the field of phones', '1250', 'phones.total'],
    ['IP address', '203.0.113.195'],
  ]
  for (const [name, text, field] of cases) {
    test(name, () => assert.equal(kinds(text, field), ''))
  }
})

test('random identifiers rarely look like personal data', () => {
  // The same numbers in every run.
  let state = 42
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647
  const digits = (length: number) =>
    Array.from({ length }, () => Math.floor(random() * 10)).join('')
  const hex = () =>
    Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join('')
  let alarms = 0
  for (let round = 0; round < 2000; round++) {
    for (const text of [digits(11), digits(14), digits(18), digits(19), hex()]) {
      if (findKinds(text, 'reference').size) alarms++
    }
  }
  assert.ok(alarms <= 10, `${alarms} of 10000`)
})

test('random numbers in a text rarely look like personal data', () => {
  let state = 7
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647
  const digits = (length: number) =>
    Array.from({ length }, () => Math.floor(random() * 10)).join('')
  const letters = () => String.fromCharCode(65 + random() * 26, 65 + random() * 26)
  let alarms = 0
  for (let round = 0; round < 2000; round++) {
    const texts = [
      `2026-12-27 ${digits(5)} ${digits(4)} ${digits(6)}`,
      `${letters()}${digits(6)} ${digits(4)} total ${digits(3)}`,
      `${digits(2)}.${digits(3)} ${digits(8)} ${digits(4)}-${digits(2)}-${digits(2)}`,
      Array.from({ length: 8 }, () => digits(3)).join(' '),
      `+${digits(4)} ${digits(3)}`,
    ]
    for (const text of texts) if (findKinds(text, 'reference').size) alarms++
  }
  assert.ok(alarms <= 10, `${alarms} of 10000`)
})

test('a long text without anything takes no time', () => {
  for (const piece of [
    'a',
    '@',
    'a@',
    '1 ',
    '+1',
    'A1',
    '://',
    '%40',
    'ES91 ',
    'ES91 2100 ',
    '+55 11 ',
    '4242 ',
    '2026-12-27 ',
    '12 4242',
  ]) {
    const start = performance.now()
    findKinds(piece.repeat(1_500_000 / piece.length))
    assert.ok(performance.now() - start < 5000, piece)
  }
})
