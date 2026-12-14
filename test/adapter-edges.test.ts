// What the pi-durable adapter does where number-5's conformance suite does not reach: what the
// model is sent for an agent's effort and cap, compaction, the deadline, a run that cannot start,
// a model failure's notice, the task list's events, redaction of what an ending keeps, a URL
// server's headers, the loop limit's count, and when a run reports `turn-ended`.

import { describe, expect, test } from 'bun:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'

import { LEAD } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'
import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'

import { runOnAdapter, TOKEN_VALUE } from './support.ts'

/** A wait only a stop ends. */
const LONG_WAIT = { tool: 'probe_wait', arguments: { seconds: 600 } }

describe("an agent's model settings", () => {
  test('its effort is sent as reasoning_effort and its cap as max_completion_tokens', async () => {
    const ran = await runOnAdapter(
      { agents: [LEAD], message: 'Answer.', answers: { [LEAD.name]: [{ text: 'done' }] }, contentMarkers: [] },
      {
        request: (request) => ({
          ...request,
          team: {
            ...request.team,
            agents: request.team.agents.map((agent) => ({ ...agent, model: { ...agent.model, effort: 'high', outputTokens: 1234 } }))
          }
        })
      }
    )

    expect(ran.requestsOf(LEAD.name)[0]).toMatchObject({ reasoning_effort: 'high', max_completion_tokens: 1234 })
  })

  test('with no effort, none is sent, even when another agent on the same model has one', async () => {
    const ran = await runOnAdapter(
      {
        agents: [{ ...LEAD, delegatesTo: ['helper'] }, { name: 'helper', marker: 'J5-HELPER-AGENT' }],
        message: 'Delegate.',
        answers: {
          [LEAD.name]: [{ tool: 'transfer_task', arguments: { agent: 'helper', task: 'Answer.' } }, { text: 'done' }],
          helper: [{ text: 'helped' }]
        },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['transfer_task'] }
      },
      {
        request: (request) => ({
          ...request,
          team: {
            ...request.team,
            agents: request.team.agents.map((agent) => ({
              ...agent,
              model: { id: 'shared-model', effort: agent.name === 'helper' ? 'low' : null, outputTokens: null, contextWindow: null }
            }))
          }
        })
      }
    )

    expect(ran.requestsOf(LEAD.name)[0]).not.toHaveProperty('reasoning_effort')
    expect(ran.requestsOf('helper')[0]).toMatchObject({ reasoning_effort: 'low' })
  })

  test('agents on one model id each send their own cap, and an agent with none sends none (#11)', async () => {
    const caps: Record<string, number | null> = { [LEAD.name]: 100, helper: 200, second: null }
    const ran = await runOnAdapter(
      {
        agents: [
          { ...LEAD, delegatesTo: ['helper', 'second'] },
          { name: 'helper', marker: 'J5-HELPER-AGENT' },
          { name: 'second', marker: 'J5-SECOND-AGENT' }
        ],
        message: 'Delegate.',
        answers: {
          [LEAD.name]: [
            { tool: 'transfer_task', arguments: { agent: 'helper', task: 'Answer.' } },
            { tool: 'transfer_task', arguments: { agent: 'second', task: 'Answer.' } },
            { text: 'done' }
          ],
          helper: [{ text: 'helped' }],
          second: [{ text: 'helped too' }]
        },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['transfer_task'] }
      },
      {
        request: (request) => ({
          ...request,
          team: {
            ...request.team,
            agents: request.team.agents.map((agent) => ({
              ...agent,
              model: { id: 'shared-model', effort: null, outputTokens: caps[agent.name] ?? null, contextWindow: null }
            }))
          }
        })
      }
    )

    expect(ran.requestsOf(LEAD.name)).toHaveLength(3)
    for (const request of ran.requestsOf(LEAD.name)) {
      expect(request).toMatchObject({ max_completion_tokens: 100 })
    }
    expect(ran.requestsOf('helper')[0]).toMatchObject({ max_completion_tokens: 200 })
    const second = ran.requestsOf('second')[0]
    expect(second).toBeDefined()
    expect(second).not.toHaveProperty('max_completion_tokens')
    expect(second).not.toHaveProperty('max_tokens')
  })
})

