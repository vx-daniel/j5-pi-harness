/**
 * A number-5 team declaration as the harness interface's run request (spec step 5's converter,
 * built early to run real teams on a second harness): `workflows/<team>/workflow.yaml`, its
 * `agents.yaml`, `workflows/roles.yaml` and the instruction files, for one entry point.
 *
 * docker-agent's built-in toolsets have no counterpart in the interface: j5 serves them itself
 * (Viaanix/number-5#689, open). Until it does, this converter grants this repository's stand-ins:
 * `files` (read-only, files-server.ts) and `script` (script-server.ts). Their model-visible names
 * are `files_<tool>` and `script_<tool>`, where docker-agent's are the bare tool names the team's
 * instructions use. A shell, a write tool, CodeGraph or the browser is refused.
 *
 * Harness-neutral: it builds a request any adapter takes.
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { CRAFT_PROMPT_FILE, GIT_MCP_SERVER_FILE, GITHUB_MCP_SERVER_FILE } from '@viaanix/number-5/packages/core/src/package-root.ts'
import { effortLevelSchema } from '@viaanix/number-5/packages/core/src/job-effort.ts'
import { runRequestSchema, type RunAgent, type RunRequest, type ToolGrant } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { modelVisibleToolNames } from '@viaanix/number-5/packages/harness/src/tool-names.ts'
import { BUILT_IN_REPOSITORY_PLACEHOLDER, type WorkflowManifest } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration, resolveAgentSettings, type TeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'
import { INSTRUCTION_SEPARATOR, readInstructionTexts } from '@viaanix/number-5/packages/teams/src/team-generator.ts'
import { fillTemplate } from '@viaanix/number-5/packages/teams/src/template.ts'
import { loadToolDefinitions, resolveScriptTools } from '@viaanix/number-5/packages/teams/src/tool-definitions.ts'

import { FILES_ALLOW_VARIABLE, FILES_TOOL_NAMES } from './files-server.ts'
import { SCRIPT_PATH_VARIABLE, SCRIPT_TOOLS_VARIABLE } from './script-server.ts'

/** The stand-in servers' entry files. */
export const STAND_IN_SERVER_FILES = {
  files: join(import.meta.dirname, 'files-server.ts'),
  script: join(import.meta.dirname, 'script-server.ts')
} as const

/** The program every command server here is started with. */
const SERVER_PROGRAM = 'bun'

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
  /**
   * Tools approved on top of the team's `permissions.allow`, by docker-agent's names: a queue
   * run's `approves`, or what the person running the spike approves.
   */
  approvedTools: readonly string[]
  /** Variables every tool process gets, e.g. J5_CLOSURE_AUDIT_DRY_RUN. */
  environment: Record<string, string>
  runId: string
  deadline: string | null
  telemetry: RunRequest['telemetry']
  recordDirectory: string | null
  /** When the run starts, for the environment block; now by default. */
  now?: Date
}

/** One agent's grants, and docker-agent's name for each tool beside the name the model sees. */
interface AgentTools {
  grants: ToolGrant[]
  /** docker-agent's tool name to the model-visible name, for mapping permissions. */
  visibleNames: Map<string, string>
}

/**
 * Refuses a tool the converter cannot grant yet.
 * @param agentName - The agent.
 * @param what - The tool.
 * @param why - What it needs.
 * @throws Error always.
 */
function refuse(agentName: string, what: string, why: string): never {
  throw new Error(`agent ${agentName}: ${what} cannot be granted: ${why}`)
}

/**
 * A command server grant.
 * @param name - The server name, the model-visible prefix.
 * @param tools - The tools offered.
 * @param file - The server's entry file.
 * @param environment - Variables for the server only.
 * @returns the grant
 */
function commandGrant(name: string, tools: string[], file: string, environment: Record<string, string>): ToolGrant {
  return {
    kind: 'server',
    name,
    tools,
    connection: { transport: 'command', program: SERVER_PROGRAM, arguments: [file, ...tools], environment }
  }
}

