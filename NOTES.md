# j5 pi-durable harness: spike notes

Step 4 of number-5's [harness interface spec](https://github.com/Viaanix/number-5/blob/dev/docs/specs/harness-interface.md): pi-durable behind the same `Harness` contract, judged by the same conformance suite (#688). Exploration, not final code.

## Layout

- `src/adapters/pi-durable/`: the adapter, at the same path it would have in number-5 (`packages/harness/src/adapters/<harness>/`), so it can move there under the vendor gate unchanged.
- `scripts/conformance.ts`: runs number-5's `CONFORMANCE_CASES` through `runConformanceCase` on this adapter. `bun run conformance [id-substring…] [--slow]`, `VERBOSE=1` prints events.
- `scripts/durability.ts` and `scripts/host.ts`: kill-and-resume cases. Each host is its own process on a SQLite record; the scripted model and the probe's state live in the test process, so the checks see across the kill. `bun run durability [id-substring…]`.
- `test/`: `bun test`. `conformance.test.ts` runs every fast case of the suite; `adapter-edges.test.ts` covers what the suite does not reach (effort and cap on the wire, compaction, the deadline, a run that cannot start, a model failure's notice, the task list's events, redaction); `telemetry-adapter.test.ts` runs pi-telemetry's own adapter conformance suite on the OpenTelemetry adapter; `telemetry-export.test.ts` runs a delegation against a capturing OTLP collector.
- number-5 is a git dependency pinned to `d6af085`, the head of Viaanix/number-5#696 (the docker-agent adapter, not merged yet), for its 21st case (`attended-interrupt-while-asked`) and the event helpers it exports (`keepText`). Move the pin to `dev` once #696 merges. Bun runs number-5's TypeScript from `node_modules`; its `#core/*` imports resolve through its own `package.json`. It has no `exports`, so the deep imports work but are not a published contract.

## How the interface maps

