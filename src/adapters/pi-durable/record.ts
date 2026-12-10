/**
 * Where a run keeps its pi-durable store. Without a record directory, in memory. With one, a
 * SQLite file there, held by one process at a time: pi-durable has no cross-process locking, and a
 * second opener of a store runs its live work twice (Enso #863). A lock file names the holder's
 * process; a lock whose holder is gone is taken over.
 *
 * A run is never resumed (#719): a record that already holds a store is refused, after the
 * processes its earlier host left are ended. Every attempt is a new run with its own id.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Storage } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

import { sweepTagged } from './process-tag.ts'

/** The store's file in the record directory. */
const STORE_FILE = 'pi-durable.sqlite'

/** The lock file: the holding process's id. */
const LOCK_FILE = 'lock'

/** The run the store belongs to, for whoever reads the record. */
const RUN_FILE = 'run-id'

/** A run's opened store. */
export interface RunRecord {
  storage: Storage
  /** Gives the lock back; call after the harness closed the store. */
  release(): void
}

/**
 * Whether a process is alive.
 * @param processId - Its id.
 * @returns true while it runs
 */
function isAlive(processId: number): boolean {
  try {
    process.kill(processId, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Takes the record directory's lock, or says who holds it.
 * @param directory - The record directory.
 * @throws when a live process holds it
 */
function takeLock(directory: string): void {
  const lock = join(directory, LOCK_FILE)
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' })
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
  const holder = Number.parseInt(readFileSync(lock, 'utf8'), 10)
  if (Number.isInteger(holder) && holder !== process.pid && isAlive(holder)) {
    throw new Error(`the run's record is held by process ${holder}: one process runs a store at a time`)
  }
  // The holder is gone: its host was killed. Take the lock over. A process id reused since is
  // taken for alive above, which refuses rather than risk two openers.
  writeFileSync(lock, `${process.pid}\n`)
}

/**
 * Opens a run's store.
 * @param runId - The run's id.
 * @param recordDirectory - Where the record lives, or null for memory.
 * @returns the record
 */
export async function openRecord(runId: string, recordDirectory: string | null): Promise<RunRecord> {
  if (recordDirectory === null) {
    return { storage: new MemoryStorage(), release: () => undefined }
  }
  mkdirSync(recordDirectory, { recursive: true })
  takeLock(recordDirectory)
  const release = (): void => rmSync(join(recordDirectory, LOCK_FILE), { force: true })
  try {
    const runFile = join(recordDirectory, RUN_FILE)
    if (existsSync(join(recordDirectory, STORE_FILE))) {
      const owner = existsSync(runFile) ? readFileSync(runFile, 'utf8') : ''
      // The lock was free, so the earlier host is gone: what it started may still run (Enso #863).
      // Its run's processes carry its id.
      if (owner !== '') {
        sweepTagged(owner)
      }
      throw new Error(
        `the record directory already holds run '${owner}': a run is never resumed (#719); start a new run with its own record directory`
      )
    }
    writeFileSync(runFile, runId)
    const storage = await openNodeSqliteStorage(join(recordDirectory, STORE_FILE))
    return { storage, release }
  } catch (error) {
    release()
    throw error
  }
}
