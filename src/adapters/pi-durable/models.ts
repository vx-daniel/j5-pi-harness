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

/**
 * A Models collection holding only the run's endpoint and its agents' model ids.
 * @param request - The run request.
 * @returns the collection
 */
export function modelsForRun(request: RunRequest): MutableModels {
  const { baseUrl, tokenVariable } = request.modelEndpoint
  const ids = [...new Set(request.team.agents.map((agent) => agent.model.id))]
  const catalog: Model<'openai-completions'>[] = ids.map((id) => ({
    id,
    name: id,
    api: 'openai-completions',
    provider: PROVIDER_ID,
    baseUrl,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens:
      request.team.agents.find((agent) => agent.model.id === id)?.model.outputTokens ?? 16_384
  }))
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
