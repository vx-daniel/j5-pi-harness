/**
 * A stand-in for j5's own files server (Viaanix/number-5#689, not built yet): docker-agent's
 * read-only filesystem tools, by docker-agent's names, over MCP. Read-only on purpose: the spike
 * runs teams whose agents only read; a write tool would need #689's rules (allow list, refusal
 * texts), which are j5's to decide.
 *
 * Started as `bun files-server.ts <tool> ...` in the run's working directory. J5_FILES_ALLOW is a
 * JSON list of the directories the agent may reach, relative to the working directory (agents.yaml
 * `filesystem.allow`); a path outside every one is refused.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import * as z from 'zod'

import { defineTool, type McpTool } from '@viaanix/number-5/packages/mcp/src/mcp-tool.ts'
import { startStdioServer } from '@viaanix/number-5/packages/mcp/src/stdio-server.ts'

/** The variable naming the directories the agent may reach. */
export const FILES_ALLOW_VARIABLE = 'J5_FILES_ALLOW'

/** Every tool this stand-in has, docker-agent's read-only filesystem tools. */
export const FILES_TOOL_NAMES = [
  'read_file',
  'read_multiple_files',
  'list_directory',
  'directory_tree',
  'search_files_content'
] as const

/** Directories never walked: version control and installed packages. */
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules'])

/** The most a tree or a search lists before it stops and says so. */
const LISTING_LIMIT = 2_000

/** The most matching lines a search returns. */
const MATCH_LIMIT = 200

/** Files larger than this are not searched. */
const SEARCH_FILE_LIMIT = 1_000_000

/**
 * The allowed roots, absolute and resolved through links.
 * @param workingDirectory - The run's working directory.
 * @param environment - The server's environment.
 * @returns the roots
 */
function allowedRoots(workingDirectory: string, environment: NodeJS.ProcessEnv): string[] {
  const listed = z.array(z.string()).parse(JSON.parse(environment[FILES_ALLOW_VARIABLE] ?? '["."]'))
  return listed.map((root) => realpathSync(resolve(workingDirectory, root)))
}

/**
 * A path the agent gave, resolved and checked against the allowed roots.
 * @param path - The path as given, absolute or relative to the working directory.
 * @param workingDirectory - The run's working directory.
 * @param environment - The server's environment.
 * @returns the absolute path
 * @throws Error when the path is outside every allowed directory.
 */
function reach(path: string, workingDirectory: string, environment: NodeJS.ProcessEnv): string {
  const absolute = realpathSync(resolve(workingDirectory, path))
  const roots = allowedRoots(workingDirectory, environment)
  if (!roots.some((root) => absolute === root || absolute.startsWith(`${root}${sep}`))) {
    throw new Error(`${path} is outside the directories this agent may read`)
  }
  return absolute
}

/**
 * Every file under a directory, skipping version control and installed packages.
 * @param directory - Where to start.
 * @param limit - The most to list.
 * @returns the files' absolute paths, and whether the limit cut the list
 */
function walkFiles(directory: string, limit: number): { files: string[]; cut: boolean } {
  const files: string[] = []
  const pending = [directory]
  while (pending.length > 0) {
    const current = pending.pop() as string
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          pending.splice(pending.length, 0, path)
        }
      } else if (entry.isFile()) {
        if (files.length >= limit) {
          return { files, cut: true }
        }
        files.splice(files.length, 0, path)
      }
    }
  }
  return { files, cut: false }
}

/**
 * A directory's tree as indented lines.
 * @param directory - The directory.
 * @param maxDepth - How deep to go.
 * @returns the lines
 */
