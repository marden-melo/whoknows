import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { suite, test } from 'node:test'
import { accept, findUnexpected, parseAccepted } from '../src/accepted.ts'
import { formatReport } from '../src/format.ts'
import type { HostReport, Report } from '../src/report.ts'
import { VERSION } from '../src/version.ts'
import { app, factsOf, folder, serveRaw, watch, whoknows } from './helpers.ts'

const node = (code: string) => ['--', process.execPath, ...app(code)]
const send = (port: number, body: string) =>
  `await (await fetch('http://localhost:${port}/', { method: 'POST', body: ${JSON.stringify(`${body} END-OF-REQUEST`)} })).text()
   console.log('from the app')`

suite('output', { concurrency: 4 }, () => {
  test('one line per host, on stderr, when the app ends', async () => {
    const [first, second] = [await serveRaw(), await serveRaw()]
    const { stdout, stderr, code } = await whoknows([
      '--local',
      ...node(
        `${send(first.port, 'maria@example.com 529.982.247-25')}\n${send(second.port, 'hi')}`,
      ),
    ])
    assert.equal(code, 0)
    assert.equal(stdout, 'from the app\nfrom the app\n')
    assert.match(stderr, new RegExp(`^localhost:${first.port} +cpf, email in body$`, 'm'))
    assert.match(stderr, new RegExp(`^localhost:${second.port} +nothing found$`, 'm'))
    assert.match(stderr, /^1 of 2 hosts got data that whoknows recognizes\.$/m)
  })

  test('the host has a line of its own in a narrow terminal', () => {
    const finding = { kind: 'email', part: 'body', field: 'user.email', as: null } as const
    const host = { host: 'api.example.com', local: false, sent: 1, notInspected: [] }
    const report = { format: 1, hosts: [{ ...host, found: [finding] }] } as const
    const format = (columns: number) =>
      formatReport(structuredClone(report) as unknown as Report, { columns })
        .split('\n')
        .slice(2, 4)
    assert.deepEqual(format(80), ['api.example.com  email in body user.email', ''])
    assert.deepEqual(format(30), ['api.example.com', '  email in body user.email'])
  })

  test('this same computer is left out, and that is said', async () => {
    const { port } = await serveRaw()
    const { stderr } = await whoknows(node(send(port, 'maria@example.com')))
    assert.match(stderr, /Nothing was sent to another computer while it ran\./)
    assert.match(stderr, new RegExp(`Left out, on this computer: localhost:${port}\\.`))
  })

  test('--live shows it before the end', async () => {
    const { port } = await serveRaw()
    const wait = `${send(port, 'maria@example.com')}
      await new Promise((done) => setTimeout(done, 1500))
      console.error('the end')`
    const { stderr } = await whoknows(['--live', '--local', ...node(wait)])
    assert.match(
      stderr,
      new RegExp(`^whoknows {2}localhost:${port} {2}email in body\\n[^]*the end`),
    )
  })

  test('--json leaves only the report on stdout', async () => {
    const { port } = await serveRaw()
    const { report, stderr } = await watch(send(port, 'maria@example.com'))
    assert.equal(stderr, 'from the app\n')
    assert.deepEqual(report, {
      format: 1,
      hosts: [
        {
          host: `localhost:${port}`,
          local: true,
          sent: 1,
          found: [{ kind: 'email', part: 'body', field: null, as: null }],
          notInspected: [],
        },
      ],
    })
  })
})

