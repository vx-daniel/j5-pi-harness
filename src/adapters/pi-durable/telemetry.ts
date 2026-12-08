/**
 * The run's telemetry: pi-telemetry's `TelemetryContext`, which pi-durable and pi-ai record their
 * spans and metrics through, implemented on OpenTelemetry's SDK and exported as OTLP over HTTP to
 * where the run request says (`telemetry`: endpoint, headers, resource attributes).
 *
 * pi-telemetry ships the contract and no exporter. The contract (its README, "Adapter Contract")
 * is checked by its own conformance suite in `test/telemetry-adapter.test.ts`: callbacks admitted
 * once and synchronously, results and rejections kept, the last explicit status winning, calls
 * after settlement inert (a settled span starts no children), links copied, and W3C
 * `traceparent` carriers for propagation.
 *
 * On top of pi's own names, the adapter writes OpenTelemetry's GenAI conventions (`genai.ts`), as
 * docker-agent's `--otel` does: each `pi.ai.request` span becomes a client `chat <model>` span with
 * `gen_ai.*` usage, finish reason and agent, and the `gen_ai.client.*` metrics; each tool call's
 * phase becomes `execute_tool <tool>`. With content capture on, the hooks hand it each request's
 * messages, its answer and each tool call's arguments and result; a chat span whose answer
 * arrives after pi-ai settled it is ended at its own end time once the answer is on it.
 *
 * Unlike docker-agent's `--otel`, which loses the last batch (number-5's gotchas, "`--otel` loses
 * the last batch of a run's trace"), the run flushes before its ending resolves, bounded so an
 * unreachable collector never holds the run.
 */

import {
  type AttributeValue as OtelAttributeValue,
  type Attributes,
  type Context as OtelContext,
  type Histogram,
  type HrTime,
  type Link,
  ROOT_CONTEXT,
  type Span as OtelSpan,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace
} from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { type MetricReader, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type {
  SpanAttributes,
  SpanLink,
  SpanOptions,
  SpanStatus,
  TelemetryCarrier,
  TelemetryContext,
  TelemetryMetrics,
  TelemetryPropagation,
  TelemetrySpan
} from '@earendil-works/pi-telemetry'

import type { RunRequest } from '@viaanix/number-5/packages/harness/src/run-request.ts'

import {
  contentText,
  finishReason,
  GENAI,
  METRICS,
  OPERATION,
  PI_FIRST_CHUNK_EVENT,
  PI_REQUEST_SPAN,
  PROVIDER_NAME,
  structuredInput,
  structuredOutput,
  TOKEN_TYPES
} from './genai.ts'

/** The attribute a span's error name is kept in: OpenTelemetry's status holds a message only. */
export const ERROR_TYPE_ATTRIBUTE = 'error.type'

/** The span attribute naming the j5 agent whose model request or tool call a phase span is. */
export const AGENT_ATTRIBUTE = 'j5.agent'

/** The resource attribute naming the run, beside those the request gives. */
export const RUN_ATTRIBUTE = 'j5.run'

/** The service name, unless the request's resource attributes give one. */
const SERVICE_NAME = 'j5-pi-durable'

/** The instrumentation scope of every span and instrument. */
const SCOPE = 'j5-pi-harness'

/**
 * How long one export may take, which also bounds the final flush: an unreachable or silent
 * collector costs the run's ending this long, once per signal, in parallel.
 */
const EXPORT_LIMIT_MILLISECONDS = 4000

/** A W3C `traceparent`: version, trace id, span id, flags. */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u

/** A run's telemetry: the context to record through, and its final flush. */
export interface RunTelemetry {
  context: TelemetryContext
  /** Exports what is left and closes the exporters, within a bounded time; never rejects. */
  shutdown(): Promise<void>
}

/** Where the SDK sends what it records: injected by tests, OTLP for a run. */
export interface TelemetrySinks {
  resource: Attributes
  spanProcessor: SpanProcessor
  metricReader?: MetricReader
  /** Whether message content goes on the GenAI spans. */
  captureContent: boolean
}

/**
 * Copies pi-telemetry attributes to OpenTelemetry's, dropping undefined and copying arrays, so a
 * caller's later change does not reach a recorded value.
 * @param attributes - The attributes.
 * @returns the copy
 */
function copyAttributes(attributes: SpanAttributes | undefined): Attributes {
  const copied: Attributes = {}
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value !== undefined) {
      copied[name] = (Array.isArray(value) ? [...value] : value) as OtelAttributeValue
    }
  }
  return copied
}

