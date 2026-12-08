/**
 * The task list (`create_todo`, `create_todos`, `update_todos`, `list_todos`): one list per
 * conversation, held in memory for the spike. A durable version would keep it in a pi-durable
 * document so a restart finds it.
 */

import type { ConversationId, ToolRegistration } from '@earendil-works/pi-durable'
import { defineTool } from '@earendil-works/pi-durable'
import { arr, obj, oneOf, str } from '@earendil-works/pi-schema'

import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'

import { now } from './event-queue.ts'

/** The most characters a todo's title keeps in an event. */
const TITLE_CHARACTERS = 100

type Status = 'pending' | 'in-progress' | 'completed'

interface Todo {
  id: string
  description: string
  status: Status
}

/**
 * The task-list tools, reporting each change as a `tool-call` with the list.
 * @param push - Pushes an event.
 * @param agentName - The agent of a conversation.
 * @returns the four tools
 */
export function createTodoTools(
  push: (event: HarnessEvent) => void,
  agentName: (id: ConversationId) => string
): ToolRegistration[] {
  const lists = new Map<ConversationId, Todo[]>()
  const listOf = (id: ConversationId): Todo[] => {
    const list = lists.get(id) ?? []
    lists.set(id, list)
    return list
  }
  const answer = (id: ConversationId, tool: string) => {
    const list = listOf(id)
    push({
      event: 'tool-call',
      at: now(),
      agent: agentName(id),
      tool,
      outcome: 'ok',
      todos: list.map((todo) => ({ title: todo.description.slice(0, TITLE_CHARACTERS), status: todo.status }))
    })
    return { output: [{ type: 'text' as const, text: JSON.stringify(list) }] }
  }
  const add = (id: ConversationId, description: string): void => {
    const list = listOf(id)
    list.push({ id: `todo_${list.length + 1}`, description, status: 'pending' })
  }
  return [
    defineTool({
      name: 'create_todo',
      description: 'Add one item to your todo list',
      parameters: obj({ description: str() }),
      execute: async (args, api) => {
        add(api.conversationId, args.description)
        return answer(api.conversationId, 'create_todo')
      }
    }),
    defineTool({
      name: 'create_todos',
      description: 'Add several items to your todo list',
      parameters: obj({ descriptions: arr(str()) }),
      execute: async (args, api) => {
        for (const description of args.descriptions) {
          add(api.conversationId, description)
        }
        return answer(api.conversationId, 'create_todos')
      }
    }),
    defineTool({
      name: 'update_todos',
      description: 'Change the status of items on your todo list',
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
        return answer(api.conversationId, 'update_todos')
      }
    }),
    defineTool({
      name: 'list_todos',
      description: 'Show your todo list',
      parameters: obj({}),
      execute: async (_args, api) => answer(api.conversationId, 'list_todos')
    })
  ]
}
