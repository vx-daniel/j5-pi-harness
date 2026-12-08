/**
 * Every process a run starts carries the run's tag in its environment, and its children inherit
 * it, so the run's processes can be found by the tag alone, whatever became of their parents
 * (pi-durable-subagents' `DSA_EXEC`, and number-5's conformance runner finding its probe the same
 * way). After a stop, and before a run resumes after its host was killed, the run sweeps: every
 * process still carrying its tag is killed. Linux only: elsewhere a process's environment is not
 * readable and the sweep finds nothing.
 */

import { readdirSync, readFileSync } from 'node:fs'

/** The variable carrying the run's tag. */
export const RUN_TAG_VARIABLE = 'J5_HARNESS_RUN'

/**
 * The processes whose environment carries the tag, this one excepted.
 * @param tag - The run's tag.
 * @returns their ids
 */
export function taggedProcesses(tag: string): number[] {
  if (process.platform !== 'linux') {
    return []
  }
  const wanted = `${RUN_TAG_VARIABLE}=${tag}`
  return readdirSync('/proc').flatMap((entry) => {
    const processId = Number(entry)
    if (!Number.isInteger(processId) || processId === process.pid) {
      return []
    }
    try {
      const variables = readFileSync(`/proc/${processId}/environ`, 'utf8').split('\0')
      return variables.includes(wanted) ? [processId] : []
    } catch {
      return []
    }
  })
}

/**
 * Kills every process carrying the tag.
 * @param tag - The run's tag.
 * @returns the ids it signalled
 */
export function sweepTagged(tag: string): number[] {
  const found = taggedProcesses(tag)
  for (const processId of found) {
    try {
      process.kill(processId, 'SIGKILL')
    } catch {
      // Gone meanwhile.
    }
  }
  return found
}