/**
 * The span context a pi-telemetry context stands for, if it is one of this adapter's.
 * @param context - Any context.
 * @returns the span context, or undefined for a root, a no-op or another adapter's context
 */
function spanContextOf(context: TelemetryContext): SpanContext | undefined {
  return context instanceof OtelTelemetryContext ? trace.getSpanContext(context.otelContext) : undefined
}

/**
 * Links as OpenTelemetry takes them, leaving out targets that are not spans of this adapter.
 * @param links - The links.
 * @returns the links
 */
function otelLinks(links: readonly SpanLink[] | undefined): Link[] {
  return (links ?? []).flatMap((link) => {
    const target = spanContextOf(link.context)
    return target === undefined ? [] : [{ context: target, attributes: copyAttributes(link.attributes) }]
  })
}

/** The GenAI metric instruments. */
interface GenAiInstruments {
  duration: Histogram
  timeToFirstChunk: Histogram
  tokens: Histogram
}

/** The capabilities every context of one adapter shares. */
interface Shared {
  tracer: Tracer
  metrics: TelemetryMetrics
  propagation: TelemetryPropagation
  genai: GenAiInstruments
  captureContent: boolean
}

/** What a span stands for in the GenAI view. */
type GenAiRole = 'chat' | 'tool' | 'other'

/**
 * A number attribute, or zero.
 * @param attributes - The attributes.
 * @param name - The name.
 * @returns the number
 */
function numberOf(attributes: Attributes, name: string): number {
  const value = attributes[name]
  return typeof value === 'number' ? value : 0
}

/** A context: the root, an extracted parent, or (as `OtelTelemetrySpan`) a span. */
class OtelTelemetryContext implements TelemetryContext {
  readonly metrics: TelemetryMetrics
  readonly propagation: TelemetryPropagation

  constructor(
    readonly otelContext: OtelContext,
    protected readonly shared: Shared
  ) {
    this.metrics = shared.metrics
    this.propagation = shared.propagation
  }

  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    const parent = this instanceof OtelTelemetrySpan ? this : undefined
    const attributes = copyAttributes(options.attributes)
    let name = options.name
    let role: GenAiRole = 'other'
    if (options.name === PI_REQUEST_SPAN) {
      role = 'chat'
      const model = typeof attributes['model'] === 'string' ? attributes['model'] : ''
      name = `${OPERATION.chat} ${model}`.trim()
      Object.assign(attributes, {
        [GENAI.operation]: OPERATION.chat,
        [GENAI.provider]: PROVIDER_NAME,
        [GENAI.requestModel]: model
      })
    } else if (attributes['task.name'] === 'pi.tool' && attributes['phase'] === 'call') {
      // pi-durable sets the tool's name and call id after the phase starts; `setAttributes` names the span then.
      role = 'tool'
      name = OPERATION.executeTool
      Object.assign(attributes, { [GENAI.operation]: OPERATION.executeTool, [GENAI.toolType]: 'function' })
    }
    const agent = parent?.agent
    if (role !== 'other' && agent !== undefined) {
      attributes[GENAI.agent] = agent
    }
    const span = this.shared.tracer.startSpan(
      name,
      { kind: role === 'chat' ? SpanKind.CLIENT : SpanKind.INTERNAL, attributes, links: otelLinks(options.links) },
      this.otelContext
    )
    const recorded = new OtelTelemetrySpan(span, trace.setSpan(this.otelContext, span), this.shared, {
      parent,
      role,
      attributes
    })
    if (role === 'chat' && parent !== undefined) {
      parent.adoptChat(recorded)
    }
    return recorded.run(callback)
  }
}

/** A span's place: its parent, its GenAI role, what it was started with. */
interface Placement {
  parent: OtelTelemetrySpan | undefined
  role: GenAiRole
  attributes: Attributes
}

