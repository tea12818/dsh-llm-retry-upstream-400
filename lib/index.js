/**
 * Retry a failed model request after transient upstream failures, with a
 * per-failure-shape wait and an optional network reachability gate.
 *
 * The plugin is one listener in the agent loop's `agent/request-error`
 * waterfall. `@deepseek-ai/dsh-llm-retry` only covers the codes a provider
 * lists in `retryPolicy.retryableCodes`; every other terminal failure ends the
 * turn. This listener covers the shapes that retry policy either classifies as
 * permanent (an upstream gateway answering `400` with its own outage) or that
 * deserve a much longer, shape-specific wait than exponential backoff gives:
 *
 *   upstream-400     `400: {"message":"Upstream error (request id: ...)"}`
 *                    → wait `delayMs` (default 5000ms), retry.
 *   concurrency-limit the provider's own parallel-request ceiling: "concurrency
 *                    limit exceeded", "too many concurrent requests", "并发数已达上限"
 *                    → wait 60000ms, retry. The ceiling is usually freed within
 *                      seconds, so a minute is enough while staying far below
 *                      the upstream-400 / server-error waits.
 *   idle-timeout     `pi-ai stream idle timeout after 300000ms`
 *                    → wait 10000ms, retry.
 *   request-timeout  `Request timed out` / `request timeout`
 *                    → wait 60000ms, then probe network reachability; retry
 *                      only when the probe succeeds.
 *   server-error     HTTP 5xx (500, 502, 503, 504, ...) from the provider
 *                    → wait 120000ms, retry.
 *
 * Rules are evaluated in the order above (concurrency before idle, so a
 * "concurrency limit" text never falls through to a neighbouring rule); the
 * first matching rule wins. Every failure no rule claims, and every failure
 * whose retry budget is exhausted or whose network probe fails, is delegated to
 * the next listener unchanged, so the pre-existing error path still owns the
 * outcome.
 *
 * No model-visible content is produced: no prompt fragment, no tool, no session
 * event. Retries stay invisible to the model and keep the request prefix
 * reusable.
 *
 * @module dsh-llm-retry-upstream-400
 */

import net from 'node:net'
import dns from 'node:dns/promises'
import { execFile } from 'node:child_process'

/** Plugin display name used by the Cordis loader. */
export const name = 'llm-retry-upstream-400'

/** No mandatory services: the plugin only observes an agent event and logs. */
export const inject = []

/** Largest delay accepted, matching Node's timer ceiling. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/** Bounds for the in-memory retry ledger, so a long-lived process cannot leak. */
const LEDGER_LIMIT = 512

/** Log prefix shared by every message this plugin emits. */
const PREFIX = 'llm-retry-upstream-400'

/** Rule ids: used as log labels and as retry-ledger key prefixes. */
export const RULE = Object.freeze({
  concurrencyLimit: 'concurrency-limit',
  idleTimeout: 'idle-timeout',
  requestTimeout: 'request-timeout',
  serverError: 'server-error',
  upstream400: 'upstream-400',
})

/** Default message patterns, one per shape-specific rule. */
const PATTERNS = Object.freeze({
  upstream400: String.raw`upstream\s+error\s*\(\s*request\s*id`,
  idleTimeout: String.raw`idle[\s_-]*time[\s_-]*out`,
  requestTimeout: String.raw`request[\s_-]*tim(?:e|ed)?[\s_-]*out`,
  // The provider's own concurrency ceiling. Gateways word this several ways:
  // "concurrency limit exceeded", "too many concurrent requests", "maximum
  // concurrent requests reached", "并发数已达上限". `concurren…` plus a limit
  // word nearby covers the English forms; explicit phrases cover the rest.
  concurrencyLimit: String.raw`concurren(?:cy|t)(?:[\s_-]+[a-z]+){0,3}?[\s_-]+(?:limit|cap|ceiling|quota|exceed(?:ed|s)?|reach(?:ed|es)?|full|too\s+many)|(?:too\s+many|excessive)\s+(?:concurrent|parallel|simultaneous)|(?:max|maximum|limit\s+of)\s+(?:allowed\s+|supported\s+)?(?:concurrent|parallel|simultaneous)|(?:concurrent|parallel)\s+(?:request|requests|connection|connections|call|calls)\s+(?:limit|exceed(?:ed|s)?|reach(?:ed|es)?|full)|并发(?:数|请求数|连接数|任务数|量)?[^。；;,\n]{0,24}?(?:上限|超限|已满|过多|满额|超过|达到)|(?:超出|超过|达到)并发(?:上限|限制)?`,
})

