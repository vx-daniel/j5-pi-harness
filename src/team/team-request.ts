/**
 * A number-5 team declaration as the harness interface's run request (spec step 5's converter,
 * built early to run real teams on a second harness): `workflows/<team>/workflow.yaml`, its
 * `agents.yaml`, `workflows/roles.yaml` and the instruction files, for one entry point.
 *
 * It does not read the declaration's tools itself: it runs number-5's own team generator
 * (`generateTeam`, the file a docker-agent launch runs) and turns each agent's toolsets into
 * grants. So the reach, the deny patterns, the script tools, the thread caps on every server, each
 * agent's model, effort and output cap, and the pre-approvals are number-5's, one copy for both
 * harnesses (Viaanix/number-5#689). j5's script server is granted without a prefix, as docker-agent
 * offers its unnamed toolset, so the model sees the tool names the instructions use. A remote
 * server (a job's GitHub server, the build's browser) is refused: neither is part of a local
 * launch.
 *
 * Harness-neutral: it builds a request any adapter takes.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'

import { CRAFT_PROMPT_FILE } from '@viaanix/number-5/packages/core/src/package-root.ts'
import { effortLevelSchema } from '@viaanix/number-5/packages/core/src/job-effort.ts'
import { readScriptTools, SCRIPT_TOOLS_VARIABLE } from '@viaanix/number-5/packages/core/src/script-tool-input.ts'
import { runRequestSchema, type RunAgent, type RunRequest, type ToolGrant } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { modelVisibleToolNames } from '@viaanix/number-5/packages/harness/src/tool-names.ts'
import { BUILT_IN_REPOSITORY_PLACEHOLDER, type WorkflowManifest } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'
import {
  type GeneratedTeam,
  generateTeam,
  INSTRUCTION_SEPARATOR,
  J5_SERVER_FILES,
  readInstructionTexts
} from '@viaanix/number-5/packages/teams/src/team-generator.ts'
import { fillTemplate } from '@viaanix/number-5/packages/teams/src/template.ts'
import { loadToolDefinitions } from '@viaanix/number-5/packages/teams/src/tool-definitions.ts'

/** CodeGraph's one tool, offered by its own name (number-5's generator: an unnamed toolset). */
const CODEGRAPH_TOOL_NAME = 'codegraph_explore'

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
  modelEndpoint: RunRequest['modelEndpoint']
  mode: RunRequest['mode']
  /** Tools approved on top of the team's `permissions.allow`: a queue run's `approves`. */
  approvedTools: readonly string[]
  /**
   * Variables every tool process gets, e.g. J5_CLOSURE_AUDIT_DRY_RUN. Its `PATH`, or this
   * process's, comes after the team's `bin/` directories, which the request puts first.
   */
  environment: Record<string, string>
  runId: string
  deadline: string | null
  telemetry: RunRequest['telemetry']
  recordDirectory: string | null
  /** When the run starts, for the environment block; now by default. */
  now?: Date
}

/** One generated toolset. */
type GeneratedToolset = GeneratedTeam['agents'][string]['toolsets'][number]

/**
 * Refuses what the converter cannot grant.
 * @param agentName - The agent.
 * @param what - What it cannot grant.
 * @throws Error always.
 */
function refuse(agentName: string, what: string): never {
  throw new Error(`agent ${agentName}: ${what}`)
}

/**
 * One generated toolset as a grant.
 * @param agentName - The agent, for the refusal.
 * @param toolset - The toolset.
 * @returns the grant
 * @throws Error for a remote server.
 */
function grantOf(agentName: string, toolset: GeneratedToolset): ToolGrant {
  if (toolset.type === 'todo') {
    return { kind: 'task-list' }
  }
  if (!('command' in toolset)) {
    return refuse(agentName, `the remote server '${toolset.name}' is not part of a local launch`)
  }
  const connection = {
    transport: 'command' as const,
    program: toolset.command,
    arguments: toolset.args,
    environment: 'env' in toolset ? { ...toolset.env } : {}
  }
  if ('name' in toolset) {
    // Its command line is the entry file, then the tools it offers.
    return { kind: 'server', name: toolset.name, tools: toolset.args.slice(1), connection }
  }
  const scriptTools = connection.environment[SCRIPT_TOOLS_VARIABLE]
  if (scriptTools !== undefined) {
    return {
      kind: 'server',
      name: 'script',
      tools: Object.keys(readScriptTools(scriptTools)),
      prefix: false,
      connection
    }
  }
  return { kind: 'server', name: 'codegraph', tools: [CODEGRAPH_TOOL_NAME], prefix: false, connection }
}

/**
 * The environment block docker-agent's `add_environment_info` gives an agent, as j5 assembles it
 * under the interface.
 * @param workingDirectory - The run's checkout.
 * @param now - When the run starts.
 * @returns the block
 */
function environmentInfo(workingDirectory: string, now: Date): string {
  return [
    'Here is useful information about the environment you are running in:',
    '<env>',
    `Working directory: ${workingDirectory}`,
    `Is directory a git repo: ${existsSync(join(workingDirectory, '.git')) ? 'yes' : 'no'}`,
    `Platform: ${process.platform}`,
    `Today's date: ${now.toISOString().slice(0, 10)}`,
    '</env>'
  ].join('\n')
}

