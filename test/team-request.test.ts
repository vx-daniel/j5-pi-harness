import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PACKAGE_ROOT } from '@viaanix/number-5/packages/core/src/package-root.ts'
import type { RunRequest, ToolGrant } from '@viaanix/number-5/packages/harness/src/run-request.ts'
import { loadManifest, MANIFEST_FILE_NAME } from '@viaanix/number-5/packages/teams/src/manifest.ts'
import { readTeamDeclaration } from '@viaanix/number-5/packages/teams/src/team-declaration.ts'

import { buildTeamRunRequest, STAND_IN_SERVER_FILES, type TeamRequestOptions } from '../src/team/team-request.ts'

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

  test('filesystem and script tools become stand-in servers; git and github j5\'s own', async () => {
    const request = await buildTeamRunRequest(options())
    const checker = agentOf(request, 'checker').tools
    expect(serverGrant(checker, 'files')?.connection).toMatchObject({
      program: 'bun',
      arguments: [STAND_IN_SERVER_FILES.files, 'read_file', 'read_multiple_files', 'list_directory', 'directory_tree', 'search_files_content'],
      environment: { J5_FILES_ALLOW: '["."]' }
    })
    const script = serverGrant(checker, 'script')
    expect(script?.tools).toEqual(['closure_audit_item'])
    const scriptConnection = script?.connection
    const scriptEnvironment = scriptConnection?.transport === 'command' ? scriptConnection.environment : {}
    expect(JSON.parse(scriptEnvironment.J5_SCRIPT_TOOLS ?? '{}')).toMatchObject({
      closure_audit_item: { cmd: 'closure-audit-item', required: ['number'] }
    })
    expect(serverGrant(checker, 'git')?.tools).toEqual(['status', 'log', 'branches', 'search_history', 'show', 'show_file', 'blame', 'diff'])
    expect(serverGrant(agentOf(request, 'auditor').tools, 'github')?.tools).toEqual(['publish_closure_audit'])
  })

  test('permissions.allow becomes model-visible names per agent; the publish is not pre-approved', async () => {
    const request = await buildTeamRunRequest(options())
    expect(request.preApproved.auditor).toEqual(['script_closure_audit_list'])
    expect(request.preApproved.checker).toEqual([
      'files_directory_tree',
      'files_list_directory',
      'files_read_file',
      'files_read_multiple_files',
      'files_search_files_content',
      'git_blame',
      'git_branches',
      'git_diff',
      'git_log',
      'git_search_history',
      'git_show',
      'git_show_file',
      'git_status',
      'script_closure_audit_item'
    ])
  })

  test('an approved tool, by docker-agent name or pattern, is pre-approved only for the agent that has it', async () => {
    const request = await buildTeamRunRequest(options({ approvedTools: ['github_publish_*', 'transfer_task'] }))
    expect(request.preApproved.auditor).toEqual(['github_publish_closure_audit', 'script_closure_audit_list', 'transfer_task'])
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

  test('a missing model id, an unknown entry point and a tool without a stand-in (cleanup-crew) are refused', async () => {
    await expect(buildTeamRunRequest(options({ agentModelIds: { auditor: 'model-a' } }))).rejects.toThrow('agent checker: no model id')
    await expect(buildTeamRunRequest(options({ entryPoint: 'nope' }))).rejects.toThrow("no entry point 'nope'")
    const crew = teamManifest('cleanup-crew')
    const agentModelIds = Object.fromEntries(Object.keys(readTeamDeclaration(crew).agents).map((name) => [name, 'm']))
    await expect(
      buildTeamRunRequest(options({ manifest: crew, entryPoint: Object.keys(crew.entrypoints)[0] as string, agentModelIds, parameters: {} }))
    ).rejects.toThrow(/cannot be granted/)
  })
})

/**
 * Connects an MCP client to a stand-in server.
 * @param file - The server's entry file.
 * @param tools - The tools to offer.
 * @param cwd - Its working directory.
 * @param env - Its extra variables.
 * @returns the client
 */
async function connect(file: string, tools: string[], cwd: string, env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(
    new StdioClientTransport({ command: 'bun', args: [file, ...tools], cwd, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } })
  )
  return client
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  ({ isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? '' })

describe('stand-in servers', () => {
  test('files: reads inside the allowed directory, refuses a path outside it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'files-'))
    mkdirSync(join(root, 'inside'))
    writeFileSync(join(root, 'inside', 'a.txt'), 'alpha\nbeta needle\n')
    writeFileSync(join(root, 'secret.txt'), 'nope')
    const client = await connect(STAND_IN_SERVER_FILES.files, ['read_file', 'search_files_content'], root, { J5_FILES_ALLOW: '["inside"]' })
    try {
      expect(text(await client.callTool({ name: 'read_file', arguments: { path: 'inside/a.txt' } }))).toEqual({ isError: false, text: 'alpha\nbeta needle\n' })
      expect(text(await client.callTool({ name: 'read_file', arguments: { path: 'inside/../secret.txt' } }))).toMatchObject({ isError: true })
      expect(text(await client.callTool({ name: 'search_files_content', arguments: { path: 'inside', query: 'needle' } }))).toEqual({
        isError: false,
        text: 'inside/a.txt:2: beta needle'
      })
    } finally {
      await client.close()
    }
  })

  test('script: runs the command from the PATH directories with each argument as a variable; a failure is an error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'script-'))
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'say-since'), '#!/bin/sh\n[ "$since" = fail ] && { echo broke >&2; exit 3; }\necho "since=$since in $(pwd)"\n')
    chmodSync(join(bin, 'say-since'), 0o755)
    const tools = { say: { cmd: 'say-since', description: 'Says since', args: { since: { type: 'string', description: 'when' } }, required: ['since'] } }
    const client = await connect(STAND_IN_SERVER_FILES.script, ['say'], root, { J5_SCRIPT_TOOLS: JSON.stringify(tools), J5_SCRIPT_PATH: JSON.stringify([bin]) })
    try {
      expect(text(await client.callTool({ name: 'say', arguments: { since: 'week' } }))).toEqual({ isError: false, text: `since=week in ${root}\n` })
      expect(text(await client.callTool({ name: 'say', arguments: { since: 'fail' } }))).toEqual({ isError: true, text: 'say-since exited with 3\nbroke' })
    } finally {
      await client.close()
    }
  })
})
