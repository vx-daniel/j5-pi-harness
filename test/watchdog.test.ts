// The watchdog a command server starts under (#6): ending it ends what the server started too.
// Its other half, ending the server when the harness is killed, is in scripts/durability.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const WATCHDOG_FILE = join(import.meta.dirname, '..', 'src', 'adapters', 'pi-durable', 'watchdog.ts')

/**
 * Whether a process runs (a zombie counts as gone).
 * @param processId - Its id.
 * @returns true while it runs
 */
function isRunning(processId: number): boolean {
  try {
    return !readFileSync(`/proc/${processId}/stat`, 'utf8').includes(') Z ')
  } catch {
    return false
  }
}

test("a SIGTERM to the watchdog ends the server's own children too", async () => {
  const watchdog = Bun.spawn([process.execPath, WATCHDOG_FILE, 'sh', '-c', 'sleep 600 & echo $!; wait'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit'
  })
  const reader = watchdog.stdout.getReader()
  const { value } = await reader.read()
  const grandchild = Number(new TextDecoder().decode(value).trim())
  expect(isRunning(grandchild)).toBe(true)

  watchdog.kill('SIGTERM')
  await watchdog.exited
  // Another process's death has no signal to await from here: poll /proc, bounded.
  const until = Date.now() + 2_000
  while (isRunning(grandchild) && Date.now() < until) {
    await Bun.sleep(50)
  }
  expect(isRunning(grandchild)).toBe(false)
})