/** Failure codes pi-ai / the harness report for a timeout or a transport stall. */
const TIMEOUT_CODES = Object.freeze(['TIMEOUT', 'TRANSPORT', 'PI_AI_ERROR'])

/**
 * Failure codes a concurrency ceiling typically travels on: OpenAI-compatible
 * gateways answer with 429 (`RATE_LIMIT`), an overloaded queue with a server
 * failure. The default list is empty because the rule keys off the wording.
 */
const LIMIT_CODES = Object.freeze([])

/** Statuses a concurrency ceiling typically travels on (never matched unless configured). */
const LIMIT_STATUSES = Object.freeze([])

/**
 * Longest provider-supplied wait this plugin honours on its own (10 minutes).
 *
 * A provider that says "retry after 900" is authoritative about its own
 * recovery, but an absurd or malicious header must not park a turn for hours: beyond
 * this the failure is delegated instead of waited out.
 */
const MAX_PROVIDER_RETRY_AFTER_MS = 600_000

/** Wait chosen for one failure: the provider's own hint, else the rule delay. */
function resolveDelayMs(rule, failure) {
  const hint = failure?.providerRetryAfterMs
  if (!Number.isFinite(hint) || hint <= 0) return rule.delayMs
  if (hint > MAX_PROVIDER_RETRY_AFTER_MS) return undefined
  return Math.max(rule.delayMs, hint)
}

/** Defaults tuned per failure shape. */
const DEFAULTS = Object.freeze({
  enabled: true,
  prepend: true,
  delayMs: 5000,
  maxRetries: 12,
  statuses: Object.freeze([400]),
  codes: Object.freeze(['INVALID_REQUEST']),
  matchPattern: PATTERNS.upstream400,
  concurrencyLimit: Object.freeze({
    enabled: true,
    delayMs: 60_000,
    maxRetries: 8,
    statuses: LIMIT_STATUSES,
    codes: LIMIT_CODES,
    matchPattern: PATTERNS.concurrencyLimit,
  }),
  idleTimeout: Object.freeze({
    enabled: true,
    delayMs: 10_000,
    maxRetries: 12,
    codes: TIMEOUT_CODES,
    matchPattern: PATTERNS.idleTimeout,
  }),
  requestTimeout: Object.freeze({
    enabled: true,
    delayMs: 60_000,
    maxRetries: 10,
    codes: TIMEOUT_CODES,
    matchPattern: PATTERNS.requestTimeout,
    probe: true,
  }),
  serverError: Object.freeze({
    enabled: true,
    delayMs: 120_000,
    maxRetries: 6,
    codes: Object.freeze(['SERVER']),
    minStatus: 500,
    maxStatus: 599,
  }),
  networkProbe: Object.freeze({
    method: 'auto',
    timeoutMs: 3000,
    tcpTargets: Object.freeze(['api.deepseek.com:443', '1.1.1.1:443', '223.5.5.5:443']),
    pingTargets: Object.freeze(['1.1.1.1', '223.5.5.5', '8.8.8.8']),
    dnsHosts: Object.freeze(['www.baidu.com']),
  }),
})

/** Keys accepted in the plugin config; anything else is a typo worth failing on. */
const CONFIG_KEYS = new Set([
  'enabled',
  'prepend',
  'delayMs',
  'maxRetries',
  'statuses',
  'codes',
  'matchPattern',
  'concurrencyLimit',
  'idleTimeout',
  'requestTimeout',
  'serverError',
  'networkProbe',
])

/** Keys accepted inside each nested rule object. */
const RULE_KEYS = Object.freeze({
  concurrencyLimit: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'statuses', 'matchPattern']),
  idleTimeout: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'matchPattern']),
  requestTimeout: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'matchPattern', 'probe']),
  serverError: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'minStatus', 'maxStatus']),
})

/** Keys accepted inside `networkProbe`. */
const PROBE_KEYS = new Set(['method', 'timeoutMs', 'tcpTargets', 'pingTargets', 'dnsHosts'])

/** Probe strategies accepted by `networkProbe.method`. */
const PROBE_METHODS = new Set(['auto', 'tcp', 'ping', 'dns'])

/** Sentinel returned by an abortable probe step. */
const ABORTED = Symbol('aborted')

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

function readBoolean(value, fallback, path) {
  const out = value ?? fallback
  if (typeof out !== 'boolean') throw new Error(`${PREFIX}: "${path}" must be a boolean`)
  return out
}

