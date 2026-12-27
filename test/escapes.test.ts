import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, suite, test } from 'node:test'
import { readEscapes } from '../src/escapes.ts'

const windows = process.platform === 'win32'
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'escapes test-')))
after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10 }))

// The preload is always next to it.
copyFileSync(new URL('../src/escapes.ts', import.meta.url), join(folder, 'escapes.mts'))
write('preload.cjs', `require('./escapes.mts').watchEscapes(process.env.NOTES, 'NOTES')`)
write('other/preload.cjs', '')
write('app.cjs', '')

function write(name: string, content: string): string {
  const file = join(folder, name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  chmodSync(file, 0o755)
  return file
}

/** Runs a command that has the preload, and returns what got away from it. */
function escapesOf(program: string, args: string[], cwd = folder): string[] {
  const notes = mkdtempSync(join(folder, 'notes-'))
  const NODE_OPTIONS = `--require ${JSON.stringify(join(folder, 'preload.cjs'))}`
  const env = { ...process.env, NODE_OPTIONS, NOTES: notes, NODE_TEST_CONTEXT: undefined }
  const { status, stderr } = spawnSync(program, args, { cwd, env, encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  return readEscapes(notes).map(({ name, reason }) => `${name} ${reason}`)
}
const inApp = (code: string) =>
  escapesOf(process.execPath, [
    '--eval',
    `const { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork } = require('node:child_process')
    const { Worker, SHARE_ENV } = require('node:worker_threads')
    const node = process.execPath
    const env = { PATH: process.env.PATH }
    ${code}`,
  ])

const OWN_ENV = 'the app started it with an env that leaves out NODE_OPTIONS'
const REPLACED = 'it replaces NODE_OPTIONS'

suite('what gets away', () => {
  const cases: [code: string, name: string][] = [
    [`spawn(node, ['app.cjs'], { env })`, '(child process app.cjs)'],
    [`spawnSync(node, ['--require', './app.cjs', '-e', ''], { env })`, '(child process of node)'],
    [`execFile(node, ['app.cjs', '4242424242424242.js'], { env })`, '(child process app.cjs)'],
    [`execFileSync('node', ['app.cjs'], { env })`, '(child process app.cjs)'],
    [`fork('app.cjs', { env })`, '(child process app.cjs)'],
    [`exec('cd . && A=1 node app.cjs', { env })`, '(child process app.cjs)'],
    [`execSync('node "app.cjs"', { env })`, '(child process app.cjs)'],
    [`spawn('node app.cjs', { env, shell: true })`, '(child process app.cjs)'],
    [`delete process.env.NOTES; spawn(node, ['app.cjs'])`, '(child process app.cjs)'],
    [
      `spawn(node, ['app.cjs'], { env: { ...process.env, NODE_OPTIONS: '--require ./other/preload.cjs' } })`,
      '(child process app.cjs)',
    ],
    [`new Worker('', { eval: true, env: {} })`, '(a worker thread)'],
  ]
  for (const [code, name] of cases) {
    test(code, () => assert.deepEqual(inApp(code), [`${name} ${OWN_ENV}`]))
  }

  test('programs that are scripts', { skip: windows }, () => {
    write('bin/tool', '#!/usr/bin/env -S node --no-warnings\n')
    // As pnpm writes them.
    write(
      'bin/shim',
      '#!/bin/sh\nif [ -x "$x/node" ]; then\n  exec "$x/node" app.cjs "$@"\nelse\n  exec node app.cjs "$@"\nfi\n',
    )
    const env = `const env = { PATH: '${join(folder, 'bin')}:' + process.env.PATH }`
    const run = (code: string) => inApp(`{ ${env}; ${code} }`)
    assert.deepEqual(run(`exec('tool', { env })`), [`(child process tool) ${OWN_ENV}`])
    assert.deepEqual(run(`spawn('./bin/tool', { env })`), [`(child process tool) ${OWN_ENV}`])
    // One for each branch, and they have the same name.
    const both = run(`exec('shim', { env })`)
    assert.ok(both.includes(`(child process app.cjs) ${OWN_ENV}`), String(both))
  })

  test('scripts that replace the variable', { skip: windows }, () => {
    write(
      'replaces.sh',
      '#!/bin/sh\n# a comment\nexport NODE_OPTIONS="--no-warnings"\nnode ../app.cjs\n',
    )
    const scripts: Record<string, string> = {
      prefix: 'NODE_OPTIONS=--no-warnings A=1 node ../app.cjs',
      later: 'node ../app.cjs && NODE_OPTIONS="--no-warnings --no-deprecation" node ../app.cjs',
      env: 'env NODE_OPTIONS= node ../app.cjs',
      other: 'NODE_OPTIONS="--require ../other/preload.cjs" node ../app.cjs',
      unset: 'unset NODE_OPTIONS; node ../app.cjs',
      file: '../replaces.sh',
      sh: 'sh ../replaces.sh',
    }
    const outer = Object.keys(scripts).map((name) => [`run:${name}`, `npm run ${name}`])
    const all = { ...scripts, ...Object.fromEntries(outer) }
    write('project/package.json', JSON.stringify({ scripts: all }))
    for (const name of Object.keys(scripts)) {
      const found = escapesOf('npm', ['run', `run:${name}`], join(folder, 'project'))
      assert.deepEqual(found, [`(npm script ${name}) ${REPLACED}`])
    }
  })
})

suite('what does not', () => {
  const codes = [
    `spawn(node, ['app.cjs'], { env: { ...process.env, A: '1' } })`,
    `spawnSync(node, ['app.cjs']); execSync('node app.cjs'); fork('app.cjs')`,
    `new Worker('', { eval: true, execArgv: [] }); new Worker('', { eval: true, env: SHARE_ENV })`,
    `class Mine extends Worker {}; new Mine('', { eval: true, env: { ...process.env } })`,
    // It has nothing to do with Node.js, or runs nothing.
    `execSync('git --version || echo node', { env }); spawnSync(node, ['--version'], { env })`,
  ]
  for (const code of codes) test(code, () => assert.deepEqual(inApp(code), []))

  test('the helper of Vitest, and nothing else with that name', () => {
    const helper = 'node_modules/vitest/dist/workers/watchdog.js'
    write(helper, '')
    write('watchdog.js', '')
    assert.deepEqual(inApp(`fork('${helper}', { env })`), [])
    assert.deepEqual(inApp(`fork('watchdog.js', { env })`), [
      `(child process watchdog.js) ${OWN_ENV}`,
    ])
  })

  test('ordinary scripts of npm, npx and sh', { skip: windows }, () => {
    write('good.sh', '#!/bin/sh\nset -e\necho "NODE_OPTIONS=$NODE_OPTIONS" >&2\nnode app.cjs\n')
    write('ordinary/node_modules/.bin/tool', '#!/usr/bin/env node\n')
    const scripts = {
      prestart: 'echo "NODE_OPTIONS=--x node"',
      start: 'npm run keeps && npm run other && npx tool && tool',
      keeps: 'NODE_OPTIONS="$NODE_OPTIONS --no-warnings" node ../app.cjs',
      other: `NODE_OPTIONS=--x true && sh -c 'cd .. && ./good.sh'`,
    }
    write('ordinary/package.json', JSON.stringify({ scripts }))
    assert.deepEqual(escapesOf('npm', ['start'], join(folder, 'ordinary')), [])
  })
})

test('the app sees the same functions', () => {
  const code = `
    const childProcess = require('node:child_process')
    const { Worker } = require('node:worker_threads')
    const { spawnSync, execSync, execFileSync, ChildProcess } = childProcess
    const all = [spawnSync, execSync, execFileSync, ChildProcess.prototype.spawn, Worker]
    const worker = new Worker('', { eval: true })
    const caught = []
    for (const run of [() => Worker('x'), () => new Worker(1), () => spawnSync(1), () => execSync('exit 3', { stdio: 'pipe' })]) {
      try { run() } catch (error) { caught.push(error.code ?? error.status ?? error.message) }
    }
    console.log(JSON.stringify([
      all.map((item) => [item.name, item.length]), Object.keys(childProcess), caught,
      worker instanceof Worker, worker.constructor === Worker, worker.listenerCount('exit'),
      spawnSync(process.execPath, ['-p', '6*7'], { encoding: 'utf8' }).stdout, execSync('echo hi', { env: null, encoding: 'utf8' }),
    ]))`
  const run = (NODE_OPTIONS: string) =>
    spawnSync(process.execPath, ['--eval', code], {
      env: { ...process.env, NODE_OPTIONS, NOTES: folder, NODE_TEST_CONTEXT: undefined },
      encoding: 'utf8',
    })
  const alone = run('')
  const watched = run(`--require ${JSON.stringify(join(folder, 'preload.cjs'))}`)
  assert.ok(alone.stdout, alone.stderr)
  assert.equal(watched.stdout, alone.stdout, watched.stderr)
})
