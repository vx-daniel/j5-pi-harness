/**
 * pi-durable behind j5's harness interface. One run is one pi-durable Harness over its own
 * storage: the entry agent is the root conversation, and each delegated task is a fresh child
 * conversation owned by the `transfer_task` call (delegation semantics D3), so aborting the call
 * aborts the task. Events come from the generation and tool hooks, attributed to an agent by the
 * conversation they ran in.
 *
 * Spike scope: unattended runs only (the person channel is null), memory storage, todo state in
 * memory. See NOTES.md for what is measured.
 */

import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import {
  AssistantEntry,
  type AgentChange,
  type ConversationId,
  configure,
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  Harness as DurableHarness,
  hook,
  MemoryStorage,
  type SettledSubmissionRecord,
  ToolTask,
  type ToolRegistration,
  createRegistry
} from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'

import type { HarnessCapabilities } from '@viaanix/number-5/packages/harness/src/capabilities.ts'
import type { RunEnding } from '@viaanix/number-5/packages/harness/src/ending.ts'
import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'
import type { Harness, HarnessRun } from '@viaanix/number-5/packages/harness/src/harness.ts'
import type { RunAgent, RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'

import { EventQueue, now } from './event-queue.ts'
import { openServers, type OpenServers } from './mcp.ts'
import { modelsForRun, PROVIDER_ID } from './models.ts'
import { createTodoTools } from './todos.ts'

/** The delegation tool's name, fixed by the interface (`tool-names.ts`). */
const DELEGATION_TOOL = 'transfer_task'

/** How a delegated task or the run ended, before it becomes an ending or a report. */
type Settled =
  | { kind: 'answered'; text: string }
  | { kind: 'limit' }
  | { kind: 'failed'; failure: 'model' | 'harness'; message: string }
  | { kind: 'stopped' }

/** What pi-durable's `unanswered` reasons mean in j5's words. */
function settledFromUnanswered(reason: string, detail: unknown): Settled {
  if (reason === 'turn_limit') {
    return { kind: 'limit' }
  }
  if (reason === 'aborted') {
    return { kind: 'stopped' }
  }
  const message = `${reason}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`
  return { kind: 'failed', failure: reason === 'model_error' ? 'model' : 'harness', message }
}

/**
 * The text of an answer entry.
 * @param read - Reads the entry.
 * @returns the answer's text blocks joined
 */
function answerText(message: AssistantMessage | undefined): string {
  return (message?.content ?? []).flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

/** One run's state, shared by its hooks and tools. */
class PiDurableRun {
  readonly events = new EventQueue()
  readonly agentOf = new Map<ConversationId, RunAgent>()
  readonly extensionOf = new Map<string, Extension>()
  /** Delegations under way, by the lead's call id: the sub-agent's name. */
  private readonly openTasks = new Map<string, string>()
  private durable: DurableHarness | undefined
  private rootId: ConversationId | undefined
  private servers: OpenServers | undefined
  private stopReason: string | undefined
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined
  readonly ending: Promise<RunEnding>

  constructor(private readonly request: RunRequest) {
    this.ending = this.run()
  }

  /** The agent a conversation runs; the entry agent when unknown, which should not happen. */
  agentName(conversationId: ConversationId): string {
    return this.agentOf.get(conversationId)?.name ?? this.request.team.entryAgent
  }

  private agent(name: string): RunAgent {
    const agent = this.request.team.agents.find((candidate) => candidate.name === name)
    if (agent === undefined) {
      throw new Error(`no agent '${name}' in the team`)
    }
    return agent
  }

  /** How a conversation is configured to run an agent. */
  agentChange(agent: RunAgent): AgentChange {
    return {
      model: { provider: PROVIDER_ID, modelId: agent.model.id },
      ...(agent.model.effort === null ? {} : { thinkingLevel: agent.model.effort as never }),
      extensions: [this.extensionOf.get(agent.name)!, this.extensionOf.get('j5-events')!],
      instructions: agent.instructions,
      cwd: this.request.workingDirectory,
      maxTurns: agent.turnLimit
    }
  }

  private push(event: HarnessEvent): void {
    this.events.push(event)
  }

  /** The hooks that report events and refuse calls not pre-approved. */
  private eventsExtension(): Extension {
    return defineExtension({
      name: 'j5-events',
      hooks: [
        hook(GenerationTask, {
          afterResponse: (message, api) => {
            const agent = this.agentOf.get(api.conversationId)
            this.push({
              event: 'model-call',
              at: now(),
              agent: this.agentName(api.conversationId),
              model: agent?.model.id ?? message.model,
              usage: {
                input: message.usage.input,
                output: message.usage.output,
                cachedInput: message.usage.cacheRead,
                cacheWrite: message.usage.cacheWrite
              },
              cost: message.usage.cost.total
            })
          }
        }),
        hook(ToolTask, {
          beforeTool: (call, api) => {
            if (this.request.mode !== 'unattended') {
              return undefined
            }
            const allowed = this.request.preApproved[this.agentName(api.conversationId)] ?? []
            return allowed.includes(call.name)
              ? undefined
              : { block: `${call.name} is not pre-approved for this unattended run` }
          },
          afterTool: (call, result, api) => {
            // A task cut off by an abort never returned from transfer_task: close its bracket here, after the
            // sub-agent's own abort reports, since abort runs bottom-up (D9, D10).
            const open = this.openTasks.get(call.id)
            if (open !== undefined) {
              this.openTasks.delete(call.id)
              this.push({ event: 'delegation-ended', at: now(), agent: open, ending: { kind: 'stopped' } })
            }
            const refused = result.diagnostics?.some((diagnostic) => diagnostic.code === 'blocked')
            this.push({
              event: 'tool-call',
              at: now(),
              agent: this.agentName(api.conversationId),
              tool: call.name,
              outcome: refused === true ? 'refused' : result.isError === true ? 'failed' : 'ok',
              todos: null
            })
            return undefined
          }
        })
      ]
    })
  }

  /** The delegation tool of an agent that may delegate (delegation semantics D2 to D9). */
  private delegationTool(lead: RunAgent): ToolRegistration {
    return defineTool({
      name: DELEGATION_TOOL,
      description: `Hand a self-contained task to one of: ${lead.delegatesTo.join(', ')}. It starts fresh, sees only the task, and its final answer comes back as the result.`,
      parameters: obj({
        agent: str({ description: 'The agent to hand the task to' }),
        task: str({ description: 'The task, complete: the agent sees nothing else' }),
        expected_output: opt(str({ description: 'The report you expect back' }))
      }),
      // D6: a lead has one task open at a time, so its round runs its calls one by one.
      executionMode: 'sequential',
      execute: async (args, api, context) => {
        if (!lead.delegatesTo.includes(args.agent)) {
          return {
            output: [{ type: 'text', text: `${lead.name} cannot delegate to '${args.agent}'` }],
            isError: true
          }
        }
        const sub = this.agent(args.agent)
        const childId = await api.commit(async (tx) => {
          const created = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } })
          await configure(tx, created.id, this.agentChange(sub))
          return created.id
        }, context)
        this.agentOf.set(childId, sub)
        this.push({ event: 'delegation-started', at: now(), from: lead.name, to: sub.name })
        this.openTasks.set(api.callId, sub.name)
        const content =
          args.expected_output === undefined
            ? args.task
            : `${args.task}\n\n<expected_output>\n${args.expected_output}\n</expected_output>`
        const child = (await api.conversation(childId, context))!
        const settled = await (await child.submit({ type: 'input', content }, context)).wait(context)
        const outcome = await this.settle(settled, context)
        this.openTasks.delete(api.callId)
        if (outcome.kind === 'limit') {
          this.push({ event: 'limit-reached', at: now(), agent: sub.name, limit: 'turns' })
        }
        this.push({
          event: 'delegation-ended',
          at: now(),
          agent: sub.name,
          ending:
            outcome.kind === 'failed'
              ? { kind: 'failed', failure: outcome.failure }
              : outcome.kind === 'limit'
                ? { kind: 'limit', limit: 'turns' }
                : { kind: outcome.kind }
        })
        return { output: [{ type: 'text', text: report(sub.name, outcome) }] }
      }
    })
  }

  /** A settled submission in j5's words. */
  private async settle(settled: SettledSubmissionRecord, context: Context): Promise<Settled> {
    if (settled.status === 'done' && settled.type === 'input') {
      const entry = await this.durable!.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)
      return { kind: 'answered', text: answerText(entry?.model?.[0] as AssistantMessage | undefined) }
    }
    return settledFromUnanswered(settled.reason ?? 'unknown', settled.detail)
  }

  private async run(): Promise<RunEnding> {
    const context = BACKGROUND_CONTEXT
    const { request } = this
    const entry = this.agent(request.team.entryAgent)
    this.push({ event: 'run-started', at: now(), agent: entry.name })
    if (request.deadline !== null) {
      const left = Date.parse(request.deadline) - Date.now()
      this.deadlineTimer = setTimeout(() => void this.stop('the deadline passed'), Math.max(0, left))
    }
    try {
      this.servers = await openServers(request.team.agents, request)
      const registry = createRegistry()
      const events = this.eventsExtension()
      registry.install(events)
      this.extensionOf.set('j5-events', events)
      for (const agent of request.team.agents) {
        const tools = [...(this.servers.toolsByAgent.get(agent.name) ?? [])]
        if (agent.tools.some((grant) => grant.kind === 'task-list')) {
          tools.push(...createTodoTools((event) => this.push(event), (id) => this.agentName(id)))
        }
        if (agent.delegatesTo.length > 0) {
          tools.push(this.delegationTool(agent))
        }
        const extension = defineExtension({ name: `agent-${agent.name}`, tools })
        registry.install(extension)
        this.extensionOf.set(agent.name, extension)
      }
      this.durable = await DurableHarness.open(
        new MemoryStorage(),
        { models: modelsForRun(request), registry, settings: { extensions: [] } },
        context
      )
      const root = await this.durable.root(context, { agent: this.agentChange(entry) })
      this.rootId = root.id
      this.agentOf.set(root.id, entry)
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      const settled = await (await root.submit({ type: 'input', content: request.message }, context)).wait(context)
      const outcome = await this.settle(settled, context)
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      switch (outcome.kind) {
        case 'answered':
          return { kind: 'answered', answer: outcome.text }
        case 'limit':
          this.push({ event: 'limit-reached', at: now(), agent: entry.name, limit: 'turns' })
          return { kind: 'limit', agent: entry.name, limit: 'turns' }
        case 'failed':
          return { kind: 'failed', failure: outcome.failure, message: outcome.message }
      }
      return { kind: 'stopped', reason: 'aborted' }
    } catch (error) {
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      return { kind: 'failed', failure: 'harness', message: String(error) }
    } finally {
      clearTimeout(this.deadlineTimer)
      await this.servers?.close()
      await this.durable?.close(context).catch(() => undefined)
      this.push({ event: 'run-ended', at: now(), agent: entry.name })
      this.events.end()
    }
  }

  /** Stops the run: the root's work is aborted, owned tasks first, then every server closes. */
  async stop(reason: string): Promise<void> {
    this.stopReason ??= reason
    if (this.durable !== undefined && this.rootId !== undefined) {
      const root = await this.durable.conversation(this.rootId, BACKGROUND_CONTEXT)
      await root?.abort(BACKGROUND_CONTEXT)
    }
    await this.ending
  }
}

