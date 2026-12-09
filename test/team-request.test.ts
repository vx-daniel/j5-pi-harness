import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PACKAGE_ROOT } from '@viaanix/number-5/packages/core/src/package-root.ts'
import { SERVER_THREAD_LIMITS } from '@viaanix/number-5/packages/core/src/server-threads.ts'
import type { RunRequest, ToolGrant } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { loadManifest, MANIFEST_FILE_NAME } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'
import { J5_SERVER_FILES } from '@viaanix/number-5/packages/teams/src/team-generator.ts'

import { buildTeamRunRequest, type TeamRequestOptions } from '../src/team/team-request.ts'

const teamManifest = (team: string) => loadManifest(join(PACKAGE_ROOT, 'workflows', team, MANIFEST_FILE_NAME))

const options = (overrides: Partial<TeamRequestOptions> = {}): TeamRequestOptions => ({
  manifest: teamManifest('closure-audit'),
  entryPoint: 'audit',
  parameters: { since: 'week', output: 'report' },
  workingDirectory: process.cwd(),
  agentModelIds: { auditor: 'model-a', checker: 'model-c' },
  modelEndpoint: { baseUrl: 'http://127.0.0.1:4141/v1', tokenVariable: 'PI_SWITCHBOARD_AUTH_TOKEN' },
  mode: 'unattended',
  approvedTools: [],
  environment: { J5_CLOSURE_AUDIT_DRY_RUN: '1' },
  runId: 'run-1',
  deadline: null,
  telemetry: null,
  recordDirectory: null,
  now: new Date('2026-12-01T00:00:00Z'),
  ...overrides
})

const agentOf = (request: RunRequest, name: string) => {
  const agent = request.team.agents.find((candidate) => candidate.name === name)
  if (agent === undefined) {
    throw new Error(`no agent ${name}`)
  }
  return agent
}

const serverGrant = (grants: ToolGrant[], name: string) =>
  grants.find((grant): grant is ToolGrant & { kind: 'server' } => grant.kind === 'server' && grant.name === name)

describe('closure-audit as a run request', () => {
  test('the entry agent, the filled message, delegation and caps come from the declaration', async () => {
    const request = await buildTeamRunRequest(options())
    expect(request.team.entryAgent).toBe('auditor')
    expect(request.message).toBe(
      'Audit the issues closed and the pull requests merged in the last week in the current repository, then publish the findings with output "report". Follow your instructions.'
    )
    expect(agentOf(request, 'auditor')).toMatchObject({ delegatesTo: ['checker'], turnLimit: 140 })
    expect(agentOf(request, 'checker')).toMatchObject({ delegatesTo: [], turnLimit: 40 })
  })

  test('each agent runs its own model id at its role effort, the override winning', async () => {
    const request = await buildTeamRunRequest(options())
    expect(agentOf(request, 'auditor').model).toMatchObject({ id: 'model-a', effort: 'medium' })
    expect(agentOf(request, 'checker').model).toMatchObject({ id: 'model-c', effort: 'high' })
  })

  test("files, script, git and github are j5's own servers, as number-5's generator writes them", async () => {
    const request = await buildTeamRunRequest(options())
    const checker = agentOf(request, 'checker').tools
    expect(serverGrant(checker, 'files')?.connection).toMatchObject({
      program: 'bun',
      arguments: [J5_SERVER_FILES.files, 'read', 'read_many', 'list', 'tree', 'search'],
      environment: { J5_FILES_ROOTS: '["."]', ...SERVER_THREAD_LIMITS }
    })
    const script = serverGrant(checker, 'script')
    expect(script).toMatchObject({ tools: ['closure_audit_item'], prefix: false })
    expect(script?.connection).toMatchObject({ arguments: [J5_SERVER_FILES.script] })
    expect(serverGrant(checker, 'git')?.tools).toEqual(['status', 'log', 'branches', 'search_history', 'show', 'show_file', 'blame', 'diff'])
    expect(serverGrant(agentOf(request, 'auditor').tools, 'github')?.tools).toEqual(['publish_closure_audit'])
  })

  test('permissions.allow becomes each agent\'s offered names, script tools bare; the publish is not pre-approved', async () => {
    const request = await buildTeamRunRequest(options())
    expect(request.preApproved.auditor).toEqual(['closure_audit_list'])
    expect(request.preApproved.checker).toEqual([
      'closure_audit_item',
      'files_list',
      'files_read',
      'files_read_many',
      'files_search',
      'files_tree',
      'git_blame',
      'git_branches',
      'git_diff',
      'git_log',
      'git_search_history',
      'git_show',
      'git_show_file',
      'git_status'
    ])
  })

  test('an approved tool, by name or pattern, is pre-approved only for the agent that has it', async () => {
    const request = await buildTeamRunRequest(options({ approvedTools: ['github_publish_*', 'transfer_task'] }))
    expect(request.preApproved.auditor).toEqual(['closure_audit_list', 'github_publish_closure_audit', 'transfer_task'])
    expect(request.preApproved.checker).not.toContain('github_publish_closure_audit')
    expect(request.preApproved.checker).not.toContain('transfer_task')
  })

  test('instructions carry the instruction file, the environment block only where declared, then j5-craft', async () => {
    const request = await buildTeamRunRequest(options())
    const checker = agentOf(request, 'checker').instructions
    expect(checker).toContain(`Working directory: ${process.cwd()}`)
    expect(checker).toContain("Today's date: 2026-12-01")
    expect(checker.indexOf('closure_audit_item')).toBeLessThan(checker.indexOf('<env>'))
    expect(checker.indexOf('<env>')).toBeLessThan(checker.lastIndexOf('j5-craft'))
  })

  test('a missing model id and an unknown entry point are refused', async () => {
    await expect(buildTeamRunRequest(options({ agentModelIds: { auditor: 'model-a' } }))).rejects.toThrow('agent checker: no model id')
    await expect(buildTeamRunRequest(options({ entryPoint: 'nope' }))).rejects.toThrow("no entry point 'nope'")
  })
})

