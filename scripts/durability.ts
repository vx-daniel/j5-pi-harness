/**
 * Durability cases for the pi-durable adapter, model-free: each run keeps a SQLite record, its host
 * runs in its own process (`scripts/host.ts`) and is killed with SIGKILL in the middle of a tool
 * call, then a second host is started on the same record. A run is never resumed (number-5 #719):
 * the second host refuses the record and asks the model nothing. The scripted model and the
 * probe's state outlive both hosts, so the checks read what the model was sent and what still runs.
 *
 * Cases:
 * - kill-mid-call: nothing the dead host started lives 3 s past the kill (#6); a second host on the
 *   record refuses it, asks the model nothing, and leaves nothing running.
 * - kill-mid-delegation: the same inside a sub-agent's task.
 * - second-opener: a second host on a record a live host holds refuses; the first runs on.
 *
 * Usage: bun scripts/durability.ts [case-id-substring ...]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONFORMANCE_TOKEN_VARIABLE,
  type CaseRunOptions,
  caseRunFor,
  HELPER,
  LEAD,
  scriptOf
} from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'
import { findAgentMarker, startScriptedStandIn } from '@viaanix/number-5/packages/harness/src/conformance/scripted-model.ts'
import type { RunEnding } from '@viaanix/number-5/packages/harness/src/ending.ts'
import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'

import { taggedProcesses, sweepTagged } from '../src/adapters/pi-durable/process-tag.ts'

/** A wait only a kill ends. */
const LONG_WAIT = { tool: 'probe_wait', arguments: { seconds: 600 } }

/** How long a host may take to reach the probe's wait, or to end. */
const STEP_LIMIT_MILLISECONDS = 30_000

/** One case's directories, model and request. */
interface Setup {
  root: string
  waitingFile: string
  pidsFile: string
  requestFile: string
  request: RunRequest
  markers: Record<string, string>
  requests: unknown[]
  stopModel: () => Promise<void>
}

/** What one host did. */
interface HostResult {
  ending: RunEnding | undefined
  events: { event: string; agent?: string }[]
  output: string
}

/**
 * A case's run with a record directory.
 * @param id - The case's id, its run id.
 * @param options - The run, as conformance cases write it.
 * @returns the setup
 */
function setUp(id: string, options: CaseRunOptions): Setup {
  const root = mkdtempSync(join(tmpdir(), 'j5-durability-'))
  const standIn = startScriptedStandIn(scriptOf(options))
  const probeStateDirectory = join(root, 'probe')
  const run = caseRunFor(
    { id, rules: [], slow: false, options, check: () => [] },
    { modelBaseUrl: `http://127.0.0.1:${standIn.port}/v1`, workingDirectory: root, probeStateDirectory }
  )
  const request: RunRequest = { ...run.request, runId: `durability-${id}-${Date.now()}`, recordDirectory: join(root, 'record') }
  const requestFile = join(root, 'request.json')
  writeFileSync(requestFile, JSON.stringify(request))
  return {
    root,
    waitingFile: join(probeStateDirectory, 'waiting'),
    pidsFile: join(probeStateDirectory, 'pids'),
    requestFile,
    request,
    markers: run.markers,
    requests: standIn.requests,
    stopModel: standIn.stop
  }
}

/**
 * Starts a host on the case's request.
 * @param setup - The case.
 * @returns the host's process
 */
function startHost(setup: Setup): Bun.Subprocess<'ignore', 'pipe', 'pipe'> {
  return Bun.spawn(['bun', join(import.meta.dir, 'host.ts'), setup.requestFile], {
    env: { ...process.env, [CONFORMANCE_TOKEN_VARIABLE]: 'conformance-token-notarealsecret' },
    stdout: 'pipe',
    stderr: 'pipe'
  })
}

/**
 * Waits until a file exists.
 * @param file - The file.
 * @throws when it does not appear in time
 */
async function waitForFile(file: string): Promise<void> {
  const until = Date.now() + STEP_LIMIT_MILLISECONDS
  while (!existsSync(file)) {
    if (Date.now() > until) {
      throw new Error(`${file} never appeared`)
    }
    await Bun.sleep(50)
  }
}

/**
 * Reads a host's output once it ends.
 * @param host - The host.
 * @returns its ending and events
 */