suite('accepted', { concurrency: 2 }, () => {
  test('fails only with something new', async () => {
    const file = join(folder, 'accepted.json')
    const { port } = await serveRaw()
    const run = (option: string, body: string) =>
      whoknows(['--local', option, file, ...node(send(port, body))])
    const first = await run('--save', 'maria@example.com')
    assert.equal(first.code, 0)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      format: 1,
      accepted: { [`localhost:${port}`]: ['email'] },
    })

    const [same, more] = await Promise.all([
      run('--baseline', 'joana@example.com'),
      run('--baseline', 'maria@example.com 529.982.247-25'),
    ])
    assert.equal(same.code, 0)
    assert.match(same.stderr, /Everything here was already accepted/)
    assert.equal(more.code, 1)
    assert.match(more.stderr, new RegExp(`Not accepted in .*:\\n {2}localhost:${port} {2}cpf\\n`))

    await run('--save', '529.982.247-25')
    assert.deepEqual(parseAccepted(readFileSync(file, 'utf8')).accepted, {
      [`localhost:${port}`]: ['cpf', 'email'],
    })
  })

  test('hosts by the end of the name, and what was not inspected', () => {
    const host = (name: string, kinds: string[], notInspected: string[] = []): HostReport => ({
      ...{ host: name, local: false, sent: 1, notInspected },
      found: kinds.map((kind) => ({ kind, part: 'body', field: null, as: null })),
    })
    const report = {
      format: 1 as const,
      hosts: [
        host('o1.ingest.example.com', ['email', 'email']),
        host('example.com', ['email']),
        host('files.example.net', [], ['image/png content']),
        host('clean.example.net', []),
      ],
    }
    const before = { format: 1 as const, accepted: { '*.ingest.example.com': ['email'] } }
    const unexpected = [
      { host: 'example.com', kind: 'email' },
      { host: 'files.example.net', kind: 'not-inspected' },
    ]
    assert.deepEqual(findUnexpected(report, before), unexpected)
    const after = accept(report, before)
    assert.deepEqual(after.accepted, {
      '*.ingest.example.com': ['email'],
      'example.com': ['email'],
      'files.example.net': ['not-inspected'],
    })
    assert.deepEqual(findUnexpected(report, after), [])
  })

  test('a file that is something else is refused before running anything', async () => {
    const wrong = join(folder, 'wrong.json')
    writeFileSync(wrong, '{"format":1,"accepted":{"a":"email"}}')
    const data = join(folder, 'data.csv')
    writeFileSync(data, 'maria@example.com')
    for (const args of [
      ['--baseline', wrong],
      ['--baseline', data],
      ['--save', wrong],
      ['--baseline', join(folder, 'nothing.json')],
    ]) {
      const { code, stdout, stderr } = await whoknows([...args, ...node('console.log("ran")')])
      assert.equal(code, 2)
      assert.equal(stdout, '')
      assert.match(stderr, /Could not read/)
      assert.doesNotMatch(stderr, /maria/)
    }
  })
})

