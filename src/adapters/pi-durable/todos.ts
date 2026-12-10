/**
 * The task list (`create_todo`, `create_todos`, `update_todos`, `list_todos`): one list per
 * conversation, held in memory for the spike (#5 in this repository: a document would survive a
 * restart). The tools report nothing themselves: the `tool-call` hook reads the list once a call
 * ends, so each call is one event.
 */

import type { ConversationId, ToolRegistration } from '@earendil-works/pi-durable'
import { defineTool } from '@earendil-works/pi-durable'
import { arr, obj, oneOf, str } from '@earendil-works/pi-schema'

/** A todo's status, as the model sets it. */
type Status = 'pending' | 'in-progress' | 'completed'

/** One item of an agent's list. */
export interface Todo {
  id: string
  description: string
  status: Status
}

/** The task-list tools, and each conversation's list as it stands. */
export interface TaskList {
  tools: ToolRegistration[]
  /**
   * A conversation's list.
   * @param id - The conversation.
   * @returns its items, in order
   */
  listOf(id: ConversationId): readonly Todo[]
}

/**
 * The task list's tools over lists kept per conversation.
 * @returns the tools and the lists
 */
export function createTaskList(): TaskList {
  const lists = new Map<ConversationId, Todo[]>()
  const listOf = (id: ConversationId): Todo[] => {
    const list = lists.get(id) ?? []
    lists.set(id, list)
    return list
  }
  const answer = (id: ConversationId) => ({
    output: [{ type: 'text' as const, text: JSON.stringify(listOf(id)) }]
  })
  const add = (id: ConversationId, description: string): void => {
    const list = listOf(id)
    list.splice(list.length, 0, { id: `todo_${list.length + 1}`, description, status: 'pending' })
  }
  const tools = [
    defineTool({
      name: 'create_todo',
      description: 'Add one item to your todo list. Before complex work, list each major step (create_todos adds several at once)',
      parameters: obj({ description: str() }),
      execute: async (args, api) => {
        add(api.conversationId, args.description)
        return answer(api.conversationId)
      }
    }),
    defineTool({
      name: 'create_todos',
      description: 'Add several items to your todo list: each major step of complex work, before you start it',
      parameters: obj({ descriptions: arr(str()) }),
      execute: async (args, api) => {
        for (const description of args.descriptions) {
          add(api.conversationId, description)
        }
        return answer(api.conversationId)
      }
    }),
    defineTool({
      name: 'update_todos',
      description:
        'Change the status of items on your todo list: in-progress as you start one, completed as soon as it is done. Batch several updates in one call; leave none pending or in-progress when you finish',
      parameters: obj({
        updates: arr(obj({ id: str(), status: oneOf(['pending', 'in-progress', 'completed']) }))
      }),
      execute: async (args, api) => {
        const list = listOf(api.conversationId)
        for (const update of args.updates) {
          const todo = list.find((item) => item.id === update.id)
          if (todo !== undefined) {
            todo.status = update.status as Status
          }
        }
        return answer(api.conversationId)
      }
    }),
    defineTool({
      name: 'list_todos',
      description: 'Show your todo list',
      parameters: obj({}),
      execute: async (_args, api) => answer(api.conversationId)
    })
  ]
  return { tools, listOf }
}