function readDelay(value, fallback, path) {
  const out = value ?? fallback
  if (!Number.isFinite(out) || out < 0 || out > MAX_TIMER_DELAY_MS) {
    throw new Error(`${PREFIX}: "${path}" must be a finite number between 0 and ${MAX_TIMER_DELAY_MS}`)
  }
  return out
}

function readRetries(value, fallback, path) {
  const out = value ?? fallback
  if (!Number.isSafeInteger(out) || out < 0) {
    throw new Error(`${PREFIX}: "${path}" must be a non-negative safe integer`)
  }
  return out
}

function readStatus(value, fallback, path) {
  const out = value ?? fallback
  if (!Number.isInteger(out) || out < 100 || out > 599) {
    throw new Error(`${PREFIX}: "${path}" must be an HTTP status code (100-599)`)
  }
  return out
}

function readStatuses(value, fallback, path) {
  const list = value ?? [...fallback]
  if (!Array.isArray(list)) throw new Error(`${PREFIX}: "${path}" must be an array of HTTP status codes`)
  for (const status of list) {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error(`${PREFIX}: "${path}" must contain only HTTP status codes (100-599)`)
    }
  }
  return Object.freeze([...list])
}

function readCodes(value, fallback, path) {
  const list = value ?? [...fallback]
  if (!Array.isArray(list)) throw new Error(`${PREFIX}: "${path}" must be an array of failure codes`)
  for (const code of list) {
    if (typeof code !== 'string' || code.length === 0) {
      throw new Error(`${PREFIX}: "${path}" must contain only non-empty strings`)
    }
  }
  return Object.freeze([...list])
}

function readPattern(value, fallback, path) {
  const source = value ?? fallback
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error(`${PREFIX}: "${path}" must be a non-empty regular expression source`)
  }
  try {
    return Object.freeze({ source, matcher: new RegExp(source, 'i') })
  } catch (error) {
    throw new Error(`${PREFIX}: "${path}" is not a valid regular expression: ${error.message}`)
  }
}

function readSection(value, path, allowed) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${PREFIX}: "${path}" must be an object`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${PREFIX}: unknown key "${path}.${key}"`)
  }
  return value
}

function readStringList(value, fallback, path) {
  const list = value ?? [...fallback]
  if (!Array.isArray(list)) throw new Error(`${PREFIX}: "${path}" must be an array of strings`)
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new Error(`${PREFIX}: "${path}" must contain only non-empty strings`)
    }
  }
  return Object.freeze([...list])
}

/* ------------------------------------------------------------------ */
/* Config normalization                                                */
/* ------------------------------------------------------------------ */

/**
 * Validate, default, and freeze one plugin configuration.
 *
 * Flat keys tune the `upstream-400` rule (the plugin's original contract);
 * nested keys tune the shape-specific rules and the network probe.
 *
 * @param raw - the config object supplied by the profile patch (`undefined` when omitted).
 * @returns an immutable normalized config.
 * @throws when a key is unknown or a value is outside its documented domain.
 */
