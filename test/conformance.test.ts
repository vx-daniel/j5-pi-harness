// number-5's harness conformance suite on the pi-durable adapter: every case that takes seconds.
// The 31-minute call runs with `bun run conformance long-call --slow`.

import { expect, test } from 'bun:test'

import { CONFORMANCE_CASES } from '@viaanix/number-5/packages/harness/src/conformance/cases.ts'
import { runConformanceCase } from '@viaanix/number-5/packages/harness/src/conformance/run-case.ts'

import { createPiDurableHarness } from '../src/adapters/pi-durable/harness.ts'

for (const conformanceCase of CONFORMANCE_CASES.filter((item) => !item.slow)) {
  test(`${conformanceCase.id} [${conformanceCase.rules.join(', ')}]`, async () => {
    const result = await runConformanceCase(createPiDurableHarness(), conformanceCase)
    expect(result.problems).toEqual([])
  }, 90_000)
}
