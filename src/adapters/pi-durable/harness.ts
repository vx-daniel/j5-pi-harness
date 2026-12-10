/**
 * pi-durable behind j5's harness interface. One run is one pi-durable Harness over its own
 * storage: the entry agent is the root conversation, and each delegated task is a fresh child
 * conversation owned by the `transfer_task` call (delegation semantics D3), so aborting the call
 * aborts the task. Events come from the generation and tool hooks, attributed to an agent by the
 * conversation they ran in.
 *
 * Attended runs (A1 to A5) go through the person channel (`person.ts`). Spike scope: memory
 * storage, todo state and turn questions in memory. See NOTES.md for what is measured.
 */

import { BACKGROUND_CONTEXT, type Context, withTelemetry } from '@earendil-works/chord/context'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import {
  AssistantEntry,
  type AgentChange,
  type Conversation,
  type ConversationId,
  configure,
  defineExtension,
  defineTool,
  type Extension,
  type CompactionSettings,
  CompactionTask,
  GenerationTask,
  Harness as DurableHarness,
  hook,
  type DocumentReader,
  type SettledSubmissionRecord,
  ToolTask,
  type ToolRegistration,
  createRegistry,
  UsageDoc,
  type UsageState
} from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'

import type { HarnessCapabilities } from '@viaanix/number-5/packages/harness/src/capabilities.ts'
import type { RunEnding } from '@viaanix/number-5/packages/harness/src/ending.ts'
import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'
import type { Harness, HarnessRun, PersonAnswer, PersonChannel } from '@viaanix/number-5/packages/harness/src/harness.ts'
import type { RunAgent, RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { redactCredentialShapes, redactSecretValues } from '@viaanix/number-5/packages/core/src/credential-shapes.ts'
import { EVENT_MESSAGE_CHARACTERS, keepText, TODO_TOOL_NAMES } from '@viaanix/number-5/packages/core/src/job-events.ts'

import { EventQueue, now } from './event-queue.ts'
import { openServers, type OpenServers } from './mcp.ts'
import { DEFAULT_CONTEXT_WINDOW_TOKENS, modelsForRun, PROVIDER_ID } from './models.ts'
import { Approval, PersonDesk } from './person.ts'
import { sweepTagged } from './process-tag.ts'
import { openRecord, type RunRecord } from './record.ts'
import { contentCaptureRequested, GENAI, OPERATION } from './genai.ts'
import {
  AGENT_ATTRIBUTE,
  recordChatInput,
  recordChatOutput,
  recordToolContent,
  type RunTelemetry,
  telemetryForRequest
} from './telemetry.ts'
import { createTaskList } from './todos.ts'

/** The most todo items, and title characters, an event keeps: `job-events.ts`'s own limits. */
const MAXIMUM_EVENT_TODOS = 50
const TODO_TITLE_CHARACTERS = 100

/** The delegation tool's name, fixed by the interface (`tool-names.ts`). */
const DELEGATION_TOOL = 'transfer_task'

/**
 * How many identical tool calls in a row end an agent whose request names no `loopLimit`:
 * docker-agent's default, so both harnesses stop a loop at the same call (#719).
 */
const DEFAULT_LOOP_LIMIT = 5

/**
 * pi-durable's diagnostic codes for a call an abort cut off while it ran, or a restart abandoned:
 * the interface's `stopped`, never `failed` (#719).
 */
const CUT_OFF_CODES = new Set(['aborted', 'interrupted', 'abandoned'])

/** A model spend in the counters a `model-call` event reports. */
interface Spend {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

/**
 * A conversation's model spend as pi-durable's ledger (`pi.usage`) holds it: every assistant
 * response and every compaction summarization attempt, summed over models.
 * @param ledger - The conversation's `pi.usage`, if it has one.
 * @returns the sum
 */
function ledgerSpend(ledger: Readonly<UsageState> | undefined): Spend {
  const spend: Spend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
  for (const usage of Object.values(ledger?.models ?? {})) {
    spend.input += usage.input
    spend.output += usage.output
    spend.cacheRead += usage.cacheRead
    spend.cacheWrite += usage.cacheWrite
    spend.cost += usage.cost.total
  }
  return spend
}

/** How a delegated task or the run ended, before it becomes an ending or a report. */
type Settled =
  | { kind: 'answered'; text: string }
  | { kind: 'limit'; limit: 'turns' | 'loop' }
  | { kind: 'failed'; failure: 'model' | 'harness'; message: string }
  | { kind: 'stopped' }

/** What pi-durable's `unanswered` reasons mean in j5's words. */
function settledFromUnanswered(reason: string, detail: unknown): Settled {
  if (reason === 'turn_limit') {
    return { kind: 'limit', limit: 'turns' }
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
  /** The person's side of an attended run. */
  private readonly person = new PersonDesk()
  /** Tool calls the person was asked about, so a gate's rerun after its wake asks no second time. */
  private readonly askedCalls = new Set<string>()
  private questionCount = 0
  /** Set once the run has its ending and closes its storage. */
  private closing = false
  /** Whether the entry agent's turn is running, and whether the person interrupted it. */
  private busy = false
  private interrupting = false
  private durable: DurableHarness | undefined
  private rootId: ConversationId | undefined
  private servers: OpenServers | undefined
  private record: RunRecord | undefined
  private telemetry: RunTelemetry | undefined
  private stopReason: string | undefined
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined
  readonly ending: Promise<RunEnding>

  /** Each conversation's last model call: what its context held, for `compacted`. */
  private readonly lastUsage = new Map<ConversationId, { input: number; output: number }>()
  /**
   * Each conversation's model spend this process has reported, to find in the ledger what no
   * response hook saw: a compaction's summary call (#10). Unset until the conversation is first
   * seen here; the ledger at that point is the baseline.
   */
  private readonly reported = new Map<ConversationId, Spend>()
  /** The run's one task list, each conversation's own. */
  private readonly taskList = createTaskList()
  /** Each conversation's latest tool call and how many times in a row it was made (D7, `loopLimit`). */
  private readonly repeats = new Map<ConversationId, { call: string; count: number }>()
  /** Conversations ended by their loop limit: their abort is a `loop` limit, not a stop. */
  private readonly looped = new Set<ConversationId>()
  /**
   * Calls past a conversation's loop limit, held in `beforeTool` until its abort ends them: they
   * never run, so they are not reported.
   */
  private readonly heldPastLoop = new Set<string>()
  /** Calls already counted against their loop limit. */
  private readonly countedCalls = new Set<string>()
  /** Redacts credential shapes and the run's secret values from every text an event or ending keeps. */
  private readonly redact: (text: string) => string

  constructor(
    private readonly request: RunRequest,
    private readonly options: PiDurableHarnessOptions
  ) {
    const values = Object.fromEntries(
      [...request.secrets, request.modelEndpoint.tokenVariable].flatMap((name) => {
        const value = process.env[name]
        return value === undefined ? [] : [[name, value]]
      })
    )
    this.redact = (text) => redactSecretValues(redactCredentialShapes(text), values)
    this.ending = this.run()
  }

  /**
   * The agent a conversation runs: set when the conversation is made, before any of its work, since
   * a run is never resumed (#719); the entry agent for one not made here.
   * @param conversationId - The conversation.
   * @returns the agent
   */
  private agentFor(conversationId: ConversationId): RunAgent {
    return this.agentOf.get(conversationId) ?? this.agent(this.request.team.entryAgent)
  }

  /**
   * The context window an agent compacts against: the request's, else the adapter's default.
   * @param agent - The agent.
   * @returns the window in tokens
   */
  private contextWindowOf(agent: RunAgent): number {
    return agent.model.contextWindow ?? this.options.contextWindowTokens
  }

  /**
   * Counts a call about to run against its agent's loop limit (D7). The call past the limit, the
   * limit-th identical one in a row having run, ends the agent instead: its conversation is aborted,
   * which `settleOf` then reads as the `loop` limit. Counted when a call starts, not when it ends:
   * pi-durable may ask the model for the next call before the last one's `afterTool`. A call is
   * counted once, though a gate's wake runs `beforeTool` again.
   * @param conversationId - The conversation the call runs in.
   * @param call - The call's id, name and arguments.
   * @returns whether the call is past the limit, and so is not run
   */
  private pastLoopLimit(conversationId: ConversationId, call: { id: string; name: string; arguments: unknown }): boolean {
    if (this.looped.has(conversationId)) {
      return true
    }
    if (this.countedCalls.has(call.id)) {
      return false
    }
    const key = `${call.name}\u0000${JSON.stringify(call.arguments)}`
    const last = this.repeats.get(conversationId)
    const count = last?.call === key ? last.count + 1 : 1
    if (count <= (this.agentFor(conversationId).loopLimit ?? DEFAULT_LOOP_LIMIT)) {
      this.countedCalls.add(call.id)
      this.repeats.set(conversationId, { call: key, count })
      return false
    }
    this.looped.add(conversationId)
    // Not awaited: the abort waits for this call's own task, which is still in its gate.
    void this.durable
      ?.conversation(conversationId, BACKGROUND_CONTEXT)
      .then((conversation) => conversation?.abort(BACKGROUND_CONTEXT))
    return true
  }

  /**
   * A settled submission of a conversation in j5's words, its loop limit included.
   * @param conversationId - The conversation.
   * @param settled - Its settled submission.
   * @param context - The context.
   * @returns how it ended
   */
  private async settleOf(conversationId: ConversationId, settled: SettledSubmissionRecord, context: Context): Promise<Settled> {
    return this.looped.has(conversationId) ? { kind: 'limit', limit: 'loop' } : await this.settle(settled, context)
  }

  /**
   * Sets how many more turns a conversation takes before it asks again (A4): a `continue` starts
   * pi-durable's count over, so `maxTurns` is the grant.
   * @param conversationId - The conversation.
   * @param turns - The turns granted.
   * @param context - The context.
   */
  private async grantTurns(conversationId: ConversationId, turns: number, context: Context): Promise<void> {
    await this.durable!.commit((tx) => configure(tx, conversationId, { maxTurns: turns }), context)
  }

  /**
   * Reports as one `model-call` of the conversation's agent whatever its ledger holds beyond what
   * this process reported: the compaction summary calls since the last check, which reach no
   * response hook. The first check of a conversation only sets the baseline.
   */
  private async reportUnseenSpend(reader: DocumentReader, conversationId: ConversationId, context: Context): Promise<void> {
    const ledger = ledgerSpend(await reader.snapshot(UsageDoc, conversationId, context))
    const reported = this.reported.get(conversationId)
    this.reported.set(conversationId, ledger)
    if (reported === undefined) {
      return
    }
    const unseen = {
      input: ledger.input - reported.input,
      output: ledger.output - reported.output,
      cachedInput: ledger.cacheRead - reported.cacheRead,
      cacheWrite: ledger.cacheWrite - reported.cacheWrite
    }
    if (unseen.input + unseen.output + unseen.cachedInput + unseen.cacheWrite <= 0) {
      return
    }
    const agent = this.agentFor(conversationId)
    this.push({ event: 'model-call', at: now(), agent: agent.name, model: agent.model.id, usage: unseen, cost: ledger.cost - reported.cost })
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
      // No effort: pi-durable's own level, `off`, which sends none even on a model another agent reasons with.
      ...(agent.model.effort === null ? {} : { thinkingLevel: agent.model.effort }),
      extensions: [this.extensionOf.get(agent.name)!, this.extensionOf.get('j5-events')!],
      instructions: agent.instructions,
      cwd: this.request.workingDirectory,
      maxTurns: agent.turnLimit
    }
  }

  /**
   * A text as an event or an ending keeps it: redacted, then cut, as docker-agent's adapter does.
   * @param text - The text.
   * @returns what is kept
   */
  private keep(text: string): string {
    return keepText(text, EVENT_MESSAGE_CHARACTERS, this.redact)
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
          // Each model request's phase span names its agent; pi-ai's request span is its child.
          beforeRequest: async (request, api, context) => {
            const agent = this.agentFor(api.conversationId)
            // A compaction since the last request (a threshold one runs just before this) spent a call.
            await this.reportUnseenSpend(api, api.conversationId, context)
            context.telemetry.setAttributes({ [AGENT_ATTRIBUTE]: agent.name })
            recordChatInput(context.telemetry, request.messages)
            return undefined
          },
          // The cap is the agent's, not the model entry's: agents on one model id may have
          // different caps (#11). An agent with none sends none, so the model's own applies, as
          // docker-agent's adapter leaves out `max_tokens`.
          beforeProviderRequest: async (request, api, context) => {
            if (request.model.api !== 'openai-completions') {
              return undefined
            }
            // pi-ai's openai-completions API builds the body as a chat-completions parameter object.
            const payload = request.payload as Record<string, unknown>
            const agent = this.agentFor(api.conversationId)
            const { max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, ...rest } = payload
            const field = 'max_tokens' in payload ? 'max_tokens' : 'max_completion_tokens'
            const cap = agent.model.outputTokens
            return { payload: cap === null ? rest : { ...rest, [field]: cap } }
          },
          afterResponse: async (message, api, context) => {
            const agent = this.agentFor(api.conversationId)
            recordChatOutput(context.telemetry, message)
            const reported = this.reported.get(api.conversationId)
            if (reported !== undefined) {
              reported.input += message.usage.input
              reported.output += message.usage.output
              reported.cacheRead += message.usage.cacheRead
              reported.cacheWrite += message.usage.cacheWrite
              reported.cost += message.usage.cost.total
            }
            this.lastUsage.set(api.conversationId, {
              input: message.usage.input + message.usage.cacheRead + message.usage.cacheWrite,
              output: message.usage.output
            })
            this.push({
              event: 'model-call',
              at: now(),
              agent: agent.name,
              model: agent.model.id,
              usage: {
                input: message.usage.input,
                output: message.usage.output,
                cachedInput: message.usage.cacheRead,
                cacheWrite: message.usage.cacheWrite
              },
              cost: message.usage.cost.total
            })
            // A failed call is a model call too; its error is also reported, as docker-agent's are.
            if (message.stopReason === 'error') {
              this.push({
                event: 'notice',
                at: now(),
                agent: agent.name,
                level: 'error',
                message: this.keep(message.errorMessage ?? 'the model call failed')
              })
            }
          }
        }),
        // `compacted` as docker-agent's hooks report `before_compaction`: when a compaction begins,
        // with what the agent's context held at its last model call.
        hook(CompactionTask, {
          beforeCompact: async (compaction, api, context) => {
            const agent = this.agentFor(api.conversationId)
            const usage = this.lastUsage.get(api.conversationId) ?? { input: 0, output: 0 }
            this.push({
              event: 'compacted',
              at: now(),
              agent: agent.name,
              inputTokens: usage.input,
              outputTokens: usage.output,
              contextLimit: this.contextWindowOf(agent),
              reason: compaction.reason
            })
            return undefined
          }
        }),
        hook(ToolTask, {
          beforeTool: async (call, api, context) => {
            if (this.pastLoopLimit(api.conversationId, call)) {
              this.heldPastLoop.add(call.id)
              return { sleep: { signals: [Approval.key(call.id)] } }
            }
            const agent = this.agentFor(api.conversationId).name
            context.telemetry.setAttributes({ [AGENT_ATTRIBUTE]: agent })
            if ((this.request.preApproved[agent] ?? []).includes(call.name)) {
              return undefined
            }
            if (this.request.mode === 'unattended') {
              return { block: `${call.name} is not pre-approved for this unattended run` }
            }
            // A2: the call parks until the person answers; every wake runs this gate again from the top.
            const state = await api.readSignal(Approval, call.id, context)
            if (state === undefined) {
              if (!this.askedCalls.has(call.id)) {
                this.askedCalls.add(call.id)
                this.person.questions.set(call.id, { about: 'tool', agent, taskId: api.taskId })
                this.push({
                  event: 'approval-asked',
                  at: now(),
                  agent,
                  call: call.id,
                  question: { about: 'tool', tool: call.name }
                })
              }
              return { sleep: { signals: [Approval.key(call.id)] } }
            }
            if (state.kind === 'value' && state.value.allow) {
              return undefined
            }
            return {
              block:
                state.kind === 'value'
                  ? (state.value.reason ?? `the person refused ${call.name}`)
                  : `the person did not answer about ${call.name}`
            }
          },
          afterTool: async (call, result, api, context) => {
            if (this.heldPastLoop.has(call.id)) {
              return undefined
            }
            // A task cut off by an abort never returned from transfer_task: close its bracket here, after the
            // sub-agent's own abort reports, since abort runs bottom-up (D9, D10).
            const open = this.openTasks.get(call.id)
            if (open !== undefined) {
              this.openTasks.delete(call.id)
              this.push({ event: 'delegation-ended', at: now(), agent: open, ending: { kind: 'stopped' } })
            }
            recordToolContent(
              context.telemetry,
              call.arguments,
              (result.output ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
            )
            const codes = new Set((result.diagnostics ?? []).flatMap((diagnostic) => (diagnostic.code === undefined ? [] : [diagnostic.code])))
            const cutOff = [...codes].some((code) => CUT_OFF_CODES.has(code))
            this.push({
              event: 'tool-call',
              at: now(),
              agent: this.agentFor(api.conversationId).name,
              tool: call.name,
              outcome: codes.has('blocked') ? 'refused' : cutOff ? 'stopped' : result.isError === true ? 'failed' : 'ok',
              todos:
                TODO_TOOL_NAMES.includes(call.name) && result.isError !== true
                  ? this.taskList.listOf(api.conversationId).slice(0, MAXIMUM_EVENT_TODOS).map((todo) => ({
                      title: keepText(todo.description, TODO_TITLE_CHARACTERS, this.redact),
                      status: todo.status
                    }))
                  : null
            })
            return undefined
          }
        })
      ]
    })
  }

  /**
   * The delegation tool of an agent that may delegate (delegation semantics D2 to D9). It names
   * each sub-agent with its description (D1) and says what the tool does; how to delegate is the
   * team's to say, in its instructions (#711, #719).
   */
  private delegationTool(lead: RunAgent): ToolRegistration {
    const subAgents = lead.delegatesTo.map((name) => `- ${name}: ${this.agent(name).description}`).join('\n')
    return defineTool({
      name: DELEGATION_TOOL,
      description: `Hand a task to one of these agents. It starts fresh and sees only the task; its final answer comes back as the result.\n${subAgents}`,
      parameters: obj({
        agent: str({ description: 'The agent to hand the task to' }),
        task: str({ description: 'The task' }),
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
        const requestId = `transfer:${api.taskId}`
        // The task's work is its own trace in pi-durable, linked to this span: the delegation as GenAI names it.
        const invokeAgent = { [GENAI.operation]: OPERATION.invokeAgent, [GENAI.agent]: sub.name }
        const outcome = await context.telemetry.startSpan(
          { name: `${OPERATION.invokeAgent} ${sub.name}`, attributes: invokeAgent },
          async (span) => {
            const within = withTelemetry(span, context)
            let settled = await (await child.submit({ type: 'input', content, requestId }, within)).wait(within)
            let ended = await this.settleOf(childId, settled, within)
            // A4: attended, a sub-agent at its turn limit asks the person; more turns continue the same task.
            while (ended.kind === 'limit' && ended.limit === 'turns') {
              const granted = await this.askTurns(sub.name)
              if (granted === null) {
                break
              }
              await this.grantTurns(childId, granted, within)
              settled = await (await child.submit({ type: 'continue' }, within)).wait(within)
              ended = await this.settleOf(childId, settled, within)
            }
            return ended
          }
        )
        this.openTasks.delete(api.callId)
        await this.reportUnseenSpend(this.durable!, childId, context)
        if (outcome.kind === 'limit') {
          this.push({ event: 'limit-reached', at: now(), agent: sub.name, limit: outcome.limit })
        }
        this.push({
          event: 'delegation-ended',
          at: now(),
          agent: sub.name,
          ending:
            outcome.kind === 'failed'
              ? { kind: 'failed', failure: outcome.failure }
              : outcome.kind === 'limit'
                ? { kind: 'limit', limit: outcome.limit }
                : { kind: outcome.kind }
        })
        return { output: [{ type: 'text', text: report(sub.name, outcome) }] }
      }
    })
  }

  /** A settled submission in j5's words. */
  private async settle(settled: SettledSubmissionRecord, context: Context): Promise<Settled> {
    if (settled.status === 'done' && settled.type !== 'write' && settled.answer !== undefined) {
      const entry = await this.durable!.commit((tx) => tx.entry(AssistantEntry, settled.answer), context)
      return { kind: 'answered', text: answerText(entry?.model?.[0] as AssistantMessage | undefined) }
    }
    return settledFromUnanswered(settled.reason ?? 'unknown', settled.detail)
  }

  private async run(): Promise<RunEnding> {
    const context = BACKGROUND_CONTEXT
    const { request } = this
    const entry = this.agent(request.team.entryAgent)
    // `run-started` waits for the entry agent's first turn: a run that cannot start reports only its end.
    if (request.deadline !== null) {
      const left = Date.parse(request.deadline) - Date.now()
      this.deadlineTimer = setTimeout(() => void this.stop('the run reached its deadline'), Math.max(0, left))
    }
    try {
      this.record = await openRecord(request.runId, request.recordDirectory)
      this.telemetry = request.telemetry === null ? undefined : telemetryForRequest(request.telemetry, request.runId, this.options.captureContent)
      this.servers = await openServers(request.team.agents, request)
      const registry = createRegistry()
      const events = this.eventsExtension()
      registry.install(events)
      this.extensionOf.set('j5-events', events)
      for (const agent of request.team.agents) {
        const tools = [...(this.servers.toolsByAgent.get(agent.name) ?? [])]
        if (agent.tools.some((grant) => grant.kind === 'task-list')) {
          tools.push(...this.taskList.tools)
        }
        if (agent.delegatesTo.length > 0) {
          tools.push(this.delegationTool(agent))
        }
        const extension = defineExtension({ name: `agent-${agent.name}`, tools })
        registry.install(extension)
        this.extensionOf.set(agent.name, extension)
      }
      this.durable = await DurableHarness.open(
        this.record.storage,
        {
          models: modelsForRun(request, this.options.contextWindowTokens),
          registry,
          ...(this.telemetry === undefined ? {} : { telemetry: this.telemetry.context }),
          settings: { extensions: [], ...(this.options.compaction === undefined ? {} : { compaction: this.options.compaction }) },
          // A report is pi-durable's word that code of the run failed in a way it recovered from.
          onReport: (report) => {
            this.push({
              event: 'notice',
              at: now(),
              agent: entry.name,
              level: 'warning',
              message: this.keep(`${report.kind}: ${String(report.error)}`)
            })
          }
        },
        context
      )
      const root = await this.durable.root(context, { agent: this.agentChange(entry) })
      this.rootId = root.id
      this.agentOf.set(root.id, entry)
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      this.push({ event: 'run-started', at: now(), agent: entry.name })
      return await this.turns(root, entry, context)
    } catch (error) {
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      return { kind: 'failed', failure: 'harness', message: this.keep(String(error)) }
    } finally {
      this.closing = true
      clearTimeout(this.deadlineTimer)
      await this.servers?.close()
      await this.durable?.close(context).catch(() => undefined)
      // Everything recorded is exported before the ending, within a bound (docker-agent's `--otel` loses its last batch).
      await this.telemetry?.shutdown()
      this.record?.release()
      // Whatever the run's processes started and left behind: the servers' children, their children.
      sweepTagged(request.runId)
      this.push({ event: 'run-ended', at: now(), agent: entry.name })
      this.events.end()
    }
  }

  /**
   * The entry agent's turns. Unattended, the first ending is the run's. Attended (A1, A3, A4), an
   * answer or an interrupt ends a turn and the person's next action decides: a message starts the
   * next turn, `end` ends the run.
   */
  private async turns(root: Conversation, entry: RunAgent, context: Context): Promise<RunEnding> {
    const attended = this.request.mode === 'attended'
    let turn = 1
    let draft: { type: 'input'; content: string; requestId: string } | { type: 'continue' } = {
      type: 'input',
      content: this.request.message,
      requestId: `turn:${turn}`
    }
    for (;;) {
      this.busy = true
      const settled = await (await root.submit(draft, context)).wait(context)
      this.busy = false
      if (this.stopReason !== undefined) {
        return { kind: 'stopped', reason: this.stopReason }
      }
      const interrupted = this.interrupting
      this.interrupting = false
      const outcome: Settled = interrupted ? { kind: 'stopped' } : await this.settleOf(root.id, settled, context)
      await this.reportUnseenSpend(this.durable!, root.id, context)
      if (outcome.kind === 'limit') {
        const granted = outcome.limit === 'turns' ? await this.askTurns(entry.name) : null
        if (granted !== null) {
          await this.grantTurns(root.id, granted, context)
          draft = { type: 'continue' }
          continue
        }
        this.push({ event: 'limit-reached', at: now(), agent: entry.name, limit: outcome.limit })
        return { kind: 'limit', agent: entry.name, limit: outcome.limit }
      }
      if (outcome.kind === 'failed') {
        return { kind: 'failed', failure: outcome.failure, message: this.keep(outcome.message) }
      }
      if (outcome.kind === 'stopped' && !interrupted) {
        return { kind: 'stopped', reason: 'aborted' }
      }
      if (interrupted) {
        this.push({ event: 'interrupted', at: now(), agent: entry.name })
      }
      this.push({ event: 'turn-ended', at: now(), agent: entry.name, reason: interrupted ? 'interrupted' : 'answered' })
      const answer = outcome.kind === 'answered' ? outcome.text : undefined
      if (!attended) {
        return { kind: 'answered', answer: this.redact(answer ?? '') }
      }
      const action = await this.person.next()
      if (action.kind === 'say') {
        turn += 1
        draft = { type: 'input', content: action.text, requestId: `turn:${turn}` }
        continue
      }
      if (action.kind === 'stop' || answer === undefined) {
        return { kind: 'stopped', reason: this.stopReason ?? 'the person ended the run after an interrupted turn' }
      }
      return { kind: 'answered', answer: this.redact(answer) }
    }
  }

  /**
   * A4: asks the person for more turns for an agent at its turn limit. Unattended, or once stopping,
   * the answer is no at once.
   * @param agent - The agent at its limit.
   * @returns the turns the person granted, or null for none
   */
  private askTurns(agent: string): Promise<number | null> {
    if (this.request.mode !== 'attended' || this.stopReason !== undefined) {
      return Promise.resolve(null)
    }
    this.questionCount += 1
    const call = `turns-${this.questionCount}`
    const { promise, resolve } = Promise.withResolvers<number | null>()
    this.person.questions.set(call, { about: 'turns', agent, answer: resolve })
    this.push({ event: 'approval-asked', at: now(), agent, call, question: { about: 'turns' } })
    return promise
  }

  /** The person channel of an attended run. */
  personChannel(): PersonChannel {
    return {
      say: async (text) => {
        this.person.enqueue({ kind: 'say', text })
      },
      approve: async (call: string, answer: PersonAnswer) => {
        const question = this.person.questions.get(call)
        if (question === undefined) {
          return
        }
        this.person.questions.delete(call)
        // More turns: exactly what the person asked for, at least one, since pi-durable counts any.
        const granted = question.about === 'turns' && answer.approved ? Math.max(1, answer.turns ?? 1) : null
        this.push({ event: 'approval-answered', at: now(), agent: question.agent, call, approved: answer.approved, turns: granted })
        if (question.about === 'turns') {
          question.answer(granted)
          return
        }
        const { approved, reason } = answer
        const value = reason === undefined ? { allow: approved } : { allow: approved, reason }
        await this.durable?.signal(question.taskId, Approval, call, value, BACKGROUND_CONTEXT)
      },
      interrupt: async () => {
        if (!this.busy || this.durable === undefined || this.rootId === undefined) {
          return
        }
        this.interrupting = true
        const root = await this.durable.conversation(this.rootId, BACKGROUND_CONTEXT)
        await root?.abort(BACKGROUND_CONTEXT)
      },
      end: async () => {
        this.person.enqueue({ kind: 'end' })
      }
    }
  }

  /**
   * Stops the run: a running turn's work is aborted, owned tasks first, then every server closes.
   * Waiting on the person, no turn runs: the queued `stop` ends the turn loop.
   */
  async stop(reason: string): Promise<void> {
    this.stopReason ??= reason
    this.person.refuseAll()
    this.person.enqueue({ kind: 'stop' })
    if (this.busy && this.durable !== undefined && this.rootId !== undefined) {
      try {
        const root = await this.durable.conversation(this.rootId, BACKGROUND_CONTEXT)
        await root?.abort(BACKGROUND_CONTEXT)
      } catch (error) {
        // The turn ended and the run closed its storage meanwhile: nothing is left to abort.
        if (!this.closing) {
          throw error
        }
      }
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
      return outcome.limit === 'turns'
        ? `${agent}'s task ended at its turn limit before it answered.`
        : `${agent}'s task ended at its loop limit: the same tool call repeated too many times in a row, before it answered.`
    case 'failed':
      return `${agent}'s task failed (${outcome.failure}): ${outcome.message}`
    case 'stopped':
      return `${agent}'s task was stopped before it answered.`
  }
}

/** What this adapter declares. */
const CAPABILITIES: HarnessCapabilities = {
  unattended: true,
  attended: true,
  mcpClient: true,
  taskList: true,
  delegation: true,
  stop: true,
  reportsRefusals: true,
  telemetryExport: true
}

/** How the adapter is set up, beyond the request. */
export interface PiDurableHarnessOptions {
  /**
   * The context window of a model whose agents' request names none (`model.contextWindow`), from
   * which pi-durable decides when to compact.
   */
  contextWindowTokens: number
  /** pi-durable's compaction settings; its defaults when absent. */
  compaction?: CompactionSettings
  /**
   * Whether telemetry carries message content (prompts, answers, tool arguments and results), as
   * docker-agent's does when `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` is set; by
   * default, that variable in this process's environment.
   */
  captureContent: boolean
}

/**
 * pi-durable as a j5 harness.
 * @param options - The adapter's setup; defaults for a real run.
 * @returns the harness
 */
export function createPiDurableHarness(options: Partial<PiDurableHarnessOptions> = {}): Harness {
  const setup: PiDurableHarnessOptions = {
    contextWindowTokens: options.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
    captureContent: options.captureContent ?? contentCaptureRequested(process.env)
  }
  return {
    name: 'pi-durable',
    capabilities: CAPABILITIES,
    start(request: RunRequest): HarnessRun {
      const run = new PiDurableRun(request, setup)
      return {
        events: run.events,
        ending: run.ending,
        stop: (reason) => run.stop(reason),
        person: request.mode === 'attended' ? run.personChannel() : null
      }
    }
  }
}