/** A span: recording until its callback settles, inert after. */
class OtelTelemetrySpan extends OtelTelemetryContext implements TelemetrySpan {
  private settled = false
  /** The last explicit status, applied when the span settles: OpenTelemetry cannot take an attribute back. */
  private explicit: SpanStatus | undefined
  /** Every attribute it holds: what it started with and what was set since. */
  private readonly attributes: Attributes
  private readonly startedAt = performance.now()
  private firstChunkAt: number | undefined
  /** The j5 agent it works for: its own `j5.agent`, else its parent's. */
  agent: string | undefined
  /** A chat span: its answer, once the hook gives it; its end time, once pi-ai settles it. */
  private output: AssistantMessage | undefined
  private endTime: HrTime | undefined
  private ended = false
  /** A phase span: the messages its next model request sends, and its chat spans not ended yet. */
  private pendingInput: readonly Message[] | undefined
  private readonly openChats: OtelTelemetrySpan[] = []

  constructor(
    private readonly span: OtelSpan,
    otelContext: OtelContext,
    shared: Shared,
    private readonly placement: Placement
  ) {
    super(otelContext, shared)
    this.attributes = { ...placement.attributes }
    this.agent = placement.parent?.agent
  }

  /**
   * Runs the callback with this span, settling it when the callback's value or promise settles.
   * @param callback - The work.
   * @returns its result, or its rejection
   */
  async run<T>(callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    try {
      const result = await callback(this)
      this.settle(this.explicit ?? { status: 'ok' })
      return result
    } catch (error) {
      this.settle(
        this.explicit ?? {
          status: 'error',
          ...(error instanceof Error ? { error: { name: error.name, message: error.message } } : {})
        }
      )
      throw error
    }
  }