export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${PREFIX}: config must be an object`)
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`${PREFIX}: unknown key "${key}"`)
  }

  const enabled = readBoolean(raw.enabled, DEFAULTS.enabled, 'enabled')
  const prepend = readBoolean(raw.prepend, DEFAULTS.prepend, 'prepend')

  // ---- upstream-400 rule (flat keys, original contract) ----
  const delayMs = readDelay(raw.delayMs, DEFAULTS.delayMs, 'delayMs')
  const maxRetries = readRetries(raw.maxRetries, DEFAULTS.maxRetries, 'maxRetries')
  const statuses = readStatuses(raw.statuses, DEFAULTS.statuses, 'statuses')
  const codes = readCodes(raw.codes, DEFAULTS.codes, 'codes')
  const pattern = readPattern(raw.matchPattern, DEFAULTS.matchPattern, 'matchPattern')

  // ---- concurrency-limit rule (provider's own parallel-request ceiling) ----
  const concurrencyRaw = readSection(raw.concurrencyLimit, 'concurrencyLimit', RULE_KEYS.concurrencyLimit)
  const concurrency = {
    enabled: readBoolean(concurrencyRaw.enabled, DEFAULTS.concurrencyLimit.enabled, 'concurrencyLimit.enabled'),
    delayMs: readDelay(concurrencyRaw.delayMs, DEFAULTS.concurrencyLimit.delayMs, 'concurrencyLimit.delayMs'),
    maxRetries: readRetries(
      concurrencyRaw.maxRetries,
      DEFAULTS.concurrencyLimit.maxRetries,
      'concurrencyLimit.maxRetries',
    ),
    statuses: readStatuses(concurrencyRaw.statuses, DEFAULTS.concurrencyLimit.statuses, 'concurrencyLimit.statuses'),
    codes: readCodes(concurrencyRaw.codes, DEFAULTS.concurrencyLimit.codes, 'concurrencyLimit.codes'),
    pattern: readPattern(
      concurrencyRaw.matchPattern,
      DEFAULTS.concurrencyLimit.matchPattern,
      'concurrencyLimit.matchPattern',
    ),
    probe: false,
  }

  // ---- idle-timeout rule ----
  const idleRaw = readSection(raw.idleTimeout, 'idleTimeout', RULE_KEYS.idleTimeout)
  const idle = {
    enabled: readBoolean(idleRaw.enabled, DEFAULTS.idleTimeout.enabled, 'idleTimeout.enabled'),
    delayMs: readDelay(idleRaw.delayMs, DEFAULTS.idleTimeout.delayMs, 'idleTimeout.delayMs'),
    maxRetries: readRetries(idleRaw.maxRetries, DEFAULTS.idleTimeout.maxRetries, 'idleTimeout.maxRetries'),
    codes: readCodes(idleRaw.codes, DEFAULTS.idleTimeout.codes, 'idleTimeout.codes'),
    pattern: readPattern(idleRaw.matchPattern, DEFAULTS.idleTimeout.matchPattern, 'idleTimeout.matchPattern'),
    probe: false,
  }

  // ---- request-timeout rule ----
  const requestRaw = readSection(raw.requestTimeout, 'requestTimeout', RULE_KEYS.requestTimeout)
  const request = {
    enabled: readBoolean(requestRaw.enabled, DEFAULTS.requestTimeout.enabled, 'requestTimeout.enabled'),
    delayMs: readDelay(requestRaw.delayMs, DEFAULTS.requestTimeout.delayMs, 'requestTimeout.delayMs'),
    maxRetries: readRetries(requestRaw.maxRetries, DEFAULTS.requestTimeout.maxRetries, 'requestTimeout.maxRetries'),
    codes: readCodes(requestRaw.codes, DEFAULTS.requestTimeout.codes, 'requestTimeout.codes'),
    pattern: readPattern(requestRaw.matchPattern, DEFAULTS.requestTimeout.matchPattern, 'requestTimeout.matchPattern'),
    probe: readBoolean(requestRaw.probe, DEFAULTS.requestTimeout.probe, 'requestTimeout.probe'),
  }

  // ---- server-error rule (HTTP 5xx) ----
  const serverRaw = readSection(raw.serverError, 'serverError', RULE_KEYS.serverError)
  const server = {
    enabled: readBoolean(serverRaw.enabled, DEFAULTS.serverError.enabled, 'serverError.enabled'),
    delayMs: readDelay(serverRaw.delayMs, DEFAULTS.serverError.delayMs, 'serverError.delayMs'),
    maxRetries: readRetries(serverRaw.maxRetries, DEFAULTS.serverError.maxRetries, 'serverError.maxRetries'),
    codes: readCodes(serverRaw.codes, DEFAULTS.serverError.codes, 'serverError.codes'),
    minStatus: readStatus(serverRaw.minStatus, DEFAULTS.serverError.minStatus, 'serverError.minStatus'),
    maxStatus: readStatus(serverRaw.maxStatus, DEFAULTS.serverError.maxStatus, 'serverError.maxStatus'),
    pattern: undefined,
    probe: false,
  }
  if (server.minStatus >= server.maxStatus) {
    throw new Error(`${PREFIX}: "serverError.minStatus" must be lower than "serverError.maxStatus"`)
  }

  // ---- network probe ----
  const probeRaw = readSection(raw.networkProbe, 'networkProbe', PROBE_KEYS)
  const method = probeRaw.method ?? DEFAULTS.networkProbe.method
  if (typeof method !== 'string' || !PROBE_METHODS.has(method)) {
    throw new Error(`${PREFIX}: "networkProbe.method" must be one of auto, tcp, ping, dns`)
  }
  const timeoutMs = probeRaw.timeoutMs ?? DEFAULTS.networkProbe.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${PREFIX}: "networkProbe.timeoutMs" must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  const tcpTargets = readStringList(probeRaw.tcpTargets, DEFAULTS.networkProbe.tcpTargets, 'networkProbe.tcpTargets')
  for (const target of tcpTargets) {
    if (parseTcpTarget(target) === undefined) {
      throw new Error(`${PREFIX}: "networkProbe.tcpTargets" entry "${target}" must be host:port`)
    }
  }
  const pingTargets = readStringList(probeRaw.pingTargets, DEFAULTS.networkProbe.pingTargets, 'networkProbe.pingTargets')
  const dnsHosts = readStringList(probeRaw.dnsHosts, DEFAULTS.networkProbe.dnsHosts, 'networkProbe.dnsHosts')
  const networkProbe = Object.freeze({ method, timeoutMs, tcpTargets, pingTargets, dnsHosts })

  // ---- rules, in evaluation order ----
  const rules = Object.freeze([
    buildFilteredMessageRule(RULE.concurrencyLimit, concurrency),
    buildMessageRule(RULE.idleTimeout, idle),
    buildMessageRule(RULE.requestTimeout, request),
    buildServerRule(RULE.serverError, server),
    buildUpstreamRule({ enabled: true, delayMs, maxRetries, statuses, codes, pattern, probe: false }),
  ])

  return Object.freeze({
    enabled,
    prepend,
    delayMs,
    maxRetries,
    statuses,
    codes,
    matchPattern: pattern.source,
    matcher: pattern.matcher,
    concurrencyLimit: Object.freeze(concurrency),
    idleTimeout: Object.freeze(idle),
    requestTimeout: Object.freeze(request),
    serverError: Object.freeze(server),
    networkProbe,
    rules,
  })
}

/** Build a message-shape rule: pattern match plus optional failure-code filter. */
function buildMessageRule(id, spec) {
  return Object.freeze({
    id,
    enabled: spec.enabled,
    delayMs: spec.delayMs,
    maxRetries: spec.maxRetries,
    probe: spec.probe === true,
    test(failure) {
      if (failure === null || typeof failure !== 'object') return false
      const message = typeof failure.message === 'string' ? failure.message : ''
      if (!spec.pattern.matcher.test(message)) return false
      if (spec.codes.length > 0 && !spec.codes.includes(failure.code)) return false
      return true
    },
  })
}

/**
 * Build a rule that matches wording and optionally narrows by status or code.
 *
 * Both filters are opt-in and default to empty, so the concurrency rule keys
 * purely on the provider's wording: the same phrase arrives as a `429`
 * (`RATE_LIMIT`) from OpenAI-compatible gateways, as a `503` from an overloaded
 * queue, and sometimes with no status at all. A status that is present and
 * configured away rejects the failure; an absent status never does, matching
 * the upstream-400 rule's tolerance for adapters that drop the status.
 */
function buildFilteredMessageRule(id, spec) {
  return Object.freeze({
    id,
    enabled: spec.enabled,
    delayMs: spec.delayMs,
    maxRetries: spec.maxRetries,
    probe: spec.probe === true,
    test(failure) {
      if (failure === null || typeof failure !== 'object') return false
      const message = typeof failure.message === 'string' ? failure.message : ''
      if (!spec.pattern.matcher.test(message)) return false
      if (spec.codes.length > 0 && !spec.codes.includes(failure.code)) return false
      if (spec.statuses.length > 0) {
        const status = Number.isInteger(failure.status) ? failure.status : statusFromMessage(message)
        if (status !== undefined && !spec.statuses.includes(status)) return false
      }
      return true
    },
  })
}

/** Build the HTTP 5xx rule: structural status wins, the failure code is the fallback. */
function buildServerRule(id, spec) {
  return Object.freeze({
    id,
    enabled: spec.enabled,
    delayMs: spec.delayMs,
    maxRetries: spec.maxRetries,
    probe: spec.probe === true,
    test(failure) {
      if (failure === null || typeof failure !== 'object') return false
      const message = typeof failure.message === 'string' ? failure.message : ''
      const status = Number.isInteger(failure.status) ? failure.status : statusFromMessage(message)
      if (status !== undefined) return status >= spec.minStatus && status <= spec.maxStatus
      // No status anywhere: only an explicit server-side failure code qualifies,
      // so an unrecognized adapter error is never retried for two minutes.
      return spec.codes.length > 0 && spec.codes.includes(failure.code)
    },
  })
}

/** Build the original upstream-400 rule as a first-class rule object. */
function buildUpstreamRule(spec) {
  return Object.freeze({
    id: RULE.upstream400,
    enabled: spec.enabled,
    delayMs: spec.delayMs,
    maxRetries: spec.maxRetries,
    probe: false,
    test(failure) {
      return isUpstream400(failure, {
        matcher: spec.pattern.matcher,
        codes: spec.codes,
        statuses: spec.statuses,
      })
    },
  })
}

/* ------------------------------------------------------------------ */
/* Failure inspection                                                  */
/* ------------------------------------------------------------------ */

/**
 * Read an HTTP status out of a provider message such as
 * `400: {"message":"Upstream error ..."}` or `HTTP 400 ...`.
 * @param message - the failure message text.
 * @returns the status code, or undefined when the text names none.
 */
export function statusFromMessage(message) {
  if (typeof message !== 'string') return undefined
  const match = /(?:^|\b(?:http|status|error)(?:\s+code)?\s*[:=]?\s*)([45]\d{2})\b/i.exec(message)
  if (match === null) return undefined
  const status = Number(match[1])
  return Number.isInteger(status) ? status : undefined
}

/**
 * Decide whether one terminal model-request failure is the upstream-400 shape
 * the plugin's original rule covers.
 * @param failure - the failure facts carried by `agent/request-error`.
 * @param config - normalized config (or any object exposing `matcher`, `codes`, `statuses`).
 * @returns true when the failure should be retried by the upstream-400 rule.
 */
export function isUpstream400(failure, config) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (!config.matcher.test(message)) return false

  if (config.codes.length > 0 && !config.codes.includes(failure.code)) return false

  if (config.statuses.length > 0) {
    const status = Number.isInteger(failure.status) ? failure.status : statusFromMessage(message)
    // An adapter that drops the status still names the provider in the message;
    // requiring a status there would silently miss the very failure this plugin
    // exists for, so only a status that is present and different rejects.
    if (status !== undefined && !config.statuses.includes(status)) return false
  }

  return true
}

/**
 * Pick the first enabled rule that claims this failure.
 * @param failure - the failure facts carried by `agent/request-error`.
 * @param config - normalized config.
 * @returns the matching rule, or undefined when the failure belongs downstream.
 */
export function selectRule(failure, config) {
  if (failure === null || typeof failure !== 'object') return undefined
  for (const rule of config.rules) {
    if (!rule.enabled) continue
    if (rule.test(failure)) return rule
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Network probe                                                      */
/* ------------------------------------------------------------------ */

/** Parse `host:port` (also `[::1]:443`), returning undefined when malformed. */
function parseTcpTarget(target) {
  const match = /^\[([^\]]+)\]:(\d+)$/.exec(target) ?? /^([^:]+):(\d+)$/.exec(target)
  if (match === null) return undefined
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return { host: match[1], port }
}

/** Race one probe step against the fused cancellation signal. */
function abortable(promise, signal) {
  if (signal === undefined) {
    return promise.then((value) => value, () => false)
  }
  if (signal.aborted) return Promise.resolve(ABORTED)
  return new Promise((resolve) => {
    const onAbort = () => resolve(ABORTED)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(false)
      },
    )
  })
}

/**
 * Open one TCP connection; used first by the default `auto` strategy because
 * ICMP echo is frequently filtered on the networks this plugin runs on.
 * @param target - `host:port`.
 * @param timeoutMs - connect deadline.
 * @returns true when the connection is established before the deadline.
 */
export function tcpProbe(target, timeoutMs) {
  const parsed = parseTcpTarget(target)
  if (parsed === undefined) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const finish = (reachable) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    const socket = net.connect({ host: parsed.host, port: parsed.port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * Run one ICMP echo with the platform's own `ping`; a missing binary or a
 * filtered reply reports unreachable and the next strategy decides.
 * @param host - ICMP target.
 * @param timeoutMs - per-echo deadline.
 * @returns true when the echo is answered.
 */
export function pingProbe(host, timeoutMs) {
  const args = process.platform === 'win32'
    ? ['-n', '1', '-w', String(Math.max(1, Math.round(timeoutMs))), host]
    : ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host]
  return new Promise((resolve) => {
    try {
      execFile('ping', args, { windowsHide: true, timeout: timeoutMs + 1000 }, (error) => resolve(error === null))
    } catch {
      resolve(false)
    }
  })
}

/** Resolve one hostname; an answer proves the resolver is reachable. */
export function dnsProbe(host, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, timeoutMs)
    const settle = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    dns.lookup(host).then(() => settle(true), () => settle(false))
  })
}

/** Render a finished probe attempt list as one log-friendly line. */
export function describeProbe(probe) {
  return probe.tried.map((step) => `${step.method} ${step.target} → ${step.ok ? 'ok' : 'fail'}`).join(', ')
}

/**
 * Probe network reachability with the configured strategy order.
 *
 * `auto` tries TCP connects first (ICMP is often filtered), then ICMP echo,
 * then DNS resolution. The first strategy that succeeds wins; the caller only
 * needs "can this machine reach the internet right now".
 *
 * @param spec - normalized `networkProbe` config.
 * @param signal - fused cancellation signal, so a cancelled turn stops probing.
 * @param deps - optional strategy overrides; tests inject fakes here.
 * @returns `{ online, method, target, tried }`, or undefined when aborted.
 */
export async function probeNetwork(spec, signal, deps = {}) {
  const tcp = deps.tcp ?? tcpProbe
  const ping = deps.ping ?? pingProbe
  const resolveDns = deps.dns ?? dnsProbe
  const tried = []

  const steps = []
  const pushAll = (list, run, method) => {
    for (const target of list) steps.push({ method, target, run: () => run(target, spec.timeoutMs) })
  }
  if (spec.method === 'auto' || spec.method === 'tcp') pushAll(spec.tcpTargets, tcp, 'tcp')
  if (spec.method === 'auto' || spec.method === 'ping') pushAll(spec.pingTargets, ping, 'ping')
  if (spec.method === 'auto' || spec.method === 'dns') pushAll(spec.dnsHosts, resolveDns, 'dns')

  for (const step of steps) {
    if (signal !== undefined && signal.aborted) return undefined
    const value = await abortable(step.run(), signal)
    if (value === ABORTED) return undefined
    const ok = value === true
    tried.push({ method: step.method, target: step.target, ok })
    if (ok) return { online: true, method: step.method, target: step.target, tried }
  }
  return { online: false, method: undefined, target: undefined, tried }
}

/* ------------------------------------------------------------------ */
/* Waiting                                                            */
/* ------------------------------------------------------------------ */

/**
 * Wait for `delayMs`, resolving `false` when the signal aborts first.
 * @param delayMs - milliseconds to wait.
 * @param signal - cancellation signal (turn signal fused with plugin lifetime).
 * @returns true when the full delay elapsed, false when it was aborted.
 */
function cancellableDelay(delayMs, signal) {
  if (signal.aborted) return Promise.resolve(false)
  if (delayMs === 0) return Promise.resolve(!signal.aborted)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Fuse the turn signal with the plugin lifetime without depending on AbortSignal.any. */
function fuseSignals(turnSignal, lifetimeSignal) {
  if (turnSignal === undefined) return lifetimeSignal
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([turnSignal, lifetimeSignal])
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (turnSignal.aborted || lifetimeSignal.aborted) controller.abort()
  else {
    turnSignal.addEventListener('abort', abort, { once: true })
    lifetimeSignal.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

/** Scheduling log line per rule. */
const SCHEDULE_LOGS = Object.freeze({
  [RULE.concurrencyLimit]: `${PREFIX}: provider concurrency limit from provider "%s" at turn %s step %s; retry %d/%d in %dms`,
  [RULE.idleTimeout]: `${PREFIX}: pi-ai stream idle timeout from provider "%s" at turn %s step %s; retry %d/%d in %dms`,
  [RULE.requestTimeout]: `${PREFIX}: request timed out from provider "%s" at turn %s step %s; retry %d/%d in %dms, the network probe gates the retry`,
  [RULE.serverError]: `${PREFIX}: server-side failure from provider "%s" at turn %s step %s; retry %d/%d in %dms`,
  [RULE.upstream400]: `${PREFIX}: upstream 400 from provider "%s" at turn %s step %s; retry %d/%d in %dms`,
})

/**
 * Mount the failure-shape retry listener.
 *
 * Config keys (all optional): `enabled`, `prepend` (default true: this listener
 * runs before `dsh-llm-retry` and delegates everything it does not claim),
 * `delayMs` (default 5000), `maxRetries` (default 12, per session/turn/step),
 * `statuses` (default `[400]`), `codes` (default `['INVALID_REQUEST']`),
 * `matchPattern`; nested `concurrencyLimit` (60000ms, the provider's
 * parallel-request ceiling), `idleTimeout` (10000ms), `requestTimeout`
 * (60000ms + network probe), `serverError` (120000ms, HTTP 5xx), `networkProbe`.
 *
 * @param ctx - the Cordis plugin context.
 * @param rawConfig - the profile patch config.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) {
    ctx.logger?.info?.('llm-retry-upstream-400: disabled by config')
    return
  }

  /** Retry attempts per `${rule}:${session}:${turn}:${step}`. */
  const attempts = new Map()
  /** Plugin lifetime; disposal aborts every active wait. */
  const lifetime = new AbortController()

  function attemptScope(agent, turn, step) {
    const sessionId = agent?.session?.id ?? agent?.id ?? 'unknown'
    return `${sessionId}:${turn}:${step}`
  }

  function readAttempts(key) {
    const entry = attempts.get(key)
    if (entry === undefined) return 0
    // Refresh insertion order so the ledger stays roughly LRU.
    attempts.delete(key)
    attempts.set(key, entry)
    return entry
  }

  function bumpAttempts(key) {
    const next = readAttempts(key) + 1
    attempts.set(key, next)
    while (attempts.size > LEDGER_LIMIT) {
      const oldest = attempts.keys().next().value
      attempts.delete(oldest)
    }
    return next
  }

  ctx.logger?.info?.(
    'llm-retry-upstream-400: active (concurrency-limit %dms x%d | upstream-400 %dms x%d | idle-timeout %dms x%d | request-timeout %dms x%d probe=%s | server-error %dms x%d %d-%d | prepend=%s)',
    config.concurrencyLimit.delayMs,
    config.concurrencyLimit.maxRetries,
    config.delayMs,
    config.maxRetries,
    config.idleTimeout.delayMs,
    config.idleTimeout.maxRetries,
    config.requestTimeout.delayMs,
    config.requestTimeout.maxRetries,
    String(config.requestTimeout.probe),
    config.serverError.delayMs,
    config.serverError.maxRetries,
    config.serverError.minStatus,
    config.serverError.maxStatus,
    String(config.prepend),
  )

  /** Wait out the chosen delay, gate on the network probe when the rule asks, then decide. */
  async function decide(rule, next, fused, delayMs) {
    if (!await cancellableDelay(delayMs, fused)) return undefined
    if (fused.aborted) return undefined

    if (rule.probe) {
      const probe = await probeNetwork(config.networkProbe, fused)
      if (probe === undefined || fused.aborted) return undefined
      if (!probe.online) {
        ctx.logger?.warn?.(
          'llm-retry-upstream-400: network probe failed after the %dms wait (%s); delegating the failure without retrying',
          delayMs,
          describeProbe(probe),
        )
        return next()
      }
      ctx.logger?.info?.(
        'llm-retry-upstream-400: network reachable via %s %s; retrying the %s failure',
        probe.method,
        String(probe.target),
        rule.id,
      )
    }

    return { kind: 'retry' }
  }

  const disposeListener = ctx.on('agent/request-error', (payload, next) => {
    if (lifetime.signal.aborted) return undefined

    const { agent, turn, step, provider, failure, signal } = payload ?? {}
    const rule = selectRule(failure, config)
    if (rule === undefined) return next()

    const key = `${rule.id}:${attemptScope(agent, turn, step)}`
    const attempt = readAttempts(key)
    if (attempt >= rule.maxRetries) {
      ctx.logger?.warn?.(
        'llm-retry-upstream-400: retry budget exhausted (%d/%d) for the %s rule of provider "%s" at turn %s step %s; delegating the failure',
        attempt,
        rule.maxRetries,
        rule.id,
        String(provider),
        String(turn),
        String(step),
      )
      return next()
    }

    // Resolve the wait before spending a retry from the budget: an unusable
    // provider hint delegates without consuming one.
    const delayMs = resolveDelayMs(rule, failure)
    if (delayMs === undefined) {
      ctx.logger?.warn?.(
        'llm-retry-upstream-400: provider asked to wait %dms for the %s failure of provider "%s", beyond the %dms ceiling; delegating instead of retrying',
        failure.providerRetryAfterMs,
        rule.id,
        String(provider),
        MAX_PROVIDER_RETRY_AFTER_MS,
      )
      return next()
    }

    const retry = bumpAttempts(key)
    const fused = fuseSignals(signal, lifetime.signal)

    ctx.logger?.warn?.(
      SCHEDULE_LOGS[rule.id],
      String(provider),
      String(turn),
      String(step),
      retry,
      rule.maxRetries,
      delayMs,
    )

    return decide(rule, next, fused, delayMs)
  }, { prepend: config.prepend })

  ctx.effect(() => () => {
    disposeListener()
    lifetime.abort(new Error('llm-retry-upstream-400 plugin disposed'))
    attempts.clear()
  }, 'llm-retry-upstream-400: abort active waits')
}