describe('compaction', () => {
  // Catches the request's window ignored for the adapter's own default (number-5 #719): the model
  // entry would not compact, or the event would report the default as the limit.
  test("the request's context window is the one an agent compacts against", async () => {
    const ran = await runOnAdapter(
      {
        agents: [{ ...LEAD, taskList: true }],
        message: 'Work.',
        answers: { [LEAD.name]: [{ tool: 'create_todo', arguments: { description: 'one' } }, { text: 'done' }] },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['create_todo'] }
      },
      {
        request: (request) => ({
          ...request,
          team: {
            ...request.team,
            agents: request.team.agents.map((agent) => ({ ...agent, model: { ...agent.model, contextWindow: 110 } }))
          }
        }),
        adapter: { compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1, backgroundTokens: 0 } }
      }
    )

    expect(ran.ending).toEqual({ kind: 'answered', answer: 'done' })
    expect(ran.events.filter((event) => event.event === 'compacted')).toEqual([
      expect.objectContaining({ agent: LEAD.name, reason: 'threshold', contextLimit: 110 })
    ])
  })

  test('each compaction is one compacted event with its reason and limit, its summary call a model-call, and the agent goes on from the summary', async () => {
    const ran = await runOnAdapter(
      {
        agents: [{ ...LEAD, taskList: true }],
        message: 'Work.',
        answers: { [LEAD.name]: [{ tool: 'create_todo', arguments: { description: 'one' } }, { text: 'done' }] },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['create_todo'] }
      },
      {
        adapter: {
          contextWindowTokens: 110,
          compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1, backgroundTokens: 0 }
        }
      }
    )
    const compacted = ran.events.filter((event) => event.event === 'compacted')
    const lead = ran.requestsOf(LEAD.name)

    expect(ran.ending).toEqual({ kind: 'answered', answer: 'done' })
    expect(compacted).toEqual([
      expect.objectContaining({ agent: LEAD.name, reason: 'threshold', contextLimit: 110, inputTokens: 10, outputTokens: 5 })
    ])
    // The request after the compaction no longer holds the original message, only the summary of it.
    expect(JSON.stringify(lead.at(-1))).not.toContain('"Work."')
    // Three calls reach the model: the tool call, the summary (#10), the answer; each a model-call
    // of the lead with the stand-in's usage, the summary's after the compaction began.
    const kinds = ran.events.flatMap((event) => (event.event === 'model-call' || event.event === 'compacted' ? [event.event] : []))
    expect(kinds).toEqual(['model-call', 'compacted', 'model-call', 'model-call'])
    expect(ran.events.filter((event) => event.event === 'model-call')).toEqual(
      Array.from({ length: 3 }, () =>
        expect.objectContaining({ agent: LEAD.name, usage: { input: 8, output: 5, cachedInput: 2, cacheWrite: 0 } })
      )
    )
  })
})

describe('the deadline', () => {
  test('stops the run in the middle of a call, with no probe server left', async () => {
    const ran = await runOnAdapter(
      {
        agents: [{ ...LEAD, probeTools: ['wait'] }],
        message: 'Wait.',
        answers: { [LEAD.name]: [LONG_WAIT, { text: 'never' }] },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['probe_wait'] }
      },
      { request: (request) => ({ ...request, deadline: new Date(Date.now() + 1500).toISOString() }) }
    )

    expect(ran.ending).toEqual({ kind: 'stopped', reason: 'the run reached its deadline' })
    expect(ran.survivors).toEqual([])
  }, 15_000)
})