suite('the command', { concurrency: 4 }, () => {
  test('its options are its own, with or without --', async () => {
    const command = [process.execPath, '--eval', 'console.log(process.argv.at(-1))', 'x', '--json']
    for (const dashes of [['--'], []]) {
      assert.equal((await whoknows([...dashes, ...command])).stdout, '--json\n')
    }
  })

  test('NODE_OPTIONS is kept', async () => {
    const env = { NODE_OPTIONS: '--title=mine' }
    const { stdout } = await whoknows(node('console.log(process.title)'), { env })
    assert.equal(stdout, 'mine\n')
  })

  test('npm scripts, and a warning when they replace NODE_OPTIONS', async () => {
    const cwd = join(folder, 'project')
    mkdirSync(cwd)
    const scripts = { good: 'node app.cjs', bad: 'NODE_OPTIONS=--title=x node app.cjs' }
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts }))
    writeFileSync(join(cwd, 'app.cjs'), `console.log('env', Boolean(process.env.WHOKNOWS_DIR))`)
    const good = await whoknows(['--', 'npm', 'run', '--silent', 'good'], { cwd })
    assert.match(good.stdout, /env true/)
    assert.doesNotMatch(good.stderr, /replaces NODE_OPTIONS/)
    const bad = await whoknows(['--', 'npm', 'run', '--silent', 'bad'], { cwd })
    assert.match(bad.stderr, /the script "bad" replaces NODE_OPTIONS/)
    // At the end too, where it can't be missed, and not as if everything was fine.
    assert.match(bad.stderr, /^\(npm script bad\) {2}not inspected: it replaces NODE_OPTIONS$/m)
  })

  test('one that does not exist, or that is not Node.js', async () => {
    const missing = await whoknows(['--', 'there-is-no-such-command'])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /There is no command "there-is-no-such-command"/)
    // Node.js answers this one without loading anything, like any other program would.
    const other = await whoknows(['--', process.execPath, '--version'])
    assert.equal(other.code, 2)
    assert.match(other.stderr, /did not start any Node\.js process/)
  })

  test('a Node.js that can no longer be watched is not called clean', async () => {
    const change = join(folder, 'change.cjs')
    // Only in the app, because the command line needs it to write to a pipe.
    const damage = "delete require('node:net').Socket.prototype._writeGeneric"
    writeFileSync(change, `if (process.env.WHOKNOWS_DIR) ${damage}`)
    // Quoted the way NODE_OPTIONS needs, because of the backslashes on Windows.
    const env = { NODE_OPTIONS: `--require ${JSON.stringify(change)}` }
    const { code, stderr } = await whoknows(node(''), { env })
    assert.equal(code, 2)
    assert.match(
      stderr,
      /Could not watch the command\. This version of Node\.js has other internals/,
    )
    assert.doesNotMatch(stderr, /Nothing was sent/)
  })

  test('processes and threads that escape are not called clean', async () => {
    const { report } = await watch(`
      import { Worker } from 'node:worker_threads'
      new Worker('', { eval: true, env: {} })`)
    assert.deepEqual(factsOf(report, '(a worker thread)'), [
      '? the app started it with an env that leaves out NODE_OPTIONS',
    ])
    const child = await Promise.all(
      ['spawn', 'spawnSync'].map((name) =>
        watch(`
          import { ${name} } from 'node:child_process'
          ${name}(process.execPath, ['--eval', ''], { env: { PATH: process.env.PATH } })`),
      ),
    )
    for (const { report } of child) assert.equal(report.hosts[0]!.host, '(child process of node)')
    const named = await watch(`
      import { spawnSync } from 'node:child_process'
      spawnSync(process.execPath, ['--require', 'node:fs', '/a/watchdog.js', 'maria'], { env: {} })`)
    assert.equal(named.report.hosts[0]!.host, '(child process watchdog.js)')
    const normal = await watch(`
      import { spawnSync } from 'node:child_process'
      import { Worker } from 'node:worker_threads'
      spawnSync(process.execPath, ['--eval', ''], { env: { ...process.env, A: '1' } })
      new Worker('', { eval: true, execArgv: [] })`)
    assert.deepEqual(normal.report.hosts, [])
  })

  test('a process that goes on after the command is not called clean', async () => {
    const { report } = await watch(`
      import { spawn } from 'node:child_process'
      const wait = 'setTimeout(() => {}, 6000)'
      spawn(process.execPath, ['--eval', wait], { detached: true, stdio: 'ignore' }).unref()
      // Until it has been loaded in the other process.
      await new Promise((done) => setTimeout(done, 1500))`)
    assert.deepEqual(factsOf(report, '(a process that is still running)'), [
      '? it did not end with the command, and what it sends from now on is not seen',
    ])
  })

  test('mistakes say what to do next', async () => {
    const messages: [args: string[], message: RegExp][] = [
      [['dev'], /no command "dev"\. For a script of your package\.json: whoknows -- npm run dev/],
      [['--track', '--', 'node'], /--track needs a value/],
      [
        ['--baseline', join(folder, 'x.json'), '--', 'node'],
        /no such file\.\nTo make a new one: whoknows --save/,
      ],
      [['--save', join(folder, 'no', 'x.json'), '--', 'node'], /there is no folder/],
    ]
    for (const [args, message] of messages) {
      const { code, stderr } = await whoknows(args)
      assert.equal(code, 2)
      assert.match(stderr, message)
    }
  })

  test('the temporary folder is deleted', async () => {
    const { stdout } = await whoknows(node('console.log(process.env.WHOKNOWS_DIR)'))
    assert.equal(existsSync(stdout.trim()), false)
  })

  test('a signal reaches it', { skip: process.platform === 'win32' }, async () => {
    const code = `
      process.on('SIGTERM', () => { console.log('stopping'); process.exit(3) })
      setInterval(() => {}, 1000)
      process.kill(process.ppid, 'SIGTERM')`
    const { stdout, code: exit } = await whoknows(node(code))
    assert.equal(stdout, 'stopping\n')
    assert.equal(exit, 3)
  })

  test('help, version and mistakes', async () => {
    assert.match((await whoknows(['--help'])).stdout, /whoknows \[options\] -- <command>/)
    assert.equal((await whoknows(['-v'])).stdout, `${VERSION}\n`)
    for (const args of [[], ['--nope', '--', 'node'], ['--track']]) {
      const { code, stderr } = await whoknows(args)
      assert.equal(code, 2)
      assert.match(stderr, /whoknows --help/)
    }
    const twice = await whoknows(['--track', 'a=12345', '--track', 'a=67890', '--', 'node'])
    assert.match(twice.stderr, /the same name/)
  })
})