| j5 | pi-durable |
|---|---|
| run | one `Harness` over `MemoryStorage` without a `recordDirectory`; with one, `pi-durable.sqlite` there, held by a `lock` file naming the holding process, and a `run-id` file so another run never resumes it |
| resume | starting the same request on a record whose holder is gone: the turn is submitted again under `requestId: turn:<n>` and pi-durable hands back the stored submission, which carries on |
| agent attribution | a `j5.agent` conversation document written in the creating commit, read by the hooks when this process has not seen the conversation yet |
| run's processes | every command server gets `J5_HARNESS_RUN=<runId>`, which its children inherit; the run kills every process carrying it at its end, and before it resumes |
| entry agent | the root conversation, configured with the agent's extension, model, instructions, `cwd`, `maxTurns` |
| agent's tools | one extension per agent (`agent-<name>`); `settings.extensions: []` so nothing is selected by default |
| server grant | one `pi-mcp` client per agent and server; each granted tool a `defineTool` named `<server>_<tool>`, the server's input schema as `parameters` |
| task list | four in-process tools; state in memory per conversation; the `tool-call` hook attaches the list, titles redacted and cut as `job-events.ts` cuts them |
| effort, output cap | `reasoning_effort` and `max_completion_tokens` in the request body; the model is marked reasoning only when an agent on it has an effort, and the system message keeps the `system` role (nothing detected from the URL) |
| `compacted` | a `CompactionTask` `beforeCompact` hook, as docker-agent's `before_compaction`: the agent's context at its last model call, the context window the adapter gave the model, the reason |
| `notice` | an error notice for every failed model call (`stopReason: "error"`), a warning for every pi-durable report; texts redacted (credential shapes, the run's secret values) and cut to the event limit, as are failure endings |
| `telemetry` | `telemetry.ts`: pi-telemetry's `TelemetryContext` on OpenTelemetry's SDK (`@opentelemetry/sdk-trace` 3, `sdk-metrics` 3), handed to pi-durable (`HarnessOptions.telemetry`), so pi-durable's and pi-ai's own spans and metrics are what is exported: OTLP over HTTP as JSON to `<endpoint>/v1/traces` and `/v1/metrics`, headers written out or read from the run's secrets, the request's resource attributes plus `j5.run`. Our hooks set `j5.agent` on each model request's and tool call's phase span. The exporters shut down before the ending resolves, each export bounded at 4 s. `telemetryExport: true` |
| `transfer_task` | a tool creating a fresh child conversation owned by the call's task (D3), `executionMode: "sequential"` (D6), `replay: "safe"`: a rerun finds its child by `scanConversations({ ownerTaskId })` and its submission by `requestId: transfer:<taskId>` |
| pre-approval (unattended) | `beforeTool` returns `block`; `afterTool` sees diagnostic code `blocked` and reports `refused` |
| `model-call` | `GenerationTask.afterResponse` |
| `tool-call` | `ToolTask.afterTool` |
| ending | the root submission's settlement: `done` → `answered`; `unanswered` `turn_limit` → `limit`, `model_error` → `failed`/`model`, `aborted` → `stopped`, else `failed`/`harness` |
| stop | `root.abort()`, which aborts owned work bottom-up, then every MCP client closes |
| deadline | a timer calling `stop` |
| attended turns (A1) | a turn loop on the root: an answer or an interrupt ends a turn (`turn-ended`); `say` submits the next input, `end` ends the run, `answered` when the last turn answered, else `stopped` |
| tool approval (A2) | a `beforeTool` gate that parks the call on the `j5.approval` signal keyed by the call id; `approve` delivers it with `harness.signal()`; a refusal is a `block` carrying the person's reason |
| interrupt (A3) | `root.abort()` while a turn runs; the run goes on, `interrupted` then `turn-ended` |
| more turns (A4) | the `turn_limit` settlement becomes an `approval-asked` about `turns`; yes submits a `continue` on the same conversation, the root's or the sub-agent's; no ends the task or run `limit` |

## Conformance, 2026-12-08

| Group | Result |
|---|---|
| endings, stop mid-call, unattended refusals (6) | 6 pass |
| delegation D1–D10 (8) | 8 pass |
| long call, 31 min (1) | pass (1860.2 s), on the earlier pin |
| attended A1–A5 (6, with `attended-interrupt-while-asked`) | 6 pass |

Beyond the suite, run once as throwaway cases: more turns approved then refused (two questions, then `limit`); a sub-agent's limit refused (its task ends `limit`, the lead answers); a stop while waiting on a silent person, and while a call waits on approval (both end `stopped`, nothing hangs).

`test/adapter-edges.test.ts` (7 tests) was checked the same way as the durability cases: with the model not marked reasoning, no effort reaches the wire; with `run-started` before the start, or without redaction, the failed-start test fails; without the list on the hook's event, without the model-error notice, or with the wrong compaction reason, its test fails.

### Durability (`scripts/durability.ts`)

| Case | Result |
|---|---|
| `kill-mid-call`: SIGKILL the host during a probe wait, resume on a second host | pass: answered; the wait did not run again (the model got pi-durable's `interrupted` result); the lead's model asked twice in all, not three times; nothing of the run left |
| `kill-mid-delegation`: the same during a sub-agent's wait | pass: the helper's model asked twice in all (its task neither restarted nor started twice); the lead's report is the helper's answer; the resumed host's events attribute helper then lead |
| `second-opener`: a second host on a record a live host holds | pass: refused, `failed`/`harness` "held by process N"; the first host runs on; the model not asked |

Each check was shown to bite by a one-line mutation in a scratch copy: without the sweeps a probe outlives the run; without the child lookup, or without its request id, the helper is asked three times; with a fresh turn request id the resumed run starts over; without the lock the second opener asks the model again and the first host dies with a closed MCP connection.

## Findings

1. **pi-mcp's default request timeout is 30 s.** A j5 shell call that runs a test suite would come back as a timeout. The adapter sets `requestTimeoutMs` to the largest timer value; the bound stays j5's servers' and the run's deadline.
2. **pi-ai's `usage.input` excludes cached tokens.** The scripted model reports 10 prompt tokens, 2 cached; the event carries `input: 8, cachedInput: 2`. Whether j5's `input` means with or without the cached part is not stated in `job-events.ts`; the docker-agent adapter must agree, or per-agent token counts differ by harness.
3. **A sub-agent stopped mid-task never returns from `transfer_task`.** Its `delegation-ended` is reported from the lead call's `afterTool`, which runs after the sub-agent's own abort reports because pi-durable aborts bottom-up; pushing it from the tool's `catch` put it before the sub-agent's last `tool-call`.
4. **A tool call cut off by a stop reports `failed`.** The interface's tool outcomes have no `stopped`; worth deciding whether it should.
5. **A4's "more turns" is a fresh full budget.** pi-durable's `continue` starts the turn count at 0, so a yes gives the agent `turnLimit` more turns; docker-agent's gives 10. The spec says neither; one of them is a deviation until it does.
6. **A tool question survives a restart; a turns question does not.** The tool gate is a durable park on a signal. The turns question is asked after the run or task settled, held as an in-memory promise; a durable version would park the turn loop (or the `transfer_task` call) on a signal too.
7. **`turn-ended` is emitted for the entry agent only,** at each of its answers or interrupts, in both modes; a sub-agent's task ending is `delegation-ended`.
8. **Not exercised by the suite:** pi-durable reports as notices (emitted, never forced). The deadline, effort, compaction, notices for model errors, the task list and telemetry now have adapter tests.
9. **Enso #863's first hazard reproduces: a killed host leaves its tool's process running.** In both kill cases one probe server was still alive 500 ms after the SIGKILL, holding its 600 s wait. Closing its stdin does not end a server busy in a call. The run tag finds it; a resumed run kills it before it starts, and every run kills what carries its tag at its end. A host killed and never resumed still leaves it: the tag only helps whoever sweeps next (the pool's container removal, today).
10. **The second hazard reproduces without the lock: a second opener runs the work again.** It asked the model for a turn the first host was still running, and the first host died. pi-durable's SQLite storage has no cross-process locking, as its README says; the lock file closes it for one machine. A process id reused after a crash reads as alive and refuses, which is the safe side.
11. **Resuming is not in the interface.** Capabilities say j5 does not use it, and no request field says "resume". Here a request that names an existing record resumes it, which a pool retry with the same `runId` and record directory would do too. If j5 wants it, the spec needs the rule (and docker-agent a story for it); if not, a record found at start should be refused rather than resumed.
12. **What resume does not cover yet:** a turns question (A4) or a person's later messages in an attended run, which live in memory; a `continue` has no request id in pi-durable, so a resume during "more turns" submits a new one; the task list (in memory).
13. **An agent's effort was dropped without a word.** With the model entry `reasoning: false`, pi-ai sends no `reasoning_effort` whatever the thinking level. Fixed; a test pins the wire. docker-agent's adapter sends the same field through `provider_opts.extra_body`; its cap goes as docker-agent's `max_tokens`, this one's as `max_completion_tokens`, and whether j5's model proxy treats the two alike is unmeasured.
14. **The request carries no context window, so each harness compacts at its own threshold.** pi-durable compacts at `contextWindow - reserveTokens`, from the model entry the adapter makes (200,000 tokens by default, an adapter option); docker-agent reads its own model catalogue. The same team compacts at different points per harness unless the request says the window.
15. **A compaction's summary call is not a `model-call`.** It runs as a `CompactionTask`, which has no response hook, so its tokens are missing from the agent's counts. docker-agent's adapter (number-5 #696) does not report compaction at all yet (number-5 #699).
16. **One model id with two caps keeps the first.** The catalog has one entry per model id, so two agents on one id with different `outputTokens` both get the first agent's cap. Effort is per agent and unaffected.
17. **`run-started` comes with the entry agent's first turn.** A run that cannot start (an unusable record directory, a server that fails to start) reports only `run-ended`, as docker-agent's adapter does.
18. **What telemetry exports is pi's own, not GenAI's.** One `pi.ai.request` span per model call (model, stop reason, tokens, cost, a first-chunk event), a `pi.durable.phase` span per generation phase and tool call, and the `pi.ai.*` and `pi.durable.*` metrics; names follow pi's schemas (`AI_TELEMETRY_SCHEMA`, `DURABLE_TELEMETRY_SCHEMA`), not OpenTelemetry's GenAI conventions that docker-agent's `--otel` and Langfuse use. No prompt or result text: pi records ids only.
19. **A delegated task is its own trace.** pi-durable starts a new root trace for every submission, linked to the submitting call's span, so a run with one delegation is two traces joined by a link, with `j5.run` on both resources.
20. **The last batch arrives.** `telemetry-export.test.ts` reads the collector right after the ending and finds all four model requests' spans; without the shutdown before the ending, it fails (mutation-checked). A collector that never answers costs the ending one export's timeout (4 s, measured ~5 s for the run), not more; a 15 s timeout fails that test.
21. **OTLP is sent as JSON, not protobuf.** Collectors take both over HTTP; whether j5's worker relay (`/j5/otlp`) forwards a JSON body as it forwards docker-agent's is unmeasured.
22. **No logs signal.** pi emits spans and metrics only; the interface's "traces and logs" has no log record to send. j5's worker sends its own and the job's logs (number-5 #613).

### Telemetry tests (`test/telemetry-*.test.ts`)

pi-telemetry's adapter conformance suite (14 cases: capabilities, links, propagation across fresh adapters, callback lifecycle, explicit status, recording, inert calls after settlement, parentage) passes on the adapter; its two metrics cases are skipped, since OpenTelemetry aggregates and the suite reads a measurement log. Mutation-checked: a settled span that still starts children, an explicit status ignored, and another carrier format each fail it; a dropped header prefix, a missing agent attribute and a missing final flush each fail the export test.

## Next slices

1. Decide finding 11 in the spec before building more on resume.
2. Telemetry step 3, once decided: GenAI names (or `pi.*` panels in j5-ops), content spans, one trace per job or linked traces.
3. j5's file and shell servers (#689) as grants, once they exist; their command processes inherit the run tag.
