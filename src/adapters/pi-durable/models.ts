/**
 * The run's one model endpoint as a pi-ai provider: OpenAI-compatible chat completions at the
 * request's base URL, its key read from the variable the request names, one catalog entry per
 * model id the team's agents use. j5 chose the models; this only makes them callable.
 */

import { envApiKeyAuth, type Model } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { createModels, createProvider, type MutableModels } from '@earendil-works/pi-ai/models'

import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'

/** The provider id every agent's model reference names. */
export const PROVIDER_ID = 'j5'

/** The context window of a model whose agents' request names none. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000

/**
 * A Models collection holding only the run's endpoint and its agents' model ids. The endpoint is
 * OpenAI-compatible whatever the model behind it, so nothing is detected from the URL: the system
 * message keeps the `system` role, and an effort is sent as `reasoning_effort`, as docker-agent's
 * adapter sends it (workaround `da-claude-needs-explicit-reasoning` in number-5).
 * @param request - The run request.
 * @param contextWindowTokens - The window of a model whose agents name none.
 * @returns the collection
 */
export function modelsForRun(request: RunRequest, contextWindowTokens: number): MutableModels {
  const { baseUrl, tokenVariable } = request.modelEndpoint
  const ids = [...new Set(request.team.agents.map((agent) => agent.model.id))]
  const catalog: Model<'openai-completions'>[] = ids.map((id) => {
    const agents = request.team.agents.filter((agent) => agent.model.id === id)
    return {
      id,
      name: id,
      api: 'openai-completions',
      provider: PROVIDER_ID,
      baseUrl,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Without it pi-ai drops the agent's thinking level, and with it the effort.
      reasoning: agents.some((agent) => agent.model.effort !== null),
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: true, thinkingFormat: 'openai' },
      // One entry per model id: agents on it that name different windows compact at the smallest.
      contextWindow: Math.min(
        ...agents.map((agent) => agent.model.contextWindow ?? contextWindowTokens)
      ),
      // Not the cap on the wire: the harness sets each agent's own per request (#11). pi-ai reads
      // this as the model's output ceiling, so no agent's cap may be above it.
      maxTokens: Math.max(16_384, ...agents.flatMap((agent) => (agent.model.outputTokens === null ? [] : [agent.model.outputTokens])))
    }
  })
  const models = createModels()
  models.setProvider(
    createProvider({
      id: PROVIDER_ID,
      baseUrl,
      auth: { apiKey: envApiKeyAuth('j5 model endpoint', [tokenVariable]) },
      models: catalog,
      api: openAICompletionsApi()
    })
  )
  return models
}
