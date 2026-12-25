/** The kinds of data that can be told apart from other text with few false alarms. */
export type Kind = 'email' | 'card' | 'cpf' | 'cnpj' | 'phone' | 'iban'

/**
 * Finds the kinds in one piece of text. `field` is the path of names that led to it, such as
 * `customer.document`. It decides the cases in which the digits alone prove too little.
 */
export function findKinds(text: string, field = ''): Set<Kind> {
  const kinds = new Set<Kind>()
  if (hasEmail(text)) kinds.add('email')
  if (text.length < 10) return kinds
  // This one can have letters, but it ends with two digits.
  if (/\d\d(?!\w)/.test(text) && hasCnpj(text, field)) kinds.add('cnpj')
  if (/[A-Z]{2}\d\d/i.test(text) && hasIban(text, field)) kinds.add('iban')
  if (/\d(?:\D{0,3}\d){9}/.test(text)) {
    if (hasCard(text, field)) kinds.add('card')
    if (hasCpf(text, field)) kinds.add('cpf')
    if (hasPhone(text, field)) kinds.add('phone')
  }
  return kinds
}

const LOCAL_PART = /[\p{L}\p{N}_.+-]/u
const DOMAIN_PART = /[\p{L}\p{N}.-]/u
const DOMAIN = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,24}$/u
/** Endings of file names, as in `logo@2x.png`, and of names inside a network, not of addresses. */
const NOT_A_DOMAIN =
  /\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|scss|m?js|cjs|jsx|tsx?|vue|svelte|json|map|html?|tgz|internal|service)$/i
/** As in `Message-ID: <uuid@example.com>`. */
const GENERATED = /^(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]{24,})$/i
/** As in `git@github.com:someone/project.git`. */
const REMOTE_PATH = /^:[\w.-]+\//
/** What comes before the `@` is then a password or a key, as in `postgres://user:pass@host`. */
const URL_LOGIN = /:\/\/[^\s/?#"'<>]*$/

function hasEmail(text: string): boolean {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at
    while (start > 0 && at - start < 64 && LOCAL_PART.test(text[start - 1]!)) start--
    if (start === at || text[start] === '.' || text[at - 1] === '.') continue
    let end = at + 1
    while (end < text.length && end - at < 254 && DOMAIN_PART.test(text[end]!)) end++
    const domain = text.slice(at + 1, end).replace(/[.-]+$/, '')
    if (!DOMAIN.test(domain) || NOT_A_DOMAIN.test(domain)) continue
    if (GENERATED.test(text.slice(start, at)) || REMOTE_PATH.test(text.slice(end, end + 99)))
      continue
    if (URL_LOGIN.test(text.slice(Math.max(0, start - 200), start))) continue
    return true
  }
  return false
}

const CARD = /(?<![\w.+-])\d(?:[ .-]?\d){13,15}(?![\w-]|\.\d)/g
const CARD_GROUPS = /^(?:\d{4}([ .-])\d{4}\1\d{4}\1\d{4}|\d{4}([ .-])\d{6}\2\d{4,5})$/
/** Visa, Mastercard, American Express, Diners, Discover, JCB, Elo and Hipercard. */
const CARD_BRAND =
  /^(?:4\d{15}|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|(?:6011|64[4-9]\d|65\d\d)\d{12}|35(?:2[89]|[3-8]\d)\d{12}|(?:5067|5090|6277|6362|6363)\d{12}|606282\d{10})$/
/** Long numbers in such fields identify a record. One in ten passes the check digit. */
const ID_FIELD =
  /(?:^|[._[\]-])(?:u?u?ids?|ts|time|timestamp|nonce|seq|trace|span|pixel|barcode|gtin|imei|(?:order|tracking|invoice)_?number)(?:\[\])*$|(?:Id|ID|Ids|IDs|At|(?:order|tracking|invoice)Number)(?:\[\])*$/

function hasCard(text: string, field: string): boolean {
  for (const [found] of text.matchAll(CARD)) {
    const digits = found.replace(/\D/g, '')
    if (!CARD_BRAND.test(digits) || !passesLuhn(digits)) continue
    if (found === digits ? !ID_FIELD.test(field) : CARD_GROUPS.test(found)) return true
  }
  return false
}

function passesLuhn(digits: string): boolean {
  let sum = 0
  for (let index = 0; index < digits.length; index++) {
    const digit = Number(digits[digits.length - 1 - index])
    const doubled = index % 2 ? digit * 2 : digit
    sum += doubled > 9 ? doubled - 9 : doubled
  }
  return sum % 10 === 0
}

/** Without the usual punctuation, one in a hundred numbers of this size passes the check digits. */
const DOCUMENT_FIELD = /cpf|cnpj|document|tax|fiscal|identification|registration|national_?id/i
const CPF = /(?<![\w.-])\d{3}[. ]?\d{3}[. ]?\d{3}[- ]?\d{2}(?![\w-]|\.\d)/g
const CNPJ = /(?<![\w./-])[A-Z\d]{2}\.?[A-Z\d]{3}\.?[A-Z\d]{3}\/?[A-Z\d]{4}-?\d{2}(?![\w-]|\.\d)/gi