  /**
   * Settles the span with its status: an error's name in `error.type`, its message in the status.
   * A chat span records its GenAI usage and metrics here and, waiting for its answer, may end later.
   * @param status - The status it ended with.
   */
  private settle(status: SpanStatus): void {
    if (this.settled) {
      return
    }
    this.settled = true
    const errorType = status.status === 'error' ? (status.error?.name ?? 'error') : undefined
    if (status.status === 'ok') {
      this.span.setStatus({ code: SpanStatusCode.OK })
    } else {
      if (status.error !== undefined) {
        this.span.setAttribute(ERROR_TYPE_ATTRIBUTE, status.error.name)
      }
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        ...(status.error === undefined ? {} : { message: status.error.message })
      })
    }
    if (this.placement.role === 'chat') {
      this.recordChat(errorType)
      this.endTime = hrNow()
      // With content on, the answer may still be on its way from the hook; the parent's settling ends it at the latest.
      if (this.shared.captureContent && this.output === undefined && this.placement.parent?.settled === false) {
        return
      }
    }
    for (const chat of this.openChats.splice(0)) {
      chat.end()
    }
    this.end()
  }

  /** Ends the OpenTelemetry span once, at its own settling time when that came earlier. */
  private end(): void {
    if (this.ended) {
      return
    }
    this.ended = true
    this.span.end(this.endTime)
  }

  /**
   * The chat span's GenAI attributes from pi-ai's own, and its metrics.
   * @param errorType - The error's name, when the call failed.
   */
  private recordChat(errorType: string | undefined): void {
    const input = numberOf(this.attributes, 'usage.input')
    const output = numberOf(this.attributes, 'usage.output')
    const cacheRead = numberOf(this.attributes, 'usage.cache_read')
    const cacheCreation = numberOf(this.attributes, 'usage.cache_write')
    const stop = this.attributes['stop']
    this.span.setAttributes({
      // The conventions' input tokens are the whole prompt; pi-ai's leave the cached part out.
      [GENAI.inputTokens]: input + cacheRead + cacheCreation,
      [GENAI.outputTokens]: output,
      [GENAI.cacheReadTokens]: cacheRead,
      [GENAI.cacheCreationTokens]: cacheCreation,
      ...(typeof stop === 'string' ? { [GENAI.finishReasons]: [finishReason(stop)] } : {}),
      ...(typeof this.attributes['response.id'] === 'string' ? { [GENAI.responseId]: this.attributes['response.id'] } : {}),
      ...(this.firstChunkAt === undefined ? {} : { [GENAI.timeToFirstChunk]: (this.firstChunkAt - this.startedAt) / 1000 })
    })
    const common: Attributes = {
      [GENAI.operation]: OPERATION.chat,
      [GENAI.provider]: PROVIDER_NAME,
      [GENAI.requestModel]: this.attributes[GENAI.requestModel] ?? '',
      ...(this.agent === undefined ? {} : { [GENAI.agent]: this.agent })
    }
    const { genai } = this.shared
    genai.duration.record((performance.now() - this.startedAt) / 1000, {
      ...common,
      ...(errorType === undefined ? {} : { [ERROR_TYPE_ATTRIBUTE]: errorType })
    })
    if (this.firstChunkAt !== undefined) {
      genai.timeToFirstChunk.record((this.firstChunkAt - this.startedAt) / 1000, common)
    }
    for (const [type, value] of [
      [TOKEN_TYPES.input, input],
      [TOKEN_TYPES.output, output],
      [TOKEN_TYPES.cacheRead, cacheRead],
      [TOKEN_TYPES.cacheCreation, cacheCreation]
    ] as const) {
      if (value > 0) {
        genai.tokens.record(value, { ...common, [GENAI.tokenType]: type })
      }
    }
  }

  /**
   * A phase span takes a chat span it parents: the messages handed to it are the chat's input.
   * @param chat - The chat span, just started.
   */
  adoptChat(chat: OtelTelemetrySpan): void {
    this.openChats.splice(this.openChats.length, 0, chat)
    if (this.shared.captureContent && this.pendingInput !== undefined) {
      const { system, input } = structuredInput(this.pendingInput)
      chat.span.setAttributes({
        ...(system.length > 0 ? { [GENAI.systemInstructions]: contentText(system) } : {}),
        [GENAI.inputMessages]: contentText(input)
      })
    }
  }

  /**
   * The messages this phase's model request sends, for its chat span's content.
   * @param messages - The messages.
   */
  recordInput(messages: readonly Message[]): void {
    this.pendingInput = messages
  }

  /**
   * The answer to this phase's model request: on its chat span, which then ends.
   * @param message - The answer.
   */
  recordOutput(message: AssistantMessage): void {
    const chat = this.openChats.at(-1)
    if (chat === undefined || chat.ended) {
      return
    }
    chat.output = message
    if (this.shared.captureContent) {
      chat.span.setAttribute(GENAI.outputMessages, contentText(structuredOutput(message)))
    }
    if (chat.settled) {
      chat.end()
    }
  }

  /**
   * A tool call's arguments and result, on this phase's `execute_tool` span.
   * @param argumentsValue - What the model called it with.
   * @param result - What it returned to the model.
   */
  recordToolContent(argumentsValue: unknown, result: unknown): void {
    if (this.shared.captureContent && !this.settled) {
      this.span.setAttributes({ [GENAI.toolArguments]: contentText(argumentsValue), [GENAI.toolResult]: contentText(result) })
    }
  }

  override startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    if (!this.settled) {
      return super.startSpan(options, callback)
    }
    // A settled span starts nothing: the callback still runs, once, with an inert span.
    const inert = new OtelTelemetrySpan(this.span, this.otelContext, this.shared, this.placement)
    inert.settled = true
    inert.ended = true
    return inert.run(callback)
  }

  addLink(link: SpanLink): void {
    const target = spanContextOf(link.context)
    if (!this.settled && target !== undefined) {
      this.span.addLink({ context: target, attributes: copyAttributes(link.attributes) })
    }
  }

  addEvent(name: string, attributes?: SpanAttributes): void {
    if (this.settled) {
      return
    }
    if (name === PI_FIRST_CHUNK_EVENT && this.firstChunkAt === undefined) {
      this.firstChunkAt = performance.now()
    }
    this.span.addEvent(name, copyAttributes(attributes))
  }

  setAttributes(attributes: SpanAttributes): void {
    if (this.settled) {
      return
    }
    const copied = copyAttributes(attributes)
    Object.assign(this.attributes, copied)
    const agent = copied[AGENT_ATTRIBUTE]
    if (typeof agent === 'string') {
      this.agent = agent
      if (this.placement.role !== 'other') {
        copied[GENAI.agent] = agent
      }
    }
    if (this.placement.role === 'tool') {
      const tool = copied['tool.name']
      if (typeof tool === 'string') {
        this.span.updateName(`${OPERATION.executeTool} ${tool}`)
        copied[GENAI.toolName] = tool
      }
      if (typeof copied['tool.call_id'] === 'string') {
        copied[GENAI.toolCallId] = copied['tool.call_id']
      }
    }
    this.span.setAttributes(copied)
  }

  setStatus(status: SpanStatus): void {
    if (!this.settled) {
      this.explicit = status
    }
  }
}

