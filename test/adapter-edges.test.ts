// What the pi-durable adapter does where number-5's conformance suite does not reach: what the
// model is sent for an agent's effort and cap, compaction, the deadline, a run that cannot start,
// a model failure's notice, the task list's events, and redaction of what an ending keeps.

import { describe, expect, test } from 'bun:test'

import { LEAD } from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'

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
              model: { id: 'shared-model', effort: agent.name === 'helper' ? 'low' : null, outputTokens: null }
            }))
          }
        })
      }
    )

    expect(ran.requestsOf(LEAD.name)[0]).not.toHaveProperty('reasoning_effort')
    expect(ran.requestsOf('helper')[0]).toMatchObject({ reasoning_effort: 'low' })
  })
})

describe('compaction', () => {
  test('each compaction is one compacted event with its reason and limit, and the agent goes on from the summary', async () => {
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
