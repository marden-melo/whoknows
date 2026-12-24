// Runs in every Node.js process and worker thread of the app, before the app's own code.
// It is CommonJS because `--require` finishes before the app starts.
{
  const LOADED = Symbol.for('whoknows')
  if (!(LOADED in globalThis)) {
    Object.defineProperty(globalThis, LOADED, { value: true })
    try {
      const extension = __filename.endsWith('.cts') ? 'ts' : 'js'
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const watcher = require(`./watch.${extension}`) as typeof import('./watch.ts')
      watcher.start()
    } catch {
      // The app matters more than the report. The command says when nothing was watched.
    }
  }
}
