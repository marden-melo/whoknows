/**
 * Finds the processes and worker threads that the app starts without our preload. Nobody watches
 * them, so they have to be in the report. whoknows, onhold, kyberscope and daylater have the same
 * copy of this file.
 *
 * A process gets the preload from NODE_OPTIONS. It is lost when the app gives another environment
 * to what it starts, or when a script writes a new value over that variable.
 */
import { appendFileSync, closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, delimiter, join, resolve } from 'node:path'

export interface Escape {
  name: string
  reason: string
}

type Loss = 'env' | 'replaced'
type Environment = Record<string, string | undefined>

const REASON: Record<Loss, string> = {
  env: 'the app started it with an env that leaves out NODE_OPTIONS',
  replaced: 'it replaces NODE_OPTIONS',
}
const EXTENSION = '.escapes'
const windows = process.platform === 'win32'

/** In quotes, NODE_OPTIONS has two backslashes for each one. */
const withoutEscapes = (text: string) => text.replace(/\\(?=["\\])/g, '')
/** Our preload, `.cjs` or `.cts`. The app can have a file with the same name in another folder. */
const PRELOAD = withoutEscapes(join(import.meta.dirname, 'preload.c'))
const hasPreload = (options: string) => withoutEscapes(options).includes(PRELOAD)

/** What was started: a program and its arguments. */
interface Started {
  words: string[]
  env: Environment
  cwd: string
  /** Undefined when the program gets the preload. */
  loss: Loss | undefined
}

/**
 * Starts looking in this thread, and writes what it finds into `folder`. `variable` is the one
 * that the preload needs besides NODE_OPTIONS.
 */
export function watchEscapes(folder: string, variable: string): void {
  const childProcess = process.getBuiltinModule('node:child_process')
  const threads = process.getBuiltinModule('node:worker_threads')

  const isWatched = (env: Environment) =>
    Boolean(readVariable(env, variable)) && hasPreload(readVariable(env, 'NODE_OPTIONS') ?? '')

  const known = new Set<string>()
  const add = (name: string, loss: Loss) => {
    const line = JSON.stringify({ name, reason: REASON[loss] } satisfies Escape)
    if (known.has(line)) return
    known.add(line)
    const file = join(folder, `${process.pid}-${threads.threadId}${EXTENSION}`)
    appendFileSync(file, `${line}\n`, { mode: 0o600 })
  }

  const check = (words: string[], env: Environment, cwd: unknown) => {
    // What cross-env starts has the environment that a script asked for.
    const loss = isWatched(env) ? undefined : isProgram('cross-env') ? 'replaced' : 'env'
    const started = { words, env, cwd: resolve(typeof cwd === 'string' ? cwd : '.'), loss } as const
    for (const lost of findLost(started)) add(describe(lost), lost.loss!)
  }

  const prototype = childProcess.ChildProcess.prototype as unknown as {
    spawn: (options: Record<'file' | 'args' | 'envPairs' | 'cwd', unknown>) => unknown
  }
  observe(prototype, 'spawn', ([{ file, args, envPairs, cwd }]) => {
    if (!Array.isArray(envPairs)) return
    // The first argument is the program again.
    const words = [file, ...(Array.isArray(args) ? args.slice(1) : [])].map(String)
    check(words, fromPairs(envPairs as string[]), cwd)
  })
  // These do not pass through the one above.
  for (const name of ['spawnSync', 'execFileSync', 'execSync'] as const) {
    observe(childProcess as unknown as Record<string, Method>, name, ([program, ...rest]) => {
      const options = rest.find((item) => typeof item === 'object' && !Array.isArray(item))
      const { env = process.env, cwd, shell } = (options ?? {}) as Record<string, unknown>
      const words = [program, ...(Array.isArray(rest[0]) ? rest[0] : [])].map(String)
      const isShell = name === 'execSync' || shell
      check(isShell ? ['sh', '-c', words.join(' ')] : words, (env ?? {}) as Environment, cwd)
    })
  }

  // A thread only reads NODE_OPTIONS again when it is given one of these options.
  const isThreadWatched = ({ env, execArgv }: { env?: unknown; execArgv?: unknown }) => {
    if (typeof env === 'object' && env !== null) return isWatched(env as Environment)
    return Array.isArray(execArgv) ? isWatched(process.env) : Boolean(process.env[variable])
  }
  const { Worker } = threads
  const Watched = new Proxy(Worker, {
    construct(target, args, newTarget) {
      const worker = Reflect.construct(target, args, newTarget) as object
      quietly(() => {
        if (!isThreadWatched((args[1] ?? {}) as object)) add('(a worker thread)', 'env')
      })
      return worker
    },
  })
  threads.Worker = Watched
  Object.defineProperty(Worker.prototype, 'constructor', {
    ...Object.getOwnPropertyDescriptor(Worker.prototype, 'constructor'),
    value: Watched,
  })
  syncBuiltinESMExports()
}

/** Everything that was found by the processes that wrote into this folder. */
export function readEscapes(folder: string): Escape[] {
  const lines = readdirSync(folder)
    .filter((name) => name.endsWith(EXTENSION))
    .flatMap((name) => readFileSync(join(folder, name), 'utf8').split('\n'))
  // The last line may still be on its way.
  return [...new Set(lines)].flatMap((line) => {
    try {
      return [JSON.parse(line) as Escape]
    } catch {
      return []
    }
  })
}

/** Whether this process is one of these programs. */
const isProgram = (names: string) =>
  new RegExp(`[\\\\/](?:${names})(?:[\\\\/]|(?:-cli|-shell)?(?:\\.[cm]?js)?$)`).test(
    process.argv[1] ?? '',
  )

type Method = (...args: never[]) => unknown

/** Looks at the arguments of a function before it runs. Its name, length and result stay. */
function observe<Name extends string, Args extends unknown[]>(
  holder: Record<Name, (...args: Args) => unknown>,
  name: Name,
  see: (args: Args) => void,
): void {
  holder[name] = new Proxy(holder[name], {
    apply(target, self, args) {
      quietly(() => see(args as Args))
      return Reflect.apply(target, self, args) as unknown
    },
  })
}

/** The app matters more than the report. */
function quietly(action: () => void): void {
  try {
    action()
  } catch {
    // What could not be understood is left out.
  }
}

const fromPairs = (pairs: string[]): Environment =>
  Object.fromEntries(
    pairs.map((pair) => {
      const equals = pair.indexOf('=', 1)
      return [pair.slice(0, equals), pair.slice(equals + 1)]
    }),
  )

function readVariable(env: Environment, name: string): string | undefined {
  if (env[name] !== undefined || !windows) return env[name]
  const key = Object.keys(env).find((item) => item.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]
}

// What a command starts

const NODE = /^(?:node|nodejs|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)(?:\.(?:exe|cmd))?$/i
const SHELL = /^(?:(?:ba|da|z|k|a)?sh|cmd)(?:\.exe)?$/i
/** Node.js and npm answer these without running anything. */
const ONLY_ANSWERS = /^(?:-v|--version|-h|--help)$/
/** Vitest starts it with an empty env in each run, and it only stops the workers that were left. */
const ONLY_HELPS = /(?:^|[\\/])node_modules[\\/]vitest[\\/]dist[\\/]workers[\\/]watchdog\.js$/
/** Words that come before the program itself. */
const BEFORE = /^(?:if|then|else|elif|do|while|until|!|time|exec|command|nohup)$/
const SETS_ENV = /^(?:env|cross-env|cross-env-shell)$/
const ASSIGNMENT = /^(\w+)=([^]*)$/

/** Scripts can call each other. */
const MOST_DEPTH = 4
const MOST_COMMANDS = 300

/** The Node.js programs that run without the preload when this is started. */
function findLost(started: Started, depth = 0): Started[] {
  const { words, env, cwd, loss } = started
  const [program = '', ...args] = words
  if (depth > MOST_DEPTH) return []
  const name = basename(program)
  if (program === process.execPath || NODE.test(name)) {
    const isSilent = ONLY_ANSWERS.test(args[0] ?? '') || args.some((arg) => ONLY_HELPS.test(arg))
    return loss && !isSilent ? [started] : []
  }
  if (SHELL.test(name)) {
    const flag = args.findIndex((arg) => /^(?:-\w*c|\/c)$/i.test(arg))
    const text = args.slice(flag + 1).find((arg) => arg !== '--')
    if (flag !== -1) return findInScript(text ?? '', started, depth)
  }
  const file = SHELL.test(name) ? args.find((arg) => !arg.startsWith('-')) : program
  const content = file === undefined ? '' : readProgram(file, readVariable(env, 'PATH') ?? '', cwd)
  if (/^#!.*\bnode\b/.test(content)) return loss ? [started] : []
  if (!/^#!.*sh\b/.test(content) && !(SHELL.test(name) && content)) return []
  return loss || content.includes('NODE_OPTIONS') ? findInScript(content, started, depth) : []
}

/** Follows what a shell would do, as far as NODE_OPTIONS goes. */
function findInScript(text: string, { env, cwd, loss: before }: Started, depth: number): Started[] {
  const found: Started[] = []
  let loss = before
  for (const words of readCommands(text).slice(0, MOST_COMMANDS)) {
    /** What this command alone has. */
    let own = loss
    let index = 0
    let isEnv = false
    for (; index < words.length; index++) {
      const word = words[index]!
      const [, name, value = ''] = ASSIGNMENT.exec(word) ?? []
      if (name !== undefined) {
        if (name === 'NODE_OPTIONS') own = keepsOptions(value) ? own : 'replaced'
      } else if (isEnv && word.startsWith('-')) {
        if (/^(?:-|-i|--ignore-environment)$/.test(word)) own = 'replaced'
        if (/^(?:-u|--unset)$/.test(word) && words[++index] === 'NODE_OPTIONS') own = 'replaced'
      } else if (SETS_ENV.test(basename(word))) isEnv = true
      else if (!BEFORE.test(word)) break
    }
    const [program, ...args] = words.slice(index)
    if (program === undefined) {
      // Only assignments, and the variable was already exported.
      if (!isEnv) loss = own
    } else if (/^(?:export|set)$/i.test(program)) {
      const value = args
        .map((arg) => ASSIGNMENT.exec(arg))
        .findLast((m) => m?.[1] === 'NODE_OPTIONS')
      if (value && !keepsOptions(value[2]!)) loss = 'replaced'
    } else if (program === 'unset') {
      if (args.includes('NODE_OPTIONS')) loss = 'replaced'
    } else {
      found.push(...findLost({ words: [program, ...args], env, cwd, loss: own }, depth + 1))
    }
  }
  return found
}

/** Whether the new value has the old one in it. */
const keepsOptions = (value: string) => /[$%]\{?NODE_OPTIONS\b/.test(value) || hasPreload(value)

const TOKEN =
  /#[^\n]*|\\\n|&&|\|\||[\n;&|(){}]|(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|\$\{[^}]*\}|\$\([^)]*\)|[^\s"'\\;&|(){}])+/g

/** Splits the text of a script into its commands, as lists of words without their quotes. */
function readCommands(text: string): string[][] {
  // cmd.exe is given all of it in quotes.
  const [, inside] = (windows && /^"([^]*)"$/.exec(text)) || []
  const commands: string[][] = [[]]
  for (const [token] of (inside ?? text).matchAll(TOKEN)) {
    if (token.startsWith('#') || token === '\\\n') continue
    if (/^(?:&&|\|\||[\n;&|(){}])$/.test(token)) commands.push([])
    else commands.at(-1)!.push(token.replace(/"((?:\\[^]|[^"\\])*)"|'([^']*)'/g, '$1$2'))
  }
  return commands.filter((words) => words.length)
}

const HEAD_SIZE = 32 * 1024
const programs = new Map<string, string>()

/** The beginning of a program, if it is a script. The shell looks for it in the PATH. */
function readProgram(program: string, path: string, cwd: string): string {
  const key = JSON.stringify([program, path, cwd])
  let content = programs.get(key)
  if (content !== undefined) return content
  const folders = /[\\/]/.test(program) ? [''] : path.split(delimiter)
  const endings = windows ? ['.cmd', ''] : ['']
  content = ''
  search: for (const folder of folders) {
    for (const ending of endings) {
      const file = resolve(cwd, folder, program + ending)
      const head = readHead(file)
      if (head === undefined) continue
      // The files that npm makes for Windows have no line that says what they are.
      content = ending && /\bnode\b/.test(head) ? '#!node' : /^#!/.test(head) ? head : ''
      break search
    }
  }
  if (programs.size < 1000) programs.set(key, content)
  return content
}

function readHead(file: string): string | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(file, 'r')
    const buffer = Buffer.alloc(HEAD_SIZE)
    return buffer.toString('utf8', 0, readSync(descriptor, buffer, 0, HEAD_SIZE, 0))
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

// How it is called in the report

/** Never has an argument that could be data. */
function describe({ words, env, loss }: Started): string {
  const { npm_lifecycle_event: script = '' } = env
  const isOfScript = loss === 'replaced' && isProgram('npm|npx|pnpm|yarn|corepack|cross-env')
  if (isOfScript && /^[\w:.@/-]{1,60}$/.test(script)) {
    return `(npm script ${script})`
  }
  const isFile = (word: string, index: number) =>
    /^[^-].*\.[cm]?[jt]s$/.test(word) &&
    !/^(?:-r|--require|--import|--(?:experimental-)?loader)$/.test(words[index - 1] ?? '')
  const program = words[0]!
  const isNode = program === process.execPath || /^node(?:\.exe)?$/i.test(basename(program))
  const name = basename(words.slice(1).find((word, index) => isFile(word, index + 1)) ?? program)
  // A long number in a name can be a document.
  const isSafe = /^[\w$-]{1,40}(?:\.[\w$-]{1,40})*$/.test(name) && !/\d{4}|(?:\d.*){6}/.test(name)
  return isSafe && !(isNode && name === basename(program))
    ? `(child process ${name})`
    : '(child process of node)'
}
