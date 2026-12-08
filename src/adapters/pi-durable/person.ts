/**
 * The person's side of an attended run (A1 to A5): what they asked for next, and the questions
 * waiting on their answer.
 *
 * A tool question is durable: the call parks in a `beforeTool` gate on the `Approval` signal, keyed
 * by the call's id, and `approve` delivers the signal to the call's task, so a reopened store still
 * holds the question. A question for more turns is held in memory only (spike).
 */

import type { TaskId } from '@earendil-works/pi-durable'
import { defineSignal } from '@earendil-works/pi-durable'
import { bool, obj, opt, str } from '@earendil-works/pi-schema'

/** The person's answer to a tool question, delivered to the waiting call. */
export const Approval = defineSignal({
  name: 'j5.approval',
  version: 1,
  schema: obj({ allow: bool(), reason: opt(str()) })
})

/** What the person asked for, once the current turn has ended. */
export type PersonAction = { kind: 'say'; text: string } | { kind: 'end' } | { kind: 'stop' }

/** A question waiting on the person, by its `call`. */
export type Question =
  | { about: 'tool'; agent: string; taskId: TaskId }
  | { about: 'turns'; agent: string; answer: (approved: boolean) => void }

/** The person's actions, in order, and the open questions. */
export class PersonDesk {
  readonly questions = new Map<string, Question>()
  private readonly actions: PersonAction[] = []
  private waiting: (() => void) | undefined

  /**
   * Queues an action for the turn loop.
   * @param action - The action.
   */
  enqueue(action: PersonAction): void {
    this.actions.push(action)
    this.waiting?.()
  }

  /**
   * The next action, once there is one.
   * @returns the action
   */
  async next(): Promise<PersonAction> {
    for (;;) {
      const action = this.actions.shift()
      if (action !== undefined) {
        return action
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      this.waiting = resolve
      await promise
    }
  }

  /** Refuses every question for more turns: the run is stopping. */
  refuseAll(): void {
    for (const [call, question] of this.questions) {
      if (question.about === 'turns') {
        this.questions.delete(call)
        question.answer(false)
      }
    }
  }
}
