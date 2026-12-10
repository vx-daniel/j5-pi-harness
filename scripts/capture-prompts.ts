// Records what each harness sends the model for the same printed request, against the conformance
// suite's scripted stand-in (no model time): `bun scripts/capture-prompts.ts pi|da <request.json> <out.json>`.
// The root delegates once to each sub-agent, so every agent makes a recorded request. NOTES.md finding 32.
import { readFileSync, writeFileSync } from 'node:fs'
import { startRun } from '@viaanix/number-5/packages/harness/src/start-run.ts'
import { createDockerAgentHarness } from '@viaanix/number-5/packages/harness/src/adapters/docker-agent/docker-agent-harness.ts'
import { runRequestSchema } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { startScriptedStandIn } from '@viaanix/number-5/packages/harness/src/conformance/scripted-model.ts'
import { delegate } from '@viaanix/number-5/packages/harness/src/conformance/cases-delegation.ts'
import { createPiDurableHarness } from '../src/adapters/pi-durable/harness.ts'

const harnessName = process.argv[2] as string
const request = runRequestSchema.parse(JSON.parse(readFileSync(process.argv[3] as string, 'utf8')))
const output = process.argv[4] as string

// A line of each agent's instructions that no other agent's holds: the stand-in's marker for it.
// The stand-in matches against the JSON-encoded messages, so a marker holds no quote or backslash.
const linesOf = (text: string): string[] =>
  text.split('\n').map((line) => line.trim()).filter((line) => line.length > 40 && !/["\\]/.test(line))
const markers = Object.fromEntries(
  request.team.agents.map((agent) => {
    const others = new Set(request.team.agents.filter((other) => other.name !== agent.name).flatMap((other) => linesOf(other.instructions)))
    const unique = linesOf(agent.instructions).find((line) => !others.has(line))
    if (unique === undefined) {
      throw new Error(`no line unique to ${agent.name}`)
    }
    return [agent.name, unique]
  })
)
const subAgents = request.team.agents.filter((agent) => agent.name !== request.team.entryAgent).map((agent) => agent.name)
const standIn = startScriptedStandIn({
  byInstructionMarker: {
    [markers[request.team.entryAgent] as string]: [
      ...subAgents.map((name) => delegate(name, `Say done, ${name}.`, 'the word done')),
      { text: 'All done.' }
    ],
    ...Object.fromEntries(subAgents.map((name) => [markers[name] as string, [{ text: 'done' }]]))
  },
  usage: { promptTokens: 10, completionTokens: 2, cachedPromptTokens: 0 }
})
try {
  process.env.CAPTURE_TOKEN = 'stand-in-token'
  const run = startRun(harnessName === 'pi' ? createPiDurableHarness() : createDockerAgentHarness(), {
    ...request,
    runId: `capture-${harnessName}-${Date.now()}`,
    recordDirectory: null,
    modelEndpoint: { baseUrl: `http://127.0.0.1:${standIn.port}/v1`, tokenVariable: 'CAPTURE_TOKEN' }
  })
  for await (const event of run.events) {
    void event
  }
  console.log(harnessName, JSON.stringify(await run.ending).slice(0, 200))
  writeFileSync(output, JSON.stringify({ markers, requests: standIn.requests }, null, 1))
} finally {
  await standIn.stop()
}
