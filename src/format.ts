import { stripVTControlCharacters, styleText } from 'node:util'
import { NOT_INSPECTED, type Unexpected } from './accepted.ts'
import type { Finding, Part } from './content.ts'
import type { HostReport, News, Report } from './report.ts'

type Paint = (style: Parameters<typeof styleText>[0], text: string) => string

const createPaint = (color: boolean): Paint =>
  color ? (style, text) => styleText(style, text, { validateStream: false }) : (_, text) => text

/** How many places are shown for each kind of data. The rest is counted. */
const MAX_PLACES = 2

const PART: Record<Part, string> = {
  url: 'URL',
  header: 'header',
  body: 'body',
  message: 'WebSocket message',
  envelope: 'SMTP envelope',
}

/**
 * The report as text. A host has a line for each thing that is known about it, in a second column
 * if the terminal has room for that.
 */
export function formatReport(
  report: Report,
  { color = false, local = false, columns = Infinity } = {},
): string {
  const paint = createPaint(color)
  const shown = report.hosts.filter((host) => local || !host.local)
  const hidden = report.hosts.filter((host) => !shown.includes(host))
  const lines = [paint('bold', 'whoknows'), '']
  const width = Math.max(...shown.map(({ host }) => host.length), 0)
  const rows = shown.map((item) => {
    const facts = describeFindings(item.found, paint)
    if (item.notInspected.length) {
      facts.push(`${paint('yellow', 'not inspected:')} ${item.notInspected.join(', ')}`)
    }
    if (!facts.length) facts.push(paint('dim', 'nothing found'))
    return { host: item.host, facts }
  })
  const longest = Math.max(
    ...rows.flatMap(({ facts }) => facts.map((fact) => stripVTControlCharacters(fact).length)),
  )
  const isNarrow = width + 2 + longest > columns
  for (const { host, facts } of rows) {
    if (isNarrow) lines.push(host, ...facts.map((fact) => `  ${fact}`))
    else facts.forEach((fact, i) => lines.push(`${(i ? '' : host).padEnd(width)}  ${fact}`))
  }
  if (shown.length) lines.push('', summarize(shown))
  else lines.push('Nothing was sent to another computer while it ran.')
  if (hidden.length) {
    const names = hidden.map(({ host }) => host)
    const some = names.slice(0, MAX_PLACES).join(', ') + more(names.length - MAX_PLACES)
    lines.push(`Left out, on this computer: ${some}. Add --local to include this.`)
  }
  return lines.join('\n')
}

function summarize(hosts: HostReport[]): string {
  const count = (test: (host: HostReport) => boolean) => hosts.filter(test).length
  // What ran without being watched has a line, but it is not a host.
  const reached = count(({ sent }) => sent > 0)
  const withData = count(({ found }) => found.length > 0)
  const unread = count(({ notInspected }) => notInspected.length > 0)
  const summary = `${withData} of ${reached} host${reached === 1 ? '' : 's'} got data that whoknows recognizes.`
  return unread ? `${summary} ${unread} could not be fully inspected.` : summary
}

/** One line for each kind. Those that were in the same places share it. */
function describeFindings(found: Finding[], paint: Paint): string[] {
  const places = new Map<string, string[]>()
  for (const finding of found) {
    places.set(finding.kind, [...(places.get(finding.kind) ?? []), describePlace(finding)])
  }
  const kinds = new Map<string, string[]>()
  for (const [kind, list] of places) {
    // The shortest names are the ones closest to what the app itself wrote.
    list.sort((a, b) => a.length - b.length)
    const text = list.slice(0, MAX_PLACES).join(', ') + more(list.length - MAX_PLACES)
    kinds.set(text, [...(kinds.get(text) ?? []), kind])
  }
  return [...kinds].map(([text, names]) => `${paint('cyan', names.join(', '))} in ${text}`)
}

const more = (count: number) => (count > 0 ? ` and ${count} more` : '')

function describePlace({ part, field, as }: Finding): string {
  const place = field === null ? PART[part] : `${PART[part]} ${field}`
  return as === null ? place : `${place} (${as})`
}

/** One line for something that has just been seen. */
export function formatNews({ host, finding, reason }: News, { color = false } = {}): string {
  const paint = createPaint(color)
  const fact = finding
    ? `${paint('cyan', finding.kind)} in ${describePlace(finding)}`
    : `${paint('yellow', 'not inspected:')} ${reason}`
  return `${paint('bold', 'whoknows')}  ${host.host}  ${fact}`
}

/** What is not in the file of accepted things, as text. */
export function formatUnexpected(unexpected: Unexpected[], file: string): string {
  if (!unexpected.length) return `Everything here was already accepted in ${file}.`
  const hosts = new Map<string, string[]>()
  for (const { host, kind } of unexpected) {
    const name = kind === NOT_INSPECTED ? 'content that could not be inspected' : kind
    hosts.set(host, [...(hosts.get(host) ?? []), name])
  }
  const lines = [...hosts].map(([host, kinds]) => `  ${host}  ${kinds.join(', ')}`)
  return [`Not accepted in ${file}:`, ...lines].join('\n')
}