function treeLines(directory: string, maxDepth: number): string[] {
  const lines: string[] = []
  const visit = (current: string, depth: number): void => {
    const entries = readdirSync(current, { withFileTypes: true })
      .filter((entry) => !SKIPPED_DIRECTORIES.has(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (lines.length >= LISTING_LIMIT) {
        return
      }
      const isDirectory = entry.isDirectory()
      lines.splice(lines.length, 0, `${'  '.repeat(depth)}${entry.name}${isDirectory ? '/' : ''}`)
      if (isDirectory && depth + 1 < maxDepth) {
        visit(join(current, entry.name), depth + 1)
      }
    }
  }
  visit(directory, 0)
  return lines.length >= LISTING_LIMIT ? [...lines, `(stopped at ${LISTING_LIMIT} entries)`] : lines
}

/** The stand-in's tools, by name. */
const FILES_TOOLS: Record<(typeof FILES_TOOL_NAMES)[number], McpTool> = {
  read_file: defineTool({
    description: 'Reads one file and returns its text',
    input: { path: z.string().min(1).meta({ description: 'The file, relative to the working directory' }) },
    readOnly: true,
    run: ({ path }, context) =>
      readFileSync(reach(path, context.workingDirectory, context.environment), 'utf8')
  }),
  read_multiple_files: defineTool({
    description: 'Reads several files and returns each one\'s text under its path',
    input: { paths: z.array(z.string().min(1)).min(1).meta({ description: 'The files' }) },
    readOnly: true,
    run: ({ paths }, context) =>
      paths
        .map((path) => {
          try {
            return `=== ${path}\n${readFileSync(reach(path, context.workingDirectory, context.environment), 'utf8')}`
          } catch (error) {
            return `=== ${path}\nerror: ${error instanceof Error ? error.message : String(error)}`
          }
        })
        .join('\n\n')
  }),
  list_directory: defineTool({
    description: 'Lists one directory\'s entries, a directory ending with /',
    input: { path: z.string().min(1).meta({ description: 'The directory' }) },
    readOnly: true,
    run: ({ path }, context) =>
      readdirSync(reach(path, context.workingDirectory, context.environment), { withFileTypes: true })
        .map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
        .sort()
        .join('\n')
  }),
  directory_tree: defineTool({
    description: 'Lists a directory\'s tree, indented, without .git and node_modules',
    input: {
      path: z.string().min(1).meta({ description: 'The directory' }),
      max_depth: z.int().min(1).optional().meta({ description: 'How many levels to show; 3 when left out' })
    },
    readOnly: true,
    run: ({ path, max_depth: maxDepth }, context) =>
      treeLines(reach(path, context.workingDirectory, context.environment), maxDepth ?? 3).join('\n')
  }),
  search_files_content: defineTool({
    description:
      'Searches the text of every file under a directory and returns each matching line as path:line: text',
    input: {
      path: z.string().min(1).meta({ description: 'The directory to search' }),
      query: z.string().min(1).meta({ description: 'The text, or a regular expression with is_regex' }),
      is_regex: z.boolean().optional().meta({ description: 'Whether query is a regular expression' })
    },
    readOnly: true,
    run: ({ path, query, is_regex: isRegex }, context) => {
      const root = reach(path, context.workingDirectory, context.environment)
      const matches = isRegex === true ? new RegExp(query, 'u') : undefined
      const { files, cut } = statSync(root).isDirectory()
        ? walkFiles(root, LISTING_LIMIT * 10)
        : { files: [root], cut: false }
      const found: string[] = []
      for (const file of files) {
        if (statSync(file).size > SEARCH_FILE_LIMIT) {
          continue
        }
        const lines = readFileSync(file, 'utf8').split('\n')
        for (const [index, line] of lines.entries()) {
          if (matches === undefined ? line.includes(query) : matches.test(line)) {
            found.splice(found.length, 0, `${relative(context.workingDirectory, file)}:${index + 1}: ${line}`)
            if (found.length >= MATCH_LIMIT) {
              return [...found, `(stopped at ${MATCH_LIMIT} matches)`].join('\n')
            }
          }
        }
      }
      const tail = cut ? ['(not every file was searched: too many files)'] : []
      return found.length === 0 ? ['no matches', ...tail].join('\n') : [...found, ...tail].join('\n')
    }
  })
}

if (import.meta.main) {
  await startStdioServer(
    {
      serverName: 'j5-files-stand-in',
      displayName: 'j5 files stand-in',
      toolNames: FILES_TOOL_NAMES,
      tools: FILES_TOOLS
    },
    { readsCheckout: true, everyToolWhenNoneNamed: false }
  )
}
