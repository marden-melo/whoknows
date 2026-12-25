import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readEscapes } from './escapes.ts'
import { FOLDER_VARIABLE, LogReader, SETTINGS_FILE, type Settings } from './log.ts'
import { withPreload } from './node-options.ts'
import { Collector, type News, type Report } from './report.ts'

const windows = process.platform === 'win32'

/** Sent to every process of a terminal, so the command has already received them. */
const FROM_TERMINAL: readonly NodeJS.Signals[] = ['SIGINT', 'SIGQUIT']
const SIGNALS: readonly NodeJS.Signals[] = [...FROM_TERMINAL, 'SIGTERM', 'SIGHUP']

/** How often the news are read, and how long to wait for processes that end after the command. */
const NEWS_MS = 300
const LAST_WAIT_MS = 2000

export interface RunOptions extends Settings {
  /** A script that replaces NODE_OPTIONS, so what it starts can't be watched. */
  unwatchedScript?: string | undefined
  /** What the command prints goes to stderr. */
  quietStdout: boolean
  /** Called with everything new while the command runs. */
  onNews?: ((news: News) => void) | undefined
}

export interface RunResult {
  /** The exit code of the command, or 128 plus the number of the signal that ended it. */
  code: number
  /** Undefined when the command never started a Node.js process that could be watched. */
  report: Report | undefined
}

/** Runs a command and watches every Node.js process it starts. */
export async function run(
  command: readonly [string, ...string[]],
  { tracked, unwatchedScript, quietStdout, onNews }: RunOptions,
): Promise<RunResult> {
  // Only this user can open the folder.
  const folder = mkdtempSync(join(tmpdir(), 'whoknows-'))
  try {
    const settings: Settings = { tracked }
    writeFileSync(join(folder, SETTINGS_FILE), JSON.stringify(settings), { mode: 0o600 })
    const reader = new LogReader(folder)
    const collector = new Collector()
    if (unwatchedScript !== undefined) {
      collector.addUnwatched(`(npm script ${unwatchedScript})`, 'it replaces NODE_OPTIONS')
    }
    const update = () => {
      for (const [file, entry] of reader.read()) {
        const news = collector.add(file, entry)
        if (news) onNews?.(news)
      }
    }

    const timer = onNews && setInterval(update, NEWS_MS)
    let ending: ChildProcess
    try {
      ending = await runToTheEnd(command, {
        stdio: ['inherit', quietStdout ? 2 : 'inherit', 'inherit'],
        env: {
          ...process.env,
          [FOLDER_VARIABLE]: folder,
          NODE_OPTIONS: withPreload(process.env['NODE_OPTIONS']),
        },
      })
    } finally {
      clearInterval(timer)
    }
    update()
    // With Ctrl+C, the command can end a little before the processes it started.
    for (const start = Date.now(); Date.now() - start < LAST_WAIT_MS; update()) {
      if (!collector.running.some(isAlive)) break
      await sleep(50)
    }
    update()
    for (const { name, reason } of readEscapes(folder)) collector.addUnwatched(name, reason)
    if (collector.running.some(isAlive)) {
      const reason = 'it did not end with the command, and what it sends from now on is not seen'
      collector.addUnwatched('(a process that is still running)', reason)
    }
    const { exitCode, signalCode } = ending
    const code = exitCode ?? 128 + (signalCode ? constants.signals[signalCode] : 0)
    if (collector.failure) throw new Error(`Could not watch the command. ${collector.failure}`)
    return { code, report: collector.finish() }
  } finally {
    remove(folder)
  }
}

/** Windows keeps files that a process left behind still has open. */
function remove(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  } catch {
    // The tracked values must not stay, whatever happens to the rest.
    rmSync(join(folder, SETTINGS_FILE), { force: true })
  }
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/** The command decides what to do with a signal, and this process waits for it to end. */
async function runToTheEnd(
  [program, ...args]: readonly [string, ...string[]],
  options: SpawnOptions,
): Promise<ChildProcess> {
  let child: ChildProcess | undefined
  const inTerminal = [process.stdin, process.stdout, process.stderr].some(({ isTTY }) => isTTY)
  const forward = (signal: NodeJS.Signals) => {
    if (!inTerminal || !FROM_TERMINAL.includes(signal)) child?.kill(signal)
  }
  for (const signal of SIGNALS) process.on(signal, forward)
  try {
    child = await start(program, args, options)
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    return child
  } finally {
    for (const signal of SIGNALS) process.off(signal, forward)
  }
}

async function start(program: string, args: string[], options: SpawnOptions) {
  try {
    return await spawned(spawn(program, args, options))
  } catch (error) {
    // On Windows, commands such as npm are scripts that only the shell can run.
    // They are not found, or are refused as invalid when written as npm.cmd.
    const { code } = error as NodeJS.ErrnoException
    if (windows && ['ENOENT', 'EINVAL'].includes(code!) && (await onWindowsPath(program))) {
      // In quotes, npm.cmd would look for npm in the current folder instead of its own.
      const name = /^[\w.-]+$/.test(program) ? program : `"${program}"`
      const line = [name, ...args.map((arg) => `"${arg.replaceAll('"', '""')}"`)].join(' ')
      return spawned(spawn(line, { ...options, shell: true }))
    }
    if (code !== 'ENOENT') {
      throw new Error(`Could not run ${program} (${code}). Is it a file for node?`, {
        cause: error,
      })
    }
    throw new Error(
      `There is no command "${program}". For a script of your package.json: whoknows -- npm run ${program}`,
      { cause: error },
    )
  }
}

async function spawned(child: ChildProcess): Promise<ChildProcess> {
  await once(child, 'spawn')
  return child
}

async function onWindowsPath(program: string): Promise<boolean> {
  const [code] = (await once(spawn('where', ['/q', program]), 'exit')) as [number | null]
  return code === 0
}