/**
 * One agent's grants in docker-agent's toolset order: filesystem, shell, todo, script, github, git.
 * @param agentName - The agent.
 * @param declaration - The team's declaration.
 * @param manifest - The team's manifest, for its PATH directories.
 * @param definitions - The team's script tools.
 * @returns the grants and the name map
 * @throws Error for a tool the converter refuses.
 */
function agentTools(
  agentName: string,
  declaration: TeamDeclaration,
  manifest: WorkflowManifest,
  definitions: Awaited<ReturnType<typeof loadToolDefinitions>>
): AgentTools {
  const tools = declaration.agents[agentName]?.tools ?? refuse(agentName, 'its tools', 'no such agent')
  const grants: ToolGrant[] = []
  const visibleNames = new Map<string, string>()
  const add = (grant: ToolGrant & { kind: 'server' }): void => {
    grants.splice(grants.length, 0, grant)
    for (const tool of grant.tools) {
      visibleNames.set(grant.name === 'github' || grant.name === 'git' ? `${grant.name}_${tool}` : tool, `${grant.name}_${tool}`)
    }
  }
  if (tools.filesystem !== undefined) {
    const declared = tools.filesystem.tools
    if (declared === undefined) {
      refuse(agentName, 'filesystem with every tool', 'its write tools need j5\'s files server (Viaanix/number-5#689); list the read tools')
    }
    const writes = declared.filter((tool) => !(FILES_TOOL_NAMES as readonly string[]).includes(tool))
    if (writes.length > 0) {
      refuse(agentName, `filesystem ${writes.join(', ')}`, 'the read-only stand-in has no such tool (Viaanix/number-5#689)')
    }
    add(commandGrant('files', declared, STAND_IN_SERVER_FILES.files, {
      [FILES_ALLOW_VARIABLE]: JSON.stringify(tools.filesystem.allow ?? ['.'])
    }) as ToolGrant & { kind: 'server' })
  }
  if (tools.shell === true) {
    refuse(agentName, 'shell', 'it needs j5\'s shell server (Viaanix/number-5#689)')
  }
  if (tools.todo === true) {
    grants.splice(grants.length, 0, { kind: 'task-list' })
  }
  if (tools.script !== undefined) {
    const scriptTools = resolveScriptTools(agentName, tools.script, definitions)
    add(commandGrant('script', Object.keys(scriptTools), STAND_IN_SERVER_FILES.script, {
      [SCRIPT_TOOLS_VARIABLE]: JSON.stringify(scriptTools),
      [SCRIPT_PATH_VARIABLE]: JSON.stringify(manifest.pathDirectories)
    }) as ToolGrant & { kind: 'server' })
  }
  const servers = [
    ['github', GITHUB_MCP_SERVER_FILE],
    ['git', GIT_MCP_SERVER_FILE]
  ] as const
  for (const [serverName, file] of servers) {
    const serverTools = tools.mcp?.[serverName]
    if (serverTools !== undefined) {
      add(commandGrant(serverName, [...serverTools], file, {}) as ToolGrant & { kind: 'server' })
    }
  }
  if (tools.mcp?.codegraph === true || tools.mcp?.playwright === true) {
    refuse(agentName, 'codegraph or playwright', 'not converted yet')
  }
  return { grants, visibleNames }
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
 * One agent's whole instructions, as j5 assembles them under the interface: its instruction
 * files, the prompt files found in the checkout, the environment block, then the j5-craft skill
 * every launch appends.
 * @param agentName - The agent.
 * @param declaration - The team's declaration.
 * @param instructionTexts - Each instruction file's text, by declared path.
 * @param workingDirectory - The run's checkout.
 * @param now - When the run starts.
 * @returns the text
 */
function agentInstructions(
  agentName: string,
  declaration: TeamDeclaration,
  instructionTexts: Record<string, string>,
  workingDirectory: string,
  now: Date
): string {
  const agent = declaration.agents[agentName] ?? refuse(agentName, 'instructions', 'no such agent')
  const promptFiles = (agent.prompt_files ?? [])
    .map((file) => join(workingDirectory, file))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'))
  return [
    ...agent.instructions.map((path) => instructionTexts[path] ?? refuse(agentName, path, 'not read')),
    ...promptFiles,
    ...(agent.environment_info === true ? [environmentInfo(workingDirectory, now)] : []),
    readFileSync(CRAFT_PROMPT_FILE, 'utf8')
  ].join(INSTRUCTION_SEPARATOR)
}

/**
 * An agent's pre-approved tools: the team's `permissions.allow` and the approved tools, each by
 * docker-agent's name or a `prefix*` pattern, as the names this agent's model sees. A name the
 * agent does not have is left out.
 * @param allowed - docker-agent names and patterns.
 * @param agent - The converted agent.
 * @param visibleNames - docker-agent's name to the model-visible name.
 * @returns the model-visible names, sorted
 */
function preApprovedFor(allowed: readonly string[], agent: RunAgent, visibleNames: Map<string, string>): string[] {
  const offered = modelVisibleToolNames(agent)
  const byDockerAgentName = new Map([...offered.map((name) => [name, name] as const), ...visibleNames])
  const approved = new Set<string>()
  for (const entry of allowed) {
    const matches = entry.endsWith('*')
      ? [...byDockerAgentName.keys()].filter((name) => name.startsWith(entry.slice(0, -1)))
      : [entry]
    for (const name of matches) {
      const visible = byDockerAgentName.get(name)
      if (visible !== undefined && offered.includes(visible)) {
        approved.add(visible)
      }
    }
  }
  return [...approved].toSorted()
}

/**
 * Converts a team's declaration and one launch's choices into a run request.
 * @param options - The team, the entry point and the launch's choices.
 * @returns the request, validated against the interface's schema
 * @throws Error for an unknown entry point, a missing model id or parameter, or a tool the
 *   converter cannot grant.
 */
export async function buildTeamRunRequest(options: TeamRequestOptions): Promise<RunRequest> {
  const { manifest, workingDirectory } = options
  const now = options.now ?? new Date()
  const entryPoint = manifest.entrypoints[options.entryPoint]
  if (entryPoint === undefined) {
    throw new Error(`${manifest.name} has no entry point '${options.entryPoint}' (${Object.keys(manifest.entrypoints).join(', ')})`)
  }
  const declaration = readTeamDeclaration(manifest)
  const instructionTexts = readInstructionTexts(manifest.directory, declaration)
  const definitions = await loadToolDefinitions(manifest.directory)
  const allowed = [...(declaration.permissions?.allow ?? []), ...options.approvedTools]
  const agents: RunAgent[] = []
  const preApproved: Record<string, string[]> = {}
  for (const [agentName, agent] of Object.entries(declaration.agents)) {
    const settings = resolveAgentSettings(declaration, agentName, undefined, manifest.independence)
    const modelId = options.agentModelIds[agentName]
    if (modelId === undefined) {
      throw new Error(`agent ${agentName}: no model id was chosen for its tier ${settings.tier}`)
    }
    const { grants, visibleNames } = agentTools(agentName, declaration, manifest, definitions)
    const converted: RunAgent = {
      name: agentName,
      model: { id: modelId, effort: effortLevelSchema.parse(settings.effort), outputTokens: settings.maxTokens },
      instructions: agentInstructions(agentName, declaration, instructionTexts, workingDirectory, now),
      tools: grants,
      delegatesTo: agent.sub_agents ?? [],
      turnLimit: agent.max_iterations ?? null
    }
    agents.splice(agents.length, 0, converted)
    preApproved[agentName] = preApprovedFor(allowed, converted, visibleNames)
  }
  const message = fillTemplate(entryPoint.message, {
    [BUILT_IN_REPOSITORY_PLACEHOLDER]: basename(workingDirectory),
    ...options.parameters
  }).trim()
  return runRequestSchema.parse({
    runId: options.runId,
    team: { agents, entryAgent: entryPoint.agent },
    message,
    workingDirectory,
    environment: options.environment,
    secrets: [],
    modelEndpoint: options.modelEndpoint,
    deadline: options.deadline,
    mode: options.mode,
    preApproved,
    telemetry: options.telemetry,
    recordDirectory: options.recordDirectory
  } satisfies RunRequest)
}
