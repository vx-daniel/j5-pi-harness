/**
 * Starts one command server and ends it with the harness (#6): `bun watchdog.ts <program> [arg ...]`.
 *
 * The server gets the watchdog's own stdin, stdout and stderr, so the MCP client talks to it
 * directly, and runs in a process group of its own. The watchdog ends that group when:
 * - its parent, the harness, is gone: its parent process id changes (the orphan is adopted).
 *   A server busy in a call does not end when its stdin closes, so a killed harness that is never
 *   resumed would leave it running; nothing else would end it locally.
 * - it is asked to end (the client's close sends SIGTERM): the server's own children go too.
 * It exits with the server's status when the server ends first.
 */

export {}

/** How often the parent is checked. */
const PARENT_CHECK_MILLISECONDS = 250

const [program, ...programArguments] = process.argv.slice(2)
if (program === undefined) {
  console.error('usage: watchdog.ts <program> [argument ...]')
  process.exit(2)
}

const parent = process.ppid
const server = Bun.spawn([program, ...programArguments], {
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
  // Its own process group, so ending it ends what it started too.
  detached: true
})

/**
 * Ends the server's process group, then the watchdog.
 * @param exitCode - The watchdog's exit status.
 */
function endAll(exitCode: number): never {
  try {
    process.kill(-server.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
  process.exit(exitCode)
}

process.on('SIGTERM', () => endAll(143))
process.on('SIGINT', () => endAll(130))
process.on('SIGHUP', () => endAll(129))

const parentCheck = setInterval(() => {
  if (process.ppid !== parent) {
    endAll(1)
  }
}, PARENT_CHECK_MILLISECONDS)

const status = await server.exited
clearInterval(parentCheck)
process.exit(status)
