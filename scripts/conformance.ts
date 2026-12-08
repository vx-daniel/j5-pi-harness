/**
 * Runs number-5's harness conformance cases on the pi-durable adapter and prints one line per case.
 * Usage: bun scripts/conformance.ts [case-id-substring ...] [--slow]
 * Slow cases (the 31-minute call) run only with --slow.
 */

import { CONFORMANCE_CASES } from '@viaanix/number-5/packages/harness/src/conformance/cases.ts'
import { runConformanceCase } from '@viaanix/number-5/packages/harness/src/conformance/run-case.ts'

import { createPiDurableHarness } from '../src/adapters/pi-durable/harness.ts'

const args = process.argv.slice(2)
const slow = args.includes('--slow')
const filters = args.filter((arg) => arg !== '--slow')
const verbose = process.env.VERBOSE === '1'

const cases = CONFORMANCE_CASES.filter(
  (conformanceCase) =>
    (slow || !conformanceCase.slow) &&
    (filters.length === 0 || filters.some((filter) => conformanceCase.id.includes(filter)))
)

let failed = 0
for (const conformanceCase of cases) {
  const started = Date.now()
  try {
    const result = await runConformanceCase(createPiDurableHarness(), conformanceCase)
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    const mark = result.problems.length === 0 ? 'PASS' : 'FAIL'
    if (result.problems.length > 0) {
      failed += 1
    }
    console.log(`${mark} ${conformanceCase.id} [${result.rules.join(',')}] ${seconds}s`)
    for (const problem of result.problems) {
      console.log(`     - ${problem}`)
    }
    if (verbose) {
      console.log(JSON.stringify({ ending: result.observation.ending, events: result.observation.events }, null, 2))
    }
  } catch (error) {
    failed += 1
    console.log(`ERROR ${conformanceCase.id}: ${String(error)}`)
  }
}
console.log(`${cases.length - failed}/${cases.length} passed`)
process.exit(failed === 0 ? 0 : 1)
