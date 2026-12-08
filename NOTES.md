# j5 pi-durable harness: spike notes

Step 4 of number-5's [harness interface spec](https://github.com/Viaanix/number-5/blob/dev/docs/specs/harness-interface.md): pi-durable behind the same `Harness` contract, judged by the same conformance suite (#688). Exploration, not final code.

## Layout

- `src/adapters/pi-durable/`: the adapter, at the same path it would have in number-5 (`packages/harness/src/adapters/<harness>/`), so it can move there under the vendor gate unchanged.
- `scripts/conformance.ts`: runs number-5's `CONFORMANCE_CASES` through `runConformanceCase` on this adapter. `bun run conformance [id-substring…] [--slow]`, `VERBOSE=1` prints events.
- number-5 is a git dependency pinned to `57e80a0` (dev, after #692). Bun runs its TypeScript from `node_modules`; its `#core/*` imports resolve through its own `package.json`. It has no `exports`, so the deep imports work but are not a published contract.

## How the interface maps

| j5 | pi-durable |
|---|---|
| run | one `Harness` over `MemoryStorage`, closed at the ending |
| entry agent | the root conversation, configured with the agent's extension, model, instructions, `cwd`, `maxTurns` |
| agent's tools | one extension per agent (`agent-<name>`); `settings.extensions: []` so nothing is selected by default |
| server grant | one `pi-mcp` client per agent and server; each granted tool a `defineTool` named `<server>_<tool>`, the server's input schema as `parameters` |
| task list | four in-process tools; state in memory per conversation |
| `transfer_task` | a tool creating a fresh child conversation owned by the call's task (D3), `executionMode: "sequential"` (D6) |
| pre-approval (unattended) | `beforeTool` returns `block`; `afterTool` sees diagnostic code `blocked` and reports `refused` |
| `model-call` | `GenerationTask.afterResponse` |
| `tool-call` | `ToolTask.afterTool` |
| ending | the root submission's settlement: `done` → `answered`; `unanswered` `turn_limit` → `limit`, `model_error` → `failed`/`model`, `aborted` → `stopped`, else `failed`/`harness` |
| stop | `root.abort()`, which aborts owned work bottom-up, then every MCP client closes |
| deadline | a timer calling `stop` |

## Conformance, 2026-12-08

| Group | Result |
|---|---|
| endings, stop mid-call, unattended refusals (6) | 6 pass |
| delegation D1–D10 (8) | 8 pass |
| long call, 31 min (1) | pass (1860.2 s) |
| attended A1–A5 (5) | 0 pass: the person channel is not built |

## Findings

1. **pi-mcp's default request timeout is 30 s.** A j5 shell call that runs a test suite would come back as a timeout. The adapter sets `requestTimeoutMs` to the largest timer value; the bound stays j5's servers' and the run's deadline.
2. **pi-ai's `usage.input` excludes cached tokens.** The scripted model reports 10 prompt tokens, 2 cached; the event carries `input: 8, cachedInput: 2`. Whether j5's `input` means with or without the cached part is not stated in `job-events.ts`; the docker-agent adapter must agree, or per-agent token counts differ by harness.
3. **A sub-agent stopped mid-task never returns from `transfer_task`.** Its `delegation-ended` is reported from the lead call's `afterTool`, which runs after the sub-agent's own abort reports because pi-durable aborts bottom-up; pushing it from the tool's `catch` put it before the sub-agent's last `tool-call`.
4. **A tool call cut off by a stop reports `failed`.** The interface's tool outcomes have no `stopped`; worth deciding whether it should.
5. **`attended: true` is declared but not built.** `startRun` refuses any harness without it, so a partial adapter cannot run the unattended cases without the claim. Declared so, and the attended cases fail honestly.
6. **Not exercised by the suite:** `notice`, `compacted` and `turn-ended` events (none emitted), the deadline, telemetry, effort (passed to `thinkingLevel` unmapped), and durability itself (memory storage; Enso's #863 hazards: a tool's process outliving a killed host, a second opener running work twice).

## Next slices

1. Attended runs through the person channel: A2 a `beforeTool` sleep on a signal answered by `approve`; A1 `say` as a follow-up input; A4 the `turn_limit` settlement turned into a question, `approve` a `continue` (fresh `maxTurns` budget, unlike docker-agent's 10 more); A3 `interrupt` as an abort that keeps the run.
2. SQLite storage at `recordDirectory`, then the #863 cases: kill the host during a shell call, reopen from a second process.
3. j5's file and shell servers (#689) as grants, once they exist; nothing here changes for them.