/**
 * A prompt file's text, from the checkout or else the home directory, where docker-agent finds the
 * skills' files (`.agents/skills/…`); undefined when neither has it.
 * @param file - The file, as `add_prompt_files` names it.
 * @param workingDirectory - The run's checkout.
 * @returns the text
 */
function promptFileText(file: string, workingDirectory: string): string | undefined {
  const found = [join(workingDirectory, file), join(homedir(), file)].find((path) => existsSync(path))
  return found === undefined ? undefined : readFileSync(found, 'utf8')
}

/**
 * One agent's whole instructions, as j5 assembles them under the interface: the generated
 * instruction (its instruction files, with any line the generator adds), the prompt files found,
 * the environment block, then the j5-craft skill every launch appends.
 * @param agent - The generated agent.
 * @param workingDirectory - The run's checkout.
 * @param now - When the run starts.
 * @returns the text
 */
function agentInstructions(agent: GeneratedTeam['agents'][string], workingDirectory: string, now: Date): string {
  const promptFiles = (agent.add_prompt_files ?? []).flatMap((file) => promptFileText(file, workingDirectory) ?? [])
  return [
    agent.instruction,
    ...promptFiles,
    ...(agent.add_environment_info === true ? [environmentInfo(workingDirectory, now)] : []),
    readFileSync(CRAFT_PROMPT_FILE, 'utf8')
  ].join(INSTRUCTION_SEPARATOR)
}

/**
 * An agent's pre-approved tools: the generated allow list (the team's `permissions.allow` and the
 * approved tools, each a name the model sees or a `prefix*` pattern), cut to what this agent is
 * offered.
 * @param allowed - The generated allow list.
 * @param agent - The converted agent.
 * @returns the names, sorted
 */
function preApprovedFor(allowed: readonly string[], agent: RunAgent): string[] {
  return modelVisibleToolNames(agent)
    .filter((offered) =>
      allowed.some((entry) => (entry.endsWith('*') ? offered.startsWith(entry.slice(0, -1)) : offered === entry))
    )
    .toSorted()
}

/**
 * One generated agent as the interface's agent.
 * @param agentName - The agent.
 * @param generated - The generated team.
 * @param options - The launch's choices.
 * @returns the agent
 * @throws Error for a remote server.
 */
function agentOf(agentName: string, generated: GeneratedTeam, options: TeamRequestOptions): RunAgent {
  const agent = generated.agents[agentName] ?? refuse(agentName, 'not generated')
  const model = generated.models[agent.model] ?? refuse(agentName, `no model '${agent.model}'`)
  const provider = generated.providers[model.provider] ?? refuse(agentName, `no provider '${model.provider}'`)
  const effort = provider.provider_opts?.extra_body.reasoning_effort
  return {
    name: agentName,
    description: agent.description,
    model: {
      id: model.model,
      effort: effort === undefined ? null : effortLevelSchema.parse(effort),
      outputTokens: provider.max_tokens ?? null,
      // A launch's generated file names no window: the harness's own knowledge of the model.
      contextWindow: null
    },
    instructions: agentInstructions(agent, options.workingDirectory, options.now ?? new Date()),
    tools: agent.toolsets.map((toolset) => grantOf(agentName, toolset)),
    delegatesTo: agent.sub_agents ?? [],
    turnLimit: agent.max_iterations === 0 ? null : agent.max_iterations,
    // A launch's generated file names none: the harness's own default.
    loopLimit: null
  }
}

/**
 * The request's `PATH`: the team's `bin/` directories first, as number-5's launcher puts them for
 * docker-agent, so j5's script server finds each helper by its bare name.
 * @param manifest - The team's manifest.
 * @param environment - The launch's variables, whose `PATH` comes next.
 * @returns the `PATH`
 */
function teamPath(manifest: WorkflowManifest, environment: Record<string, string>): string {
  const rest = environment.PATH ?? process.env.PATH ?? ''
  return [...manifest.pathDirectories, ...(rest === '' ? [] : [rest])].join(delimiter)
}

/**
 * Converts a team's declaration and one launch's choices into a run request.
 * @param options - The team, the entry point and the launch's choices.
 * @returns the request, validated against the interface's schema
 * @throws Error for an unknown entry point, a missing model id, or a remote server.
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
    proxyBaseUrl: options.modelEndpoint.baseUrl,
    mcpServerFiles: J5_SERVER_FILES,
    githubServerOrigin: undefined,
    browserMcpUrl: undefined
  })
  const allowed = generated.permissions?.allow ?? []
  const agents = Object.keys(generated.agents).map((agentName) => agentOf(agentName, generated, options))
  const message = fillTemplate(entryPoint.message, {
    [BUILT_IN_REPOSITORY_PLACEHOLDER]: basename(workingDirectory),
    ...options.parameters
  }).trim()
  return runRequestSchema.parse({
    runId: options.runId,
    team: { agents, entryAgent: entryPoint.agent },
    message,
    workingDirectory,
    environment: { ...options.environment, PATH: teamPath(manifest, options.environment) },
    secrets: [],
    modelEndpoint: options.modelEndpoint,
    deadline: options.deadline,
    mode: options.mode,
    preApproved: Object.fromEntries(agents.map((agent) => [agent.name, preApprovedFor(allowed, agent)])),
    telemetry: options.telemetry,
    recordDirectory: options.recordDirectory
  } satisfies RunRequest)
}