/** Whether the name of the field, or the words just before, say that this is a document. */
const isCalled = (text: string, index: number, field: string) =>
  DOCUMENT_FIELD.test(field) ||
  /\b(?:cpf|cnpj)\b\D{0,15}$/i.test(text.slice(Math.max(0, index - 20), index))

function hasCpf(text: string, field: string): boolean {
  for (const { 0: found, index } of text.matchAll(CPF)) {
    const digits = found.replace(/\D/g, '')
    if (/^(\d)\1*$/.test(digits)) continue
    if (checkDigits(digits.slice(0, 9), 11) !== digits.slice(9)) continue
    if (/^\d{3}\.\d{3}\.\d{3}-/.test(found) || isCalled(text, index, field)) return true
  }
  return false
}

function hasCnpj(text: string, field: string): boolean {
  for (const { 0: found, index } of text.matchAll(CNPJ)) {
    const plain = found.replace(/[./-]/g, '').toUpperCase()
    if (/^(.)\1*$/.test(plain)) continue
    if (checkDigits(plain.slice(0, 12), 9) !== plain.slice(12)) continue
    // Nearly every company is registered with the branch 0001.
    if (found.includes('/') || plain.slice(8, 12) === '0001' || isCalled(text, index, field)) {
      return true
    }
  }
  return false
}

/** The two check digits. A letter is worth its character code minus 48, as digits are. */
function checkDigits(base: string, highestWeight: number): string {
  let result = base
  for (let round = 0; round < 2; round++) {
    let sum = 0
    for (let index = 0; index < result.length; index++) {
      const fromTheEnd = result.length - 1 - index
      sum += (result.charCodeAt(index) - 48) * (2 + (fromTheEnd % (highestWeight - 1)))
    }
    const rest = sum % 11
    result += rest < 2 ? 0 : 11 - rest
  }
  return result.slice(base.length)
}

const PHONE = /(?<![\w+])\+[1-9]\d{0,3}(?:[ .-]?\(?\d{1,5}\)?){1,6}(?!\w)/g
const PHONE_FIELD =
  /(?:(?:phone|mobile|celular|fone|whatsapp|msisdn)|(?:^|[._[\]-])(?:tel|cell?))(?:_?number|\[\])*$/i
/** As in `homeTel`. These are too short to be looked for inside a word, such as `hotel`. */
const PHONE_FIELD_IN_CAMEL_CASE = /[a-z\d](?:Tel|Cell?)(?:_?[Nn]umber|\[\])*$/

function hasPhone(text: string, field: string): boolean {
  const fits = (found: string) => /^\d{10,15}$/.test(found.replace(/\D/g, ''))
  // Numbers of the country code 1 always have 11 digits. Others, as in `+1000000000000`, are sums.
  const isComplete = (found: string) => found[1] !== '1' || found.replace(/\D/g, '').length === 11
  const isPhoneField = PHONE_FIELD.test(field) || PHONE_FIELD_IN_CAMEL_CASE.test(field)
  if (isPhoneField && /^[\d\s().+-]{10,25}$/.test(text) && fits(text)) return true
  return (text.match(PHONE) ?? []).some((found) => fits(found) && isComplete(found))
}

const IBAN = /(?<!\w)[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){2,7}(?: ?[A-Z\d]{1,3})?(?!\w)/gi
const IBAN_LENGTH: Record<string, number> = {
  ...{ AD: 24, AE: 23, AT: 20, BE: 16, BG: 22, BR: 29, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18 },
  ...{ EE: 20, ES: 24, FI: 18, FR: 27, GB: 22, GR: 27, HR: 21, HU: 28, IE: 22, IL: 23, IS: 26 },
  ...{ IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25 },
  ...{ RO: 24, SA: 24, SE: 24, SI: 19, SK: 24, SM: 27, TR: 26, UA: 29 },
}

function hasIban(text: string, field: string): boolean {
  return [...text.matchAll(IBAN)].some(({ 0: found, index }) => {
    const iban = found.replaceAll(' ', '').toUpperCase()
    // Ids are often in lower case, so there the name has to say it.
    const isCalledIban = /iban/i.test(field + text.slice(Math.max(0, index - 20), index))
    if (/[a-z]/.test(found) && !isCalledIban) return false
    if (iban.length !== IBAN_LENGTH[iban.slice(0, 2)]) return false
    let rest = 0
    for (const character of iban.slice(4) + iban.slice(0, 4)) {
      for (const digit of String(parseInt(character, 36))) rest = (rest * 10 + Number(digit)) % 97
    }
    return rest === 1
  })
}