describe('a run that cannot start', () => {
  test('ends failed (harness), reports only its end, and keeps no secret in its message', async () => {
    const ran = await runOnAdapter(
      { agents: [LEAD], message: 'Answer.', answers: {}, contentMarkers: [] },
      // A record directory that cannot be made, its path holding the token's value.
      { request: (request) => ({ ...request, recordDirectory: `/proc/j5-cannot-${TOKEN_VALUE}` }) }
    )

    expect(ran.ending).toMatchObject({ kind: 'failed', failure: 'harness' })
    expect(ran.ending.kind === 'failed' ? ran.ending.message : '').not.toContain(TOKEN_VALUE)
    expect(ran.events.map((event) => event.event)).toEqual(['run-ended'])
  })
})

describe('a model failure', () => {
  test('is reported as an error notice of its agent', async () => {
    const ran = await runOnAdapter({
      agents: [LEAD],
      message: 'Answer.',
      answers: { [LEAD.name]: [{ httpStatus: 400 }] },
      contentMarkers: []
    })

    expect(ran.ending).toMatchObject({ kind: 'failed', failure: 'model' })
    expect(ran.events.filter((event) => event.event === 'notice')).toEqual([
      expect.objectContaining({ agent: LEAD.name, level: 'error', message: expect.stringContaining('scripted refusal') })
    ])
  })
})

describe('the task list', () => {
  test('each call is one tool-call event carrying the list', async () => {
    const ran = await runOnAdapter({
      agents: [{ ...LEAD, taskList: true }],
      message: 'Plan.',
      answers: {
        [LEAD.name]: [
          { tool: 'create_todos', arguments: { descriptions: ['first', 'second'] } },
          { tool: 'update_todos', arguments: { updates: [{ id: 'todo_1', status: 'completed' }] } },
          { text: 'planned' }
        ]
      },
      contentMarkers: [],
      preApproved: { [LEAD.name]: ['create_todos', 'update_todos'] }
    })

    expect(ran.events.filter((event) => event.event === 'tool-call')).toEqual([
      expect.objectContaining({
        tool: 'create_todos',
        todos: [
          { title: 'first', status: 'pending' },
          { title: 'second', status: 'pending' }
        ]
      }),
      expect.objectContaining({
        tool: 'update_todos',
        todos: [
          { title: 'first', status: 'completed' },
          { title: 'second', status: 'pending' }
        ]
      })
    ])
  })
})

describe('a server reached by URL', () => {
  test("gets each header, a secret's read from the harness's environment with its prefix", async () => {
    const secretVariable = 'J5_TEST_REMOTE_KEY'
    const secretValue = 'remote-key-notarealsecret-7f3a'
    process.env[secretVariable] = secretValue
    const seen: { authorization: string | null; plain: string | null }[] = []
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        seen.splice(seen.length, 0, { authorization: request.headers.get('authorization'), plain: request.headers.get('x-plain') })
        const mcp = new McpServer({ name: 'remote', version: '0' })
        mcp.registerTool('whoami', { description: 'Says who called' }, () => ({ content: [{ type: 'text', text: 'you' }] }))
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        await mcp.connect(transport)
        return transport.handleRequest(request)
      }
    })
    try {
      const ran = await runOnAdapter(
        {
          agents: [LEAD],
          message: 'Call.',
          answers: { [LEAD.name]: [{ tool: 'remote_whoami', arguments: {} }, { text: 'done' }] },
          contentMarkers: [],
          preApproved: { [LEAD.name]: ['remote_whoami'] }
        },
        {
          request: (request) => ({
            ...request,
            secrets: [...request.secrets, secretVariable],
            team: {
              ...request.team,
              agents: request.team.agents.map((agent) => ({
                ...agent,
                tools: [
                  ...agent.tools,
                  {
                    kind: 'server' as const,
                    name: 'remote',
                    tools: ['whoami'],
                    connection: {
                      transport: 'url' as const,
                      url: `http://127.0.0.1:${server.port}/mcp`,
                      headers: { Authorization: { fromSecret: secretVariable, prefix: 'Bearer ' }, 'X-Plain': 'plain' }
                    }
                  }
                ]
              }))
            }
          })
        }
      )

      expect(ran.events.filter((event) => event.event === 'tool-call')).toEqual([
        expect.objectContaining({ tool: 'remote_whoami', outcome: 'ok' })
      ])
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((headers) => headers.authorization === `Bearer ${secretValue}` && headers.plain === 'plain')).toBe(true)
      expect(ran.ending.kind).toBe('answered')
    } finally {
      await server.stop(true)
      delete process.env[secretVariable]
    }
  })
})

