/**
 * Runs one request on the pi-durable adapter in its own process, so a durability case can kill
 * the host mid-run and start another on the same record. Prints each event as a JSON line, then
 * `ENDING <json>`.
 * Usage: bun scripts/host.ts <request.json>
 */

import { readFileSync } from 'node:fs'

import { startRun } from '@viaanix/number-5/packages/harness/src/start-run.ts'

import { createPiDurableHarness } from '../src/adapters/pi-durable/harness.ts'

const requestFile = process.argv[2]
if (requestFile === undefined) {
  throw new Error('usage: bun scripts/host.ts <request.json>')
}
const run = startRun(createPiDurableHarness(), JSON.parse(readFileSync(requestFile, 'utf8')))
for await (const event of run.events) {
  console.log(JSON.stringify(event))
}
console.log(`ENDING ${JSON.stringify(await run.ending)}`)