async function finish(host: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): Promise<HostResult> {
  const timer = setTimeout(() => host.kill('SIGKILL'), STEP_LIMIT_MILLISECONDS)
  const [stdout, stderr] = await Promise.all([new Response(host.stdout).text(), new Response(host.stderr).text()])
  await host.exited
  clearTimeout(timer)
  const lines = stdout.split('\n').filter((line) => line !== '')
  const endingLine = lines.find((line) => line.startsWith('ENDING '))
  return {
    ending: endingLine === undefined ? undefined : (JSON.parse(endingLine.slice('ENDING '.length)) as RunEnding),
    events: lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)),
    output: `${stdout}${stderr}`
  }
}

/**
 * The model requests made for an agent.
 * @param setup - The case.
 * @param agent - The agent's name.
 * @returns the requests' bodies, in order
 */
function requestsOf(setup: Setup, agent: string): string[] {
  const markers = Object.values(setup.markers)
  return setup.requests
    .filter((body) => findAgentMarker(body, markers) === setup.markers[agent])
    .map((body) => JSON.stringify(body))
}

/**
 * Process ids the probe recorded.
 * @param setup - The case.
 * @returns the ids
 */
function probeProcesses(setup: Setup): number[] {
  return existsSync(setup.pidsFile)
    ? readFileSync(setup.pidsFile, 'utf8').split('\n').filter((line) => line !== '').map(Number)
    : []
}

/**
 * Whether a process runs (a zombie counts as gone).
 * @param processId - Its id.
 * @returns true while it runs
 */
function isRunning(processId: number): boolean {
  try {
    return !readFileSync(`/proc/${processId}/stat`, 'utf8').includes(') Z ')
  } catch {
    return false
  }
}

/** How long a killed host's processes may take to end: the watchdog checks four times a second. */
const ORPHAN_LIMIT_MILLISECONDS = 3_000

/**
 * The run's processes still alive, the probe's and every one carrying the run's tag.
 * @param setup - The case.
 * @returns their ids
 */
function aliveProcesses(setup: Setup): number[] {
  return [...new Set([...probeProcesses(setup).filter(isRunning), ...taggedProcesses(setup.request.runId)])]
}

/**
 * Kills the first host in the middle of the probe's wait, waits for its processes to end on their
 * own (#6: a killed host is never resumed, so it must not leave them), then starts a second host
 * on the same record.
 * @param setup - The case.
 * @returns what the second host did, and the processes still alive when the wait ran out
 */
async function killThenRestart(setup: Setup): Promise<{ second: HostResult; survivors: number[] }> {
  const first = startHost(setup)
  await waitForFile(setup.waitingFile)
  if (aliveProcesses(setup).length === 0) {
    throw new Error('no process of the run was alive before the kill: the check would prove nothing')
  }
  first.kill('SIGKILL')
  await first.exited
  const until = Date.now() + ORPHAN_LIMIT_MILLISECONDS
  let survivors = aliveProcesses(setup)
  while (survivors.length > 0 && Date.now() < until) {
    await Bun.sleep(100)
    survivors = aliveProcesses(setup)
  }
  rmSync(setup.waitingFile)
  const second = await finish(startHost(setup))
  return { second, survivors }
}

/**
 * Problems every killed case shares: the second host refused the record rather than resume it,
 * asked the model nothing, ran no tool, and left no process of the run.
 * @param setup - The case.
 * @param second - The second host.
 * @param asked - How many requests the model had from the first host.
 * @returns the problems
 */
function restartProblems(setup: Setup, second: HostResult, asked: number): string[] {
  const problems: string[] = []
  if (second.ending?.kind !== 'failed' || !second.ending.message.includes('never resumed')) {
    problems.push(`the second host should refuse the record, but ended ${JSON.stringify(second.ending)}\n${second.output}`)
  }
  if (setup.requests.length !== asked) {
    problems.push(`the model was asked ${setup.requests.length} times, not ${asked}: the second host ran the run`)
  }
  if (existsSync(setup.waitingFile)) {
    problems.push('the second host ran the wait')
  }
  const left = [...probeProcesses(setup).filter(isRunning), ...taggedProcesses(setup.request.runId)]
  if (left.length > 0) {
    problems.push(`processes of the run outlived it: ${[...new Set(left)].join(', ')}`)
  }
  return problems
}

