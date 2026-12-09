/**
 * A stand-in for j5's own script server (Viaanix/number-5#689, not built yet): one agent's script
 * tools over MCP, each running the team's command the way docker-agent's script toolset runs it
 * today: the command found on the team's PATH directories, in the run's working directory, with
 * each argument in a variable of its name (the helpers read them with readToolArgument).
 *
 * Started as `bun script-server.ts <tool> ...`. J5_SCRIPT_TOOLS holds the agent's tools in the
 * shape number-5's resolveScriptTools gives (command, description, arguments, required);
 * J5_SCRIPT_PATH, a JSON list of directories put before PATH (the team's bin/).
 */

import { delimiter } from 'node:path'

import * as z from 'zod'

import type { McpTool } from '@viaanix/number-5/packages/mcp/src/mcp-tool.ts'
import { startStdioServer } from '@viaanix/number-5/packages/mcp/src/stdio-server.ts'
import type { GeneratedScriptTools } from '@viaanix/number-5/packages/teams/src/tool-definitions.ts'

/** The variable holding the agent's script tools as JSON. */
export const SCRIPT_TOOLS_VARIABLE = 'J5_SCRIPT_TOOLS'

/** The variable holding the directories put before PATH, as a JSON list. */
export const SCRIPT_PATH_VARIABLE = 'J5_SCRIPT_PATH'

/** Each script argument type's schema. */
const ARGUMENT_SCHEMAS = {
  string: () => z.string(),
  integer: () => z.int(),
  number: () => z.number(),
  boolean: () => z.boolean()
} as const

/**
 * One script tool as an MCP tool.
 * @param tool - The tool as resolveScriptTools gives it.
 * @param pathDirectories - Directories put before PATH.
 * @returns the MCP tool
 */
function scriptTool(tool: GeneratedScriptTools[string], pathDirectories: readonly string[]): McpTool {
  const required = new Set(tool.required ?? [])
  const shape = Object.fromEntries(
    Object.entries(tool.args ?? {}).map(([name, argument]) => {
      const schema = ARGUMENT_SCHEMAS[argument.type]().meta({ description: argument.description })
      return [name, required.has(name) ? schema : schema.optional()]
    })
  )
  const input = z.strictObject(shape)
  return {
    description: tool.description,
    input,
    readOnly: false,
    run: async (rawInput, context) => {
      const values = input.parse(rawInput) as Record<string, string | number | boolean | undefined>
      const argumentVariables = Object.fromEntries(
        Object.entries(values).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)]]))
      )
      const child = Bun.spawn([tool.cmd], {
        cwd: context.workingDirectory,
        env: {
          ...context.environment,
          PATH: [...pathDirectories, context.environment.PATH ?? ''].join(delimiter),
          ...argumentVariables
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited
      ])
      if (exitCode !== 0) {
        throw new Error(`${tool.cmd} exited with ${exitCode}\n${stderr}${stdout}`.trimEnd())
      }
      return stdout
    }
  }
}

if (import.meta.main) {
  const tools = JSON.parse(process.env[SCRIPT_TOOLS_VARIABLE] ?? '{}') as GeneratedScriptTools
  const pathDirectories = z.array(z.string()).parse(JSON.parse(process.env[SCRIPT_PATH_VARIABLE] ?? '[]'))
  const toolNames = Object.keys(tools)
  await startStdioServer(
    {
      serverName: 'j5-script-stand-in',
      displayName: 'j5 script stand-in',
      toolNames,
      tools: Object.fromEntries(toolNames.map((name) => [name, scriptTool(tools[name] as GeneratedScriptTools[string], pathDirectories)]))
    },
    { readsCheckout: true, everyToolWhenNoneNamed: false }
  )
}