/**
 * Now, as OpenTelemetry's time.
 * @returns seconds and nanoseconds since the epoch
 */
function hrNow(): HrTime {
  const milliseconds = performance.timeOrigin + performance.now()
  return [Math.floor(milliseconds / 1000), Math.round((milliseconds % 1000) * 1e6)]
}

/**
 * The adapter's own span behind a context a hook was given, if it is one.
 * @param context - The hook's `context.telemetry`.
 * @returns the span, or undefined for a no-op context
 */
function ownSpan(context: TelemetryContext): OtelTelemetrySpan | undefined {
  return context instanceof OtelTelemetrySpan ? context : undefined
}

/**
 * Hands a model request's messages to the GenAI view, for its chat span's input content.
 * @param phase - The request phase's span (`context.telemetry` in `beforeRequest`).
 * @param messages - What the request sends.
 */
export function recordChatInput(phase: TelemetryContext, messages: readonly Message[]): void {
  ownSpan(phase)?.recordInput(messages)
}

/**
 * Hands a model request's answer to the GenAI view, for its chat span's output content.
 * @param phase - The request phase's span (`context.telemetry` in `afterResponse`).
 * @param message - The answer.
 */
export function recordChatOutput(phase: TelemetryContext, message: AssistantMessage): void {
  ownSpan(phase)?.recordOutput(message)
}

/**
 * Hands a tool call's arguments and result to the GenAI view.
 * @param toolPhase - The call's phase span (`context.telemetry` in `afterTool`).
 * @param argumentsValue - The call's arguments.
 * @param result - Its result for the model.
 */
export function recordToolContent(toolPhase: TelemetryContext, argumentsValue: unknown, result: unknown): void {
  ownSpan(toolPhase)?.recordToolContent(argumentsValue, result)
}

/**
 * Metrics on OpenTelemetry instruments, one per name.
 * @param provider - The meter provider.
 * @returns the metrics capability
 */
function createMetrics(provider: MeterProvider): TelemetryMetrics {
  const meter = provider.getMeter(SCOPE)
  const instruments = new Map<string, unknown>()
  const once = <I>(key: string, make: () => I): I => {
    const known = instruments.get(key) as I | undefined
    if (known !== undefined) {
      return known
    }
    const made = make()
    instruments.set(key, made)
    return made
  }
  return {
    counter: (name, options) => {
      const instrument = once(`counter:${name}`, () => meter.createCounter(name, { ...options }))
      return { add: (value, attributes) => instrument.add(value, copyAttributes(attributes)) }
    },
    upDownCounter: (name, options) => {
      const instrument = once(`upDownCounter:${name}`, () => meter.createUpDownCounter(name, { ...options }))
      return { add: (value, attributes) => instrument.add(value, copyAttributes(attributes)) }
    },
    histogram: (name, options) => {
      const instrument = once(`histogram:${name}`, () =>
        meter.createHistogram(name, {
          ...(options?.description === undefined ? {} : { description: options.description }),
          ...(options?.unit === undefined ? {} : { unit: options.unit }),
          ...(options?.boundaries === undefined ? {} : { advice: { explicitBucketBoundaries: [...options.boundaries] } })
        })
      )
      return { record: (value, attributes) => instrument.record(value, copyAttributes(attributes)) }
    }
  }
}

