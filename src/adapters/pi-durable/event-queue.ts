/**
 * The run's events as an async iterable: pushed in order, read once, ended after `run-ended`.
 */

import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'

/** An append-only event queue with one reader. */
export class EventQueue implements AsyncIterable<HarnessEvent> {
  private readonly buffer: HarnessEvent[] = []
  private waiting: (() => void) | undefined
  private ended = false

  /**
   * Adds an event; ignored after the end.
   * @param event - The event.
   */
  push(event: HarnessEvent): void {
    if (this.ended) {
      return
    }
    this.buffer.push(event)
    this.waiting?.()
  }

  /** Ends the iteration once the buffered events are read. */
  end(): void {
    this.ended = true
    this.waiting?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<HarnessEvent> {
    for (;;) {
      const next = this.buffer.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (this.ended) {
        return
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      this.waiting = resolve
      await promise
    }
  }
}

/**
 * Now, as an event's `at`.
 * @returns ISO 8601
 */
export function now(): string {
  return new Date().toISOString()
}