describe('loop limit', () => {
  // Catches an agent ended one call early: the limit is the number of identical calls in a row that
  // may run, so the limit-th one runs and only one more would end the agent (D7, number-5 #719).
  test('an agent may make exactly its loop limit of identical calls in a row', async () => {
    const wait = { tool: 'probe_wait', arguments: { seconds: 0 } }
    const ran = await runOnAdapter({
      agents: [{ ...LEAD, probeTools: ['wait'], loopLimit: 2 }],
      message: 'Wait twice.',
      answers: { [LEAD.name]: [wait, wait, { text: 'J5-DONE' }] },
      contentMarkers: [],
      preApproved: { [LEAD.name]: ['probe_wait'] }
    })

    expect(ran.ending).toEqual({ kind: 'answered', answer: 'J5-DONE' })
    expect(ran.events.filter((event) => event.event === 'tool-call').map((event) => event.event === 'tool-call' && event.outcome)).toEqual(['ok', 'ok'])
  })
})

describe('turn-ended', () => {
  /**
   * The run's `turn-ended` events, as agent and reason.
   * @param events - The run's events.
   * @returns each `turn-ended` as `{ agent, reason }`
   */
  function turnsEnded(events: readonly HarnessEvent[]): { agent: string; reason: string }[] {
    return events.flatMap((event) => (event.event === 'turn-ended' ? [{ agent: event.agent, reason: event.reason }] : []))
  }

  // Catches an answered run that never says its turn ended (the spec's `turn-ended`, which the
  // docker-agent adapter also sends), one sent for a sub-agent's answer, which ends its task, not a
  // turn, or one sent before the run's other events: it comes last, just before `run-ended`.
  test("an answered run ends with one turn-ended, for the entry agent, before run-ended", async () => {
    const ran = await runOnAdapter({
      agents: [{ ...LEAD, delegatesTo: ['helper'] }, { name: 'helper', marker: 'J5-HELPER-AGENT' }],
      message: 'Delegate.',
      answers: {
        [LEAD.name]: [{ tool: 'transfer_task', arguments: { agent: 'helper', task: 'Answer.' } }, { text: 'J5-DONE' }],
        helper: [{ text: 'helped' }]
      },
      contentMarkers: [],
      preApproved: { [LEAD.name]: ['transfer_task'] }
    })

    expect(ran.ending).toEqual({ kind: 'answered', answer: 'J5-DONE' })
    expect(turnsEnded(ran.events)).toEqual([{ agent: LEAD.name, reason: 'answered' }])
    expect(ran.events.slice(-2).map((event) => event.event)).toEqual(['turn-ended', 'run-ended'])
  })

  // Catches a turn reported answered when the entry agent was cut off: a run its turn limit ends
  // says `limit-reached`, as the docker-agent adapter does, and no `turn-ended`.
  test('a run its turn limit ends has no turn-ended', async () => {
    const wait = { tool: 'probe_wait', arguments: { seconds: 0 } }
    const ran = await runOnAdapter({
      agents: [{ ...LEAD, probeTools: ['wait'], turnLimit: 2 }],
      message: 'Keep waiting.',
      answers: { [LEAD.name]: [wait, wait, wait, { text: 'J5-NEVER-REACHED' }] },
      contentMarkers: ['J5-NEVER-REACHED'],
      preApproved: { [LEAD.name]: ['probe_wait'] }
    })

    expect(ran.ending).toEqual({ kind: 'limit', agent: LEAD.name, limit: 'turns' })
    expect(turnsEnded(ran.events)).toEqual([])
  })
})
