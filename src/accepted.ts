import type { HostReport, Report } from './report.ts'

/** What the user has looked at and decided is fine, by host. */
export interface Accepted {
  format: 1
  accepted: Record<string, string[]>
}

/** Stands for a host with something that could not be read. */
export const NOT_INSPECTED = 'not-inspected'

export interface Unexpected {
  host: string
  kind: string
}

const kindsOf = ({ found, notInspected }: HostReport): string[] => [
  ...new Set(found.map(({ kind }) => kind)),
  ...(notInspected.length ? [NOT_INSPECTED] : []),
]

/** Lists what is in the report and was never accepted. */
export function findUnexpected({ hosts }: Report, { accepted }: Accepted): Unexpected[] {
  return hosts.flatMap((report) => {
    const { host } = report
    const fine = Object.entries(accepted).flatMap(([name, kinds]) =>
      covers(name, host) ? kinds : [],
    )
    return kindsOf(report)
      .filter((kind) => !fine.includes(kind))
      .map((kind) => ({ host, kind }))
  })
}

/** Whether a name in the file, such as `api.example.com` or `*.example.com`, means this host. */
const covers = (name: string, host: string): boolean =>
  name.startsWith('*.') ? host.endsWith(name.slice(1)) : name === host

/** Adds what is in the report to what was already accepted. */
export function accept(report: Report, before: Accepted | undefined): Accepted {
  const all = new Map(Object.entries(before?.accepted ?? {}))
  for (const { host, kind } of findUnexpected(report, before ?? { format: 1, accepted: {} })) {
    all.set(host, [...(all.get(host) ?? []), kind].sort())
  }
  const sorted = [...all].sort(([a], [b]) => (a < b ? -1 : 1))
  return { format: 1, accepted: Object.fromEntries(sorted) }
}

/** Reads the file. Throws when it is something else. */
export function parseAccepted(text: string): Accepted {
  const file = JSON.parse(text) as Partial<Accepted> | null
  const { format, accepted } = file ?? {}
  const isList = (item: unknown) =>
    Array.isArray(item) && item.every((kind) => typeof kind === 'string')
  const isValid =
    format === 1 &&
    typeof accepted === 'object' &&
    accepted !== null &&
    Object.values(accepted).every(isList)
  if (!isValid) throw new Error('it is not a file of accepted data.')
  return { format, accepted }
}
