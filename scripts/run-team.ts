/**
 * Runs one of number-5's teams on the pi-durable adapter with real models, through pi-switchboard:
 * the team's declaration converted to a run request (src/team/team-request.ts), each agent's model
 * resolved the way a j5 launch resolves it, unattended.
 *
 * Usage:
 *   bun scripts/run-team.ts <team> <entry-point> [name=value ...] [--cwd <dir>]
 *     [--model <id> | --model <agent>=<id>] [--approve <tool>] [--env NAME=value]
 *     [--record <dir>] [--print]
 * --print writes the request as JSON and runs nothing. Each event is printed as one JSON line,
 * then the ending.
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { PACKAGE_ROOT } from '@viaanix/number-5/packages/core/src/package-root.ts'
import { startRun } from '@viaanix/number-5/packages/harness/src/start-run.ts'
import { resolveAgentModelIds } from '@viaanix/number-5/packages/launcher/src/launch-models.ts'
import {
  describeProxyFailure,
  fetchProxyModels,
  findProxyOrigin,
  findProxyToken,
  PROXY_TOKEN_VARIABLE
} from '@viaanix/number-5/packages/models/src/proxy-connection.ts'
import { loadManifest, MANIFEST_FILE_NAME } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'

import { createPiDurableHarness } from '../src/adapters/pi-durable/harness.ts'
import { buildTeamRunRequest } from '../src/team/team-request.ts'

const words = process.argv.slice(2)
const flags = new Map<string, string[]>()
const positional: string[] = []
for (let index = 0; index < words.length; index += 1) {
  const word = words[index] as string
  if (word === '--print') {
    flags.set('print', [])
  } else if (word.startsWith('--')) {
    const value = words[index + 1]
    if (value === undefined) {
      throw new Error(`${word} needs a value`)
    }
    flags.set(word.slice(2), [...(flags.get(word.slice(2)) ?? []), value])
    index += 1
  } else {
    positional.splice(positional.length, 0, word)
  }
}
const [teamName, entryPoint, ...parameterWords] = positional
if (teamName === undefined || entryPoint === undefined) {
  throw new Error('usage: bun scripts/run-team.ts <team> <entry-point> [name=value ...] [flags]')
}
const pairs = (list: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    list.map((pair) => {
      const separator = pair.indexOf('=')
      if (separator <= 0) {
        throw new Error(`'${pair}' is not name=value`)
      }
      return [pair.slice(0, separator), pair.slice(separator + 1)]
    })
  )

const manifest = loadManifest(join(PACKAGE_ROOT, 'workflows', teamName, MANIFEST_FILE_NAME))
const declaration = readTeamDeclaration(manifest)
const origin = findProxyOrigin(process.env, homedir())
if (origin.kind === 'invalid') {
  throw new Error(origin.problem)
}
const token = findProxyToken(process.env, homedir())
if (token === undefined) {
  throw new Error(`no ${PROXY_TOKEN_VARIABLE}`)
}
// The adapter reads the token from its own environment by the endpoint's variable name.
process.env[PROXY_TOKEN_VARIABLE] = token.value

const modelWords = flags.get('model') ?? []
const everyAgent = modelWords.find((word) => !word.includes('='))
const chosenModelIds = {
  ...(everyAgent === undefined
    ? {}
    : Object.fromEntries(Object.keys(declaration.agents).map((agent) => [agent, everyAgent]))),
  ...pairs(modelWords.filter((word) => word.includes('=')))
}
const served = await fetchProxyModels(origin.origin, token.value)
if (served.kind !== 'models') {
  throw new Error(`the proxy at ${origin.origin}: ${describeProxyFailure(served)}`)
}
const { agentModelIds } = resolveAgentModelIds({
  team: manifest,
  declaration,
  servedModels: served.models,
  chosenModelIds,
  roleModelIds: {}
})

const request = await buildTeamRunRequest({
  manifest,
  entryPoint,
  parameters: pairs(parameterWords),
  workingDirectory: resolve(flags.get('cwd')?.[0] ?? process.cwd()),
  agentModelIds,
  modelEndpoint: { baseUrl: `${origin.origin}/v1`, tokenVariable: PROXY_TOKEN_VARIABLE },
  mode: 'unattended',
  approvedTools: flags.get('approve') ?? [],
  environment: pairs(flags.get('env') ?? []),
  runId: `${teamName}-${entryPoint}-${Date.now()}`,
  deadline: null,
  telemetry: null,
  recordDirectory: flags.get('record')?.[0] ?? null
})

if (flags.has('print')) {
  console.log(JSON.stringify(request, null, 2))
} else {
  console.error(`models: ${JSON.stringify(agentModelIds)}`)
  const run = startRun(createPiDurableHarness(), request)
  for await (const event of run.events) {
    console.log(JSON.stringify(event))
  }
  console.log(`ENDING ${JSON.stringify(await run.ending)}`)
}