/** A case: its id and what it does, returning its problems and what it saw. */
interface DurabilityCase {
  id: string
  run: () => Promise<{ problems: string[]; seen: string }>
}

const CASES: DurabilityCase[] = [
  {
    id: 'kill-mid-call',
    run: async () => {
      const setup = setUp('kill-mid-call', {
        agents: [{ ...LEAD, probeTools: ['wait'] }],
        message: 'Wait.',
        answers: { [LEAD.name]: [LONG_WAIT, { text: 'J5-NEVER' }] },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['probe_wait'] }
      })
      try {
        const { second, survivors } = await killThenRestart(setup)
        // The lead's one request before the kill.
        const problems = restartProblems(setup, second, 1)
        if (survivors.length > 0) {
          problems.push(`processes of the killed host were alive ${ORPHAN_LIMIT_MILLISECONDS} ms after the kill: ${survivors.join(', ')}`)
        }
        return { problems, seen: `processes alive ${ORPHAN_LIMIT_MILLISECONDS} ms after the kill: ${survivors.length}` }
      } finally {
        sweepTagged(setup.request.runId)
        await setup.stopModel()
        rmSync(setup.root, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'kill-mid-delegation',
    run: async () => {
      const setup = setUp('kill-mid-delegation', {
        agents: [{ ...LEAD, delegatesTo: [HELPER.name] }, { ...HELPER, probeTools: ['wait'] }],
        message: 'Delegate.',
        answers: {
          [LEAD.name]: [
            { tool: 'transfer_task', arguments: { agent: HELPER.name, task: 'J5-TASK wait', expected_output: 'a word' } },
            { text: 'J5-LEAD-DONE' }
          ],
          [HELPER.name]: [LONG_WAIT, { text: 'J5-HELPER-DONE' }]
        },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['transfer_task'], [HELPER.name]: ['probe_wait'] }
      })
      try {
        const { second, survivors } = await killThenRestart(setup)
        // The lead's request that delegated, and the helper's that waited.
        const problems = restartProblems(setup, second, 2)
        if (survivors.length > 0) {
          problems.push(`processes of the killed host were alive ${ORPHAN_LIMIT_MILLISECONDS} ms after the kill: ${survivors.join(', ')}`)
        }
        return { problems, seen: `processes alive ${ORPHAN_LIMIT_MILLISECONDS} ms after the kill: ${survivors.length}` }
      } finally {
        sweepTagged(setup.request.runId)
        await setup.stopModel()
        rmSync(setup.root, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'second-opener',
    run: async () => {
      const setup = setUp('second-opener', {
        agents: [{ ...LEAD, probeTools: ['wait'] }],
        message: 'Wait.',
        answers: { [LEAD.name]: [LONG_WAIT, { text: 'J5-NEVER' }] },
        contentMarkers: [],
        preApproved: { [LEAD.name]: ['probe_wait'] }
      })
      const first = startHost(setup)
      try {
        await waitForFile(setup.waitingFile)
        const second = await finish(startHost(setup))
        const problems: string[] = []
        if (second.ending?.kind !== 'failed' || !second.ending.message.includes('held by process')) {
          problems.push(`the second opener should refuse the held record, but ended ${JSON.stringify(second.ending)}`)
        }
        if (first.exitCode !== null) {
          problems.push('the first host ended when the second opened its record')
        }
        if (requestsOf(setup, LEAD.name).length !== 1) {
          problems.push('the second opener asked the model')
        }
        return { problems, seen: `second opener: ${JSON.stringify(second.ending)}` }
      } finally {
        first.kill('SIGKILL')
        await first.exited
        sweepTagged(setup.request.runId)
        await setup.stopModel()
        rmSync(setup.root, { recursive: true, force: true })
      }
    }
  }
]

const filters = process.argv.slice(2)
let failed = 0
const chosen = CASES.filter((item) => filters.length === 0 || filters.some((filter) => item.id.includes(filter)))
for (const item of chosen) {
  const started = Date.now()
  const { problems, seen } = await item.run()
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  failed += problems.length === 0 ? 0 : 1
  console.log(`${problems.length === 0 ? 'PASS' : 'FAIL'} ${item.id} ${seconds}s (${seen})`)
  for (const problem of problems) {
    console.log(`     - ${problem}`)
  }
}
console.log(`${chosen.length - failed}/${chosen.length} passed`)
process.exit(failed === 0 ? 0 : 1)
