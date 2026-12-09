/**
 * j5's tool grants as pi-durable tools: each `server` grant is one MCP client (a command over
 * stdio, or a URL), and each granted tool becomes a tool named `<server>_<tool>`, its schema the
 * server's own. pi-durable validates and coerces the arguments against that schema before the call
 * reaches the server.
 *
 * A command server starts under `watchdog.ts`, which ends it, and whatever it started, when the
 * harness process is gone (#6).
 */

import { join } from 'node:path'

import type { Context } from '@earendil-works/chord/context'
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  type McpTransport
} from '@earendil-works/pi-mcp'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'

import type { RunAgent, RunRequest, ToolGrant } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { grantedToolName } from '@viaanix/number-5/packages/harness/src/tool-names.ts'

import { RUN_TAG_VARIABLE } from './process-tag.ts'

/** The watchdog every command server starts under. */
const WATCHDOG_FILE = join(import.meta.dirname, 'watchdog.ts')

/** A server grant. */
type ServerGrant = Extract<ToolGrant, { kind: 'server' }>

/**
 * The longest a call may run, as a timer can hold it: the bound is j5's servers' and the run's
 * deadline, never the client's (the spec's "Tools": a 31-minute call comes back whole).
 */
const NO_CALL_LIMIT_MILLISECONDS = 2_147_483_647

/** How long connecting to a server may take. */
const CONNECT_LIMIT_MILLISECONDS = 30_000

/** Variables a command server always gets from the harness's own environment. */
const BASE_VARIABLES = ['PATH', 'HOME', 'TMPDIR', 'LANG']

/** The open servers of a run: their tools, and how to close every one. */
export interface OpenServers {
  /** Per agent name, the tools its grants give. */
  toolsByAgent: Map<string, ToolRegistration[]>
  /** Closes every client, ending every command server's process. */
  close(): Promise<void>
}

/**
 * Picks variables from this process's environment.
 * @param names - Their names.
 * @returns those that are set
 */
function pick(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name]
      return value === undefined ? [] : [[name, value]]
    })
  )
}

/**
 * The transport for a grant.
 * @param grant - The grant.
 * @param request - The run request, for its directory, environment and secrets.
 * @returns the transport
 */
function transportFor(grant: ServerGrant, request: RunRequest): McpTransport {
  const { connection } = grant
  if (connection.transport === 'command') {
    return new StdioTransport({
      command: process.execPath,
      args: [WATCHDOG_FILE, connection.program, ...connection.arguments],
      cwd: request.workingDirectory,
      inheritEnv: false,
      env: {
        ...pick(BASE_VARIABLES),
        ...pick(request.secrets),
        ...request.environment,
        ...connection.environment,
        [RUN_TAG_VARIABLE]: request.runId
      },
      stderr: 'pipe'
    })
  }
  const headers = Object.fromEntries(
    Object.entries(connection.headers).map(([name, value]) => [
      name,
      typeof value === 'string' ? value : `${value.prefix}${process.env[value.fromSecret] ?? ''}`
    ])
  )
  return new StreamableHttpTransport({ url: connection.url, headers })
}

/**
 * Opens one grant's server and makes its granted tools.
 * @param grant - The grant.
 * @param request - The run request.
 * @returns the client and its tools
 */
async function openGrant(
  grant: ServerGrant,
  request: RunRequest
): Promise<{ client: McpClient; tools: ToolRegistration[] }> {
  const client = new McpClient({
    name: 'j5-pi-durable',
    version: '0.0.0',
    requestTimeoutMs: NO_CALL_LIMIT_MILLISECONDS,
    connectTimeoutMs: CONNECT_LIMIT_MILLISECONDS
  })
  await client.connect(transportFor(grant, request))
  const offered = new Map((await client.listTools()).map((tool) => [tool.name, tool]))
  const tools = grant.tools.map((name) => {
    const tool = offered.get(name)
    if (tool === undefined) {
      throw new Error(`the ${grant.name} server offers no tool '${name}'`)
    }
    return defineTool({
      name: grantedToolName(grant, name),
      description: tool.description ?? name,
      parameters: tool.inputSchema as object,
      execute: async (args, _api, context: Context) => {
        const result = await client.callTool(name, args as Record<string, unknown>, {
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal })
        })
        const output = await toMcpModelContent(grant.name, result)
        return { output, isError: result.isError === true }
      }
    })
  })
  return { client, tools }
}

/**
 * Opens every agent's server grants. A server granted to two agents runs once per agent, each
 * with that agent's tools.
 * @param agents - The team's agents.
 * @param request - The run request.
 * @returns the open servers
 */
export async function openServers(
  agents: readonly RunAgent[],
  request: RunRequest
): Promise<OpenServers> {
  const clients: McpClient[] = []
  const toolsByAgent = new Map<string, ToolRegistration[]>()
  const close = async (): Promise<void> => {
    await Promise.allSettled(clients.map((client) => client.close()))
  }
  try {
    for (const agent of agents) {
      const tools: ToolRegistration[] = []
      for (const grant of agent.tools) {
        if (grant.kind !== 'server') {
          continue
        }
        const opened = await openGrant(grant, request)
        clients.push(opened.client)
        tools.push(...opened.tools)
      }
      toolsByAgent.set(agent.name, tools)
    }
  } catch (error) {
    await close()
    throw error
  }
  return { toolsByAgent, close }
}