/**
 * The GenAI instruments, with the conventions' units and buckets.
 * @param provider - The meter provider.
 * @returns the instruments
 */
function createGenAiInstruments(provider: MeterProvider): GenAiInstruments {
  const meter = provider.getMeter(SCOPE)
  const histogram = (definition: (typeof METRICS)[keyof typeof METRICS]): Histogram =>
    meter.createHistogram(definition.name, {
      unit: definition.unit,
      description: definition.description,
      advice: { explicitBucketBoundaries: [...definition.boundaries] }
    })
  return {
    duration: histogram(METRICS.duration),
    timeToFirstChunk: histogram(METRICS.timeToFirstChunk),
    tokens: histogram(METRICS.tokens)
  }
}

/**
 * Propagation as W3C `traceparent` carriers.
 * @param shared - The adapter's capabilities, completed once this returns.
 * @returns the propagation capability
 */
function createPropagation(shared: () => Shared): TelemetryPropagation {
  return {
    inject: (context) => {
      const span = spanContextOf(context)
      if (span === undefined || !trace.isSpanContextValid(span)) {
        return undefined
      }
      return { traceparent: `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}` }
    },
    extract: (carrier: TelemetryCarrier | undefined) => {
      const match = TRACEPARENT.exec(carrier?.['traceparent'] ?? '')
      if (match === null) {
        return new OtelTelemetryContext(ROOT_CONTEXT, shared())
      }
      const [, traceId = '', spanId = '', flags = '00'] = match
      const parent: SpanContext = { traceId, spanId, traceFlags: Number.parseInt(flags, 16), isRemote: true }
      return trace.isSpanContextValid(parent)
        ? new OtelTelemetryContext(trace.setSpanContext(ROOT_CONTEXT, parent), shared())
        : new OtelTelemetryContext(ROOT_CONTEXT, shared())
    }
  }
}

/**
 * A run's telemetry over the given sinks.
 * @param sinks - The resource, where spans and metrics go, and whether content is captured.
 * @returns the telemetry
 */
export function createRunTelemetry(sinks: TelemetrySinks): RunTelemetry {
  const resource = resourceFromAttributes({ 'service.name': SERVICE_NAME, ...sinks.resource })
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [sinks.spanProcessor] })
  const meterProvider = new MeterProvider({ resource, readers: sinks.metricReader === undefined ? [] : [sinks.metricReader] })
  const shared: Shared = {
    tracer: tracerProvider.getTracer(SCOPE),
    metrics: createMetrics(meterProvider),
    propagation: createPropagation(() => shared),
    genai: createGenAiInstruments(meterProvider),
    captureContent: sinks.captureContent
  }
  const context = new OtelTelemetryContext(ROOT_CONTEXT, shared)
  return {
    context,
    shutdown: async () => {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()])
    }
  }
}

/**
 * The request's telemetry as OTLP over HTTP (JSON): traces and metrics under the request's
 * endpoint, each header written out or read from the run's secrets by name.
 * @param telemetry - The request's `telemetry`.
 * @param runId - The run's id, kept as the resource's `j5.run`.
 * @param captureContent - Whether message content goes on the GenAI spans.
 * @returns the run's telemetry
 */
export function telemetryForRequest(
  telemetry: NonNullable<RunRequest['telemetry']>,
  runId: string,
  captureContent: boolean
): RunTelemetry {
  const headers = Object.fromEntries(
    Object.entries(telemetry.headers).map(([name, value]) => [
      name,
      typeof value === 'string' ? value : `${value.prefix}${process.env[value.fromSecret] ?? ''}`
    ])
  )
  const base = telemetry.endpoint.replace(/\/+$/u, '')
  const options = { headers, timeoutMillis: EXPORT_LIMIT_MILLISECONDS }
  return createRunTelemetry({
    resource: { [RUN_ATTRIBUTE]: runId, ...telemetry.resourceAttributes },
    spanProcessor: new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ ...options, url: `${base}/v1/traces` }) }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ ...options, url: `${base}/v1/metrics` }),
      exportTimeoutMillis: EXPORT_LIMIT_MILLISECONDS
    }),
    captureContent
  })
}
