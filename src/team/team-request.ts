/**
 * A number-5 team declaration as the harness interface's run request, for one entry point:
 * `workflows/<team>/workflow.yaml`, its `agents.yaml`, `workflows/roles.yaml` and the instruction
 * files. Both halves are number-5's own: its team generator (`generateTeam`, the file a docker-agent
 * launch runs) and its launcher's converter of that file into a request (`buildInterfaceRequest`,
 * Viaanix/number-5#731), so a run here gets what a `j5 … --harness` queue run gets. What is left to
 * this file is what a launch decides around them: the entry point's message, the team's `bin/` on
 * PATH, and declared turn limits kept (the interface ends a capped agent's own task, not the run).
 *
 * Harness-neutral: it builds a request any adapter takes. Unattended, with no telemetry, as
 * number-5's converter builds every request today.
 */

import { basename, delimiter } from 'node:path'

import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { buildInterfaceRequest } from '@viaanix/number-5/packages/launcher/src/interface-request.ts'
import { BUILT_IN_REPOSITORY_PLACEHOLDER, type WorkflowManifest } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'
import { generateTeam, J5_SERVER_FILES, readInstructionTexts } from '@viaanix/number-5/packages/teams/src/team-generator.ts'
import { fillTemplate } from '@viaanix/number-5/packages/teams/src/template.ts'
import { loadToolDefinitions } from '@viaanix/number-5/packages/teams/src/tool-definitions.ts'

/** What converting one launch needs beyond the team's files. */
export interface TeamRequestOptions {
  /** The team's manifest (number-5 loadManifest). */
  manifest: WorkflowManifest
  /** The entry point to start. */
  entryPoint: string
  /** The entry point's parameter values, by name. */
  parameters: Record<string, string>
  /** The checkout the run works in. */
  workingDirectory: string
  /** Each agent's model id, as the launch resolved it (number-5 resolveAgentModelIds). */
  agentModelIds: Record<string, string>
  /** The proxy's base URL, `<origin>/v1`; its token is in PI_SWITCHBOARD_AUTH_TOKEN. */
  proxyBaseUrl: string
  /** Tools approved on top of the team's `permissions.allow`: a queue run's `approves`. */
  approvedTools: readonly string[]
  /**
   * Variables every tool process gets, e.g. J5_CLOSURE_AUDIT_DRY_RUN; one whose name says it holds
   * a secret is passed by name instead. Its `PATH`, or this process's, comes after the team's
   * `bin/` directories, which the request puts first.
   */
  environment: Record<string, string>
  runId: string
  deadline: string | null
  recordDirectory: string | null
  /** When the run starts, for the environment block; now by default. */
  now?: Date
}

/**
 * The request's PATH: the team's `bin/` directories, then the given PATH or this process's, as
 * number-5's launcher sets docker-agent's, so j5's script server finds each helper by its bare name.
 * @param manifest - The team's manifest.
 * @param environment - The given variables.
 * @returns the PATH
 */
function teamPath(manifest: WorkflowManifest, environment: Record<string, string>): string {
  const rest = environment.PATH ?? process.env.PATH ?? ''
  return [...manifest.pathDirectories, ...(rest === '' ? [] : [rest])].join(delimiter)
}

/**
 * Converts a team's declaration and one launch's choices into a run request.
 * @param options - The team, the entry point and the launch's choices.
 * @returns the request, validated against the interface's schema
 * @throws Error for an unknown entry point, a missing model id or parameter, or a tool number-5's
 *   converter refuses.
 */
export async function buildTeamRunRequest(options: TeamRequestOptions): Promise<RunRequest> {
  const { manifest, workingDirectory } = options
  const entryPoint = manifest.entrypoints[options.entryPoint]
  if (entryPoint === undefined) {
    throw new Error(`${manifest.name} has no entry point '${options.entryPoint}' (${Object.keys(manifest.entrypoints).join(', ')})`)
  }
  const declaration = readTeamDeclaration(manifest)
  for (const agentName of Object.keys(declaration.agents)) {
    if (options.agentModelIds[agentName] === undefined) {
      throw new Error(`agent ${agentName}: no model id was chosen for it`)
    }
  }
  const generated = generateTeam({
    declaration,
    independence: manifest.independence,
    instructionTexts: readInstructionTexts(manifest.directory, declaration),
    toolDefinitions: await loadToolDefinitions(manifest.directory),
    agentModelIds: options.agentModelIds,
    effort: undefined,
    approvedTools: options.approvedTools,
    // The interface's turn limit ends the agent's own task, not the run (delegation semantics
    // D8), so the declared caps stay; docker-agent's unattended run lifts them (#449).
    unattended: false,
    proxyBaseUrl: options.proxyBaseUrl,
    mcpServerFiles: J5_SERVER_FILES,
    githubServerOrigin: undefined,
    browserMcpUrl: undefined
  })
  return buildInterfaceRequest({
    generated,
    entryAgent: entryPoint.agent,
    message: fillTemplate(entryPoint.message, {
      [BUILT_IN_REPOSITORY_PLACEHOLDER]: basename(workingDirectory),
      ...options.parameters
    }).trim(),
    workingDirectory,
    environment: { ...options.environment, PATH: teamPath(manifest, options.environment) },
    runId: options.runId,
    deadline: options.deadline,
    recordDirectory: options.recordDirectory,
    now: options.now ?? new Date()
  })
}
