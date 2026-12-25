# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Portuguese.

For a small fix, open the pull request directly. For a new option, a new kind of data or a change in behavior, open an issue first.

## Set up

You need Node.js 22.18 or newer and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/YOUR-NAME/whoknows
cd whoknows
pnpm install
pnpm run check
```

`pnpm run check` runs the types, the lint and the tests, the same as CI. Node.js runs the TypeScript files directly, so there is nothing to build while you work:

```sh
node src/cli.ts -- node your-app.js
```

## Where things are

| File                  | What it does                                                                    |
| --------------------- | ------------------------------------------------------------------------------- |
| `src/preload.cts`     | What `NODE_OPTIONS` loads into each process and worker thread                   |
| `src/watch.ts`        | Wraps the sockets, HTTP/2, UDP and the start of processes, and passes on a copy |
| `src/wire.ts`         | Reads HTTP/1, WebSocket and SMTP from the bytes and finds the destination       |
| `src/content.ts`      | Decodes the content and says in which field something was                       |
| `src/kinds.ts`        | Recognizes the kinds of data                                                    |
| `src/track.ts`        | Looks for the values given to `--track`                                         |
| `src/log.ts`          | The notes that the processes leave for the command line                         |
| `src/report.ts`       | Joins the notes into a report                                                   |
| `src/accepted.ts`     | The file used by `--save` and `--baseline`                                      |
| `src/run.ts`          | Runs your command and waits for its processes                                   |
| `src/escapes.ts`      | Finds the processes and threads that the app starts without the preload         |
| `src/node-options.ts` | Adds the preload to `NODE_OPTIONS`                                              |
| `src/format.ts`       | The text it prints                                                              |
| `src/cli.ts`          | The command line                                                                |

## Rules that keep it trustworthy

- **The app must not notice.** Same requests, answers and errors. Nothing from here may throw into the app. The tests in "the app does not change" run the same code with and without whoknows.
- **Never clean without having read it.** Anything that is skipped, cut or fails has to become a reason in `not inspected`.
- **No values.** Only hosts, kinds and field names go into the notes and the report. Never use a real person's data in a test or an issue.
- **Few false alarms.** A new kind needs a check digit, a strict format or a clear field name, and a test with things that look like it and are not.
- Whoknows has no runtime dependencies and makes no connections, and should stay that way.

## Pull requests

- One change per pull request.
- Fixing a bug? Add a test that fails without your fix.
- Tests use any free port and don't depend on exact times, because CI machines are slow.

You will get an answer, even if it is a no. If a week goes by in silence, leave a comment on the pull request.