/**
 * cleanup-crew as a run request: a team with writes and a shell, which the stand-ins could not
 * convert (Viaanix/number-5#689).
 * @returns the request
 */
async function cleanupCrewRequest(): Promise<RunRequest> {
  const crew = teamManifest('cleanup-crew')
  const agentModelIds = Object.fromEntries(Object.keys(readTeamDeclaration(crew).agents).map((name) => [name, 'm']))
  return await buildTeamRunRequest(
    options({ manifest: crew, entryPoint: 'recover', agentModelIds, parameters: { pr: '1' }, environment: {} })
  )
}

describe('cleanup-crew as a run request', () => {
  test("its root gets j5's files with writes and the shell with the team's deny patterns", async () => {
    const root = agentOf(await cleanupCrewRequest(), 'root').tools
    expect(serverGrant(root, 'files')?.tools).toContain('write')
    const shell = serverGrant(root, 'shell')
    expect(shell?.tools).toEqual(['run'])
    const environment = shell?.connection.transport === 'command' ? shell.connection.environment : {}
    expect(JSON.parse(environment.J5_SHELL_DENY ?? '[]')).toContain('*git push*')
  })

  test('its declared turn caps stay: the interface ends a capped agent\'s own task, not the run', async () => {
    const request = await cleanupCrewRequest()
    expect(request.team.agents.every((agent) => agent.turnLimit !== null)).toBe(true)
  })
})

/**
 * Connects an MCP client to a converted grant's server, as an adapter starts it.
 * @param grant - The server grant.
 * @param cwd - Its working directory.
 * @returns the client
 */
async function connectGrant(
  grant: ToolGrant & { kind: 'server' },
  cwd: string,
  requestEnvironment: Record<string, string> = {}
): Promise<Client> {
  if (grant.connection.transport !== 'command') {
    throw new Error('a command server was expected')
  }
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(
    new StdioClientTransport({
      command: grant.connection.program,
      args: grant.connection.arguments,
      cwd,
      // As the adapter starts it (mcp.ts): this process's PATH and HOME, then the request's
      // variables, then the grant's own.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...requestEnvironment, ...grant.connection.environment }
    })
  )
  return client
}

/**
 * A call's result as its text and whether it failed.
 * @param result - The result.
 * @returns the text and the flag
 */
const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  ({ isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? '' })

describe("the converted grants start j5's servers", () => {
  // Catches a script grant whose server cannot start from what the converter gave it, or that
  // offers its tools under another name than the instructions use.
  test('the script grant offers closure-audit\'s tool by its own name', async () => {
    const script = serverGrant(agentOf(await buildTeamRunRequest(options()), 'checker').tools, 'script')
    if (script === undefined) {
      throw new Error('no script grant')
    }
    const client = await connectGrant(script, mkdtempSync(join(tmpdir(), 'script-')))
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['closure_audit_item'])
    } finally {
      await client.close()
    }
  })

  // Catches a script tool that cannot find its helper: j5's script server runs it by its bare
  // name, so the team's bin/ must come first on the request's PATH (exit 127 otherwise).
  test("a script tool runs the team's helper from the request's PATH", async () => {
    const manifest = teamManifest('issue-team')
    const agentModelIds = Object.fromEntries(Object.keys(readTeamDeclaration(manifest).agents).map((name) => [name, 'm']))
    const request = await buildTeamRunRequest(
      options({ manifest, entryPoint: 'work-issue', agentModelIds, parameters: { issue: '1' }, environment: {} })
    )
    const script = serverGrant(agentOf(request, 'root').tools, 'script')
    if (script === undefined) {
      throw new Error('no script grant')
    }
    const client = await connectGrant(script, mkdtempSync(join(tmpdir(), 'helper-')), request.environment)
    try {
      expect(text(await client.callTool({ name: 'recorded_tests', arguments: {} }))).toMatchObject({
        isError: false,
        text: expect.stringContaining('No test commands are recorded')
      })
    } finally {
      await client.close()
    }
  })

  // Catches the team's deny patterns not reaching the shell server through the grant.
  test('the shell grant refuses git push with j5\'s text', async () => {
    const shell = serverGrant(agentOf(await cleanupCrewRequest(), 'root').tools, 'shell')
    if (shell === undefined) {
      throw new Error('no shell grant')
    }
    const client = await connectGrant(shell, mkdtempSync(join(tmpdir(), 'shell-')))
    try {
      expect(text(await client.callTool({ name: 'run', arguments: { cmd: 'echo J5-RAN && git push' } }))).toMatchObject({
        isError: true,
        text: expect.stringContaining('j5 refused this command, and nothing ran')
      })
    } finally {
      await client.close()
    }
  })
})
