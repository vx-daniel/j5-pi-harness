/**
 * Runs one request on the adapter against number-5's scripted model and probe server, as a
 * conformance case does, for the adapter's own tests: what the suite does not reach.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONFORMANCE_TOKEN_VARIABLE,
  type CaseRunOptions,
  caseRunFor,
  scriptOf
} from '@viaanix/number-5/packages/harness/src/conformance/case-building.ts'
import { survivingProbeProcesses } from '@viaanix/number-5/packages/harness/src/conformance/run-case.ts'
import { findAgentMarker, startScriptedStandIn } from '@viaanix/number-5/packages/harness/src/conformance/scripted-model.ts'
import type { RunEnding } from '@viaanix/number-5/packages/harness/src/ending.ts'
import type { HarnessEvent } from '@viaanix/number-5/packages/harness/src/events.ts'
import type { HarnessRun } from '@viaanix/number-5/packages/harness/src/harness.ts'
import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { startRun } from '@viaanix/number-5/packages/harness/src/start-run.ts'

import { createPiDurableHarness, type PiDurableHarnessOptions } from '../src/adapters/pi-durable/harness.ts'

/** The scripted model's token; it checks none. */
export const TOKEN_VALUE = 'j5-test-token-notarealsecret'

/** What one run did. */
export interface Ran {
  ending: RunEnding
  events: HarnessEvent[]
  /** Each chat request the scripted model got for an agent, in order. */
  requestsOf: (agent: string) => Record<string, unknown>[]
  /** Probe servers of the run still alive after its ending. */
  survivors: number[]
}

/** How a test runs its request. */
export interface RunOptions {
  /** Changes to the request the case builds. */
  request?: (request: RunRequest) => RunRequest
  adapter?: Partial<PiDurableHarnessOptions>
  /** Called with each event, as a person would act on it. */
  onEvent?: (event: HarnessEvent, run: HarnessRun) => Promise<void>
}

/**
 * Runs a case's request on the adapter.
 * @param options - The run, as conformance cases write it.
 * @param how - Changes to the request, the adapter's setup, and a person's part.
 * @returns what it did
 */
export async function runOnAdapter(options: CaseRunOptions, how: RunOptions = {}): Promise<Ran> {
  const root = mkdtempSync(join(tmpdir(), 'j5-adapter-test-'))
  const standIn = startScriptedStandIn(scriptOf(options))
  process.env[CONFORMANCE_TOKEN_VARIABLE] = TOKEN_VALUE
  const probeDirectory = join(root, 'probe')
  const run = caseRunFor(
    { id: 'adapter-test', rules: [], slow: false, options, check: () => [] },
    { modelBaseUrl: `http://127.0.0.1:${standIn.port}/v1`, workingDirectory: root, probeStateDirectory: probeDirectory }
  )
  try {
    const request = how.request?.(run.request) ?? run.request
    const handle = startRun(createPiDurableHarness(how.adapter), request)
    const events: HarnessEvent[] = []
    for await (const event of handle.events) {
      events.splice(events.length, 0, event)
      await how.onEvent?.(event, handle)
    }
    const ending = await handle.ending
    const survivors = survivingProbeProcesses(probeDirectory)
    const markers = Object.values(run.markers)
    const bodies = [...standIn.requests]
    const requestsOf = (agent: string): Record<string, unknown>[] =>
      bodies
        .filter((body) => findAgentMarker(body, markers) === run.markers[agent])
        .map((body) => body as Record<string, unknown>)
    return { ending, events, requestsOf, survivors }
  } finally {
    await standIn.stop()
    rmSync(root, { recursive: true, force: true })
  }
}
