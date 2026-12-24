#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { accept, findUnexpected, parseAccepted, type Accepted } from './accepted.ts'
import { formatNews, formatReport, formatUnexpected } from './format.ts'
import { findScriptThatReplacesOptions } from './node-options.ts'
import type { Report } from './report.ts'
import { run } from './run.ts'
import { parseTracked } from './track.ts'
import { VERSION } from './version.ts'

const HELP = `
  Runs a Node.js app and shows which personal data it sends to which outside service.

  Usage
    whoknows [options] -- <command>

  Options
    --track <value>     also look for this test value, as it is, in base64, in hex or hashed.
                        Give it a name with name=value. Can be repeated
    --live              show each thing when it is sent, and not only at the end
    --baseline <file>   fail if something is sent that is not accepted in this file
    --save <file>       accept what was sent in this run, adding it to the file
    --local             include what is sent to this same computer
    --json              print the report as JSON. What the command prints goes to stderr
    -h, --help
    -v, --version

  It finds: email, card, cpf, cnpj, phone, iban. The values are never shown or stored.

  Exit code: the one of your command. If it is 0, then 1 when something is not in the baseline
  and 2 when whoknows could not do what you asked.
`

class UsageError extends Error {}

const OPTIONS = {
  track: { type: 'string', multiple: true },
  live: { type: 'boolean' },
  baseline: { type: 'string' },
  save: { type: 'string' },
  local: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const

async function main(args: string[]): Promise<number> {
  const [own, command] = split(args)
  const options = readOptions(own)
  if (options.help) return (console.log(HELP), 0)
  if (options.version) return (console.log(VERSION), 0)
  const [program, ...rest] = command
  if (!program) throw new UsageError('Say what to run, as in: whoknows -- npm run dev')

  const { baseline: baselineFile, save: saveFile, json = false, local = false } = options
  const tracked = (options.track ?? []).map(parseTracked)
  if (new Set(tracked.map(({ name }) => name)).size < tracked.length) {
    throw new UsageError('Two tracked values have the same name.')
  }
  // Read before running, so that a wrong path does not waste a run.
  const baseline = baselineFile === undefined ? undefined : readAccepted(baselineFile)
  const before = saveFile && existsSync(saveFile) ? readAccepted(saveFile) : undefined
  if (saveFile && !existsSync(dirname(saveFile))) {
    throw new Error(`Could not save ${saveFile}: there is no folder ${dirname(saveFile)}.`)
  }
  const script = findScriptThatReplacesOptions([program, ...rest], process.cwd())
  if (script !== undefined) {
    console.error(
      `whoknows: the script "${script}" replaces NODE_OPTIONS, so what it starts can't be watched. ` +
        'Keep the old value in it, as in NODE_OPTIONS="$NODE_OPTIONS --your-option".',
    )
  }

  // Whoever starts a server has to know that the report is not lost.
  if (process.stderr.isTTY && !json) {
    console.error('whoknows: use the app. The report comes out when it ends, also with Ctrl+C.\n')
  }
  const color = Boolean(process.stderr.isTTY) && !process.env['NO_COLOR']
  const { code, report } = await run([program, ...rest], {
    tracked,
    unwatchedScript: script,
    quietStdout: json,
    onNews: options.live
      ? (news) => {
          if (local || !news.host.local) console.error(formatNews(news, { color }))
        }
      : undefined,
  })
  if (!report) {
    console.error('\nwhoknows: the command did not start any Node.js process it could watch.')
    return code || 2
  }

  const relevant: Report = { ...report, hosts: report.hosts.filter((host) => local || !host.local) }
  const unexpected = baseline && findUnexpected(relevant, baseline)
  if (json) console.log(JSON.stringify({ ...report, unexpected }, null, 2))
  else console.error(`\n${formatReport(report, { color, local, columns: process.stderr.columns })}`)
  if (saveFile !== undefined) save(saveFile, accept(relevant, before))
  if (!unexpected) return code
  console.error(`\n${formatUnexpected(unexpected, baselineFile!)}`)
  return code || (unexpected.length ? 1 : 0)
}

const WITH_VALUE = Object.entries(OPTIONS).flatMap(([name, { type }]) =>
  type === 'string' ? [`--${name}`] : [],
)

/** Everything after `--`, or after the first word that is not an option, is the command. */
function split(args: string[]): [own: string[], command: string[]] {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') return [args.slice(0, index), args.slice(index + 1)]
    if (!word.startsWith('-')) break
    index += WITH_VALUE.includes(word) ? 2 : 1
  }
  return [args.slice(0, index), args.slice(index)]
}

function readOptions(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS }).values
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    const option = /'(--\w+)/.exec(message)?.[1]
    const needsValue =
      code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && WITH_VALUE.includes(option!)
    throw new UsageError(needsValue ? `${option} needs a value.` : message, { cause: error })
  }
}

function readAccepted(file: string): Accepted {
  try {
    return parseAccepted(readFileSync(file, 'utf8'))
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    // The original message of a SyntaxError has a piece of the file.
    const text = error instanceof SyntaxError ? 'it is not valid JSON.' : message
    const reason = code === 'ENOENT' ? 'there is no such file.' : text
    throw new Error(
      `Could not read ${file}: ${reason}\nTo make a new one: whoknows --save <file> -- <command>`,
      { cause: error },
    )
  }
}

function save(file: string, accepted: Accepted): void {
  try {
    writeFileSync(file, `${JSON.stringify(accepted, null, 2)}\n`)
  } catch (error) {
    throw new Error(`Could not save ${file}: ${(error as Error).message}`, { cause: error })
  }
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    console.error(`whoknows: ${(error as Error).message}`)
    if (error instanceof UsageError) console.error('See the options with: whoknows --help')
    process.exitCode = 2
  },
)
