import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// When Node.js runs the TypeScript files directly, the preload is one of them too.
const extension = import.meta.url.endsWith('.ts') ? 'cts' : 'cjs'
const preload = fileURLToPath(new URL(`./preload.${extension}`, import.meta.url))

/**
 * Adds the preload to the options that are already there. It goes last because some tools
 * keep only the last `--require`.
 */
export function withPreload(existing: string | undefined, file = preload): string {
  // Inside double quotes, Node.js reads a backslash as an escape.
  const value = /[\s"]/.test(file) ? `"${file.replace(/["\\]/g, '\\$&')}"` : file
  const option = `--require ${value}`
  if (!existing?.trim()) return option
  return existing.includes(option) ? existing : `${existing} ${option}`
}

/**
 * The package.json script that `command` runs, if it replaces NODE_OPTIONS. The app would go
 * on running unwatched and nothing would say so.
 */
export function findScriptThatReplacesOptions(
  [program, ...args]: readonly [string, ...string[]],
  cwd: string,
): string | undefined {
  if (!/^(npm|pnpm|yarn|bun)(\.cmd)?$/.test(program)) return undefined
  try {
    const file = readFileSync(join(cwd, 'package.json'), 'utf8')
    const { scripts = {} } = JSON.parse(file) as { scripts?: Record<string, string> }
    const name = args.find((arg) => Object.hasOwn(scripts, arg))
    const script = name === undefined ? '' : scripts[name]!
    const replaces = /\bNODE_OPTIONS=/.test(script) && !/[$%]\{?NODE_OPTIONS\b/.test(script)
    return replaces ? name : undefined
  } catch {
    return undefined
  }
}