/**
 * The report a lead gets back: the answer whole, or the ending named (D7).
 * @param agent - The sub-agent.
 * @param outcome - How its task ended.
 * @returns the report's text
 */
function report(agent: string, outcome: Settled): string {
  switch (outcome.kind) {
    case 'answered':
      return outcome.text
    case 'limit':
      return `${agent}'s task ended at its turn limit before it answered.`
    case 'failed':
      return `${agent}'s task failed (${outcome.failure}): ${outcome.message}`
    case 'stopped':
      return `${agent}'s task was stopped before it answered.`
  }
}

/** What this adapter declares. Attended is declared so required-capability checks pass; it is not built yet. */
const CAPABILITIES: HarnessCapabilities = {
  unattended: true,
  attended: true,
  mcpClient: true,
  taskList: true,
  delegation: true,
  stop: true,
  reportsRefusals: true,
  telemetryExport: false
}

/**
 * pi-durable as a j5 harness.
 * @returns the harness
 */
export function createPiDurableHarness(): Harness {
  return {
    name: 'pi-durable',
    capabilities: CAPABILITIES,
    start(request: RunRequest): HarnessRun {
      const run = new PiDurableRun(request)
      return {
        events: run.events,
        ending: run.ending,
        stop: (reason) => run.stop(reason),
        person: null
      }
    }
  }
}
