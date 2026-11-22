import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'

import {
  apply,
  describeProbe,
  isUpstream400,
  name,
  normalizeConfig,
  probeNetwork,
  RULE,
  selectRule,
  statusFromMessage,
} from '../lib/index.js'

/** Minimal Cordis context stand-in: records the listener and the effect disposer. */
function fakeCtx() {
  const disposers = []
  const logs = []
  const ctx = {
    listeners: new Map(),
    logs,
    disposers,
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
    },
    on(event, listener, options) {
      ctx.listeners.set(event, listener)
      ctx.listenerOptions = options
      const dispose = () => ctx.listeners.delete(event)
      disposers.push(dispose)
      return dispose
    },
    effect(body, label) {
      const dispose = body(label)
      disposers.push(() => dispose())
      return () => {}
    },
  }
  return ctx
}

/** Emulate Cordis fiber disposal: every registered disposer runs in reverse order. */
function dispose(ctx) {
  for (const dispose of [...ctx.disposers].reverse()) dispose()
}

const UPSTREAM_MESSAGE =
  '400: {"message":"Upstream error (request id: 20261105-abc-def)"}'

function payload(overrides = {}) {
  return {
    agent: { id: 'agent-1', session: { id: 'session-1' } },
    turn: 1,
    step: 1,
    provider: 'yjs',
    failure: { message: UPSTREAM_MESSAGE, code: 'INVALID_REQUEST' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

/** Run the plugin's listener once with a downstream sentinel. */
async function dispatch(ctx, input) {
  const listener = ctx.listeners.get('agent/request-error')
  assert.ok(listener, 'listener registered on agent/request-error')
  let delegated = 0
  const decision = await listener(input, () => {
    delegated += 1
    return { kind: 'downstream' }
  })
  return { decision, delegated }
}

test('exports a cordis plugin name', () => {
  assert.equal(name, 'llm-retry-upstream-400')
})

test('normalizeConfig applies defaults', () => {
  const config = normalizeConfig(undefined)
  assert.equal(config.delayMs, 5000)
  assert.equal(config.maxRetries, 12)
  assert.deepEqual(config.statuses, [400])
  assert.deepEqual(config.codes, ['INVALID_REQUEST'])
  assert.ok(config.matcher.test('Upstream error (request id: abc)'))
})

test('normalizeConfig rejects unknown keys and bad values', () => {
  assert.throws(() => normalizeConfig({ retryPolicies: [] }), /unknown key/)
  assert.throws(() => normalizeConfig({ delayMs: -1 }), /delayMs/)
  assert.throws(() => normalizeConfig({ maxRetries: 1.5 }), /maxRetries/)
  assert.throws(() => normalizeConfig({ statuses: [99] }), /statuses/)
  assert.throws(() => normalizeConfig({ codes: [''] }), /codes/)
  assert.throws(() => normalizeConfig({ matchPattern: '(' }), /matchPattern/)
})

test('statusFromMessage reads the leading provider status', () => {
  assert.equal(statusFromMessage(UPSTREAM_MESSAGE), 400)
  assert.equal(statusFromMessage('HTTP 502: bad gateway'), 502)
  assert.equal(statusFromMessage('stream ended before completion'), undefined)
})

test('isUpstream400 accepts the reported shape and rejects lookalikes', () => {
  const config = normalizeConfig(undefined)
  assert.equal(isUpstream400({ message: UPSTREAM_MESSAGE, code: 'INVALID_REQUEST' }, config), true)
  // Same text, wrong status: not the case this plugin covers.
  assert.equal(isUpstream400({ message: '422: Upstream error (request id: x)', code: 'INVALID_REQUEST' }, config), false)
  // Same status, different failure: not an upstream hiccup.
  assert.equal(isUpstream400({ message: '400: bad request: model does not exist', code: 'INVALID_REQUEST' }, config), false)
  // Structural status wins over the message text.
  assert.equal(
    isUpstream400({ message: 'Upstream error (request id: x)', code: 'INVALID_REQUEST', status: 400 }, config),
    true,
  )
  assert.equal(
    isUpstream400({ message: 'Upstream error (request id: x)', code: 'INVALID_REQUEST', status: 500 }, config),
    false,
  )
  // An adapter that drops the status keeps matching on the specific message.
  assert.equal(
    isUpstream400({ message: 'Upstream error (request id: x)', code: 'INVALID_REQUEST' }, config),
    true,
  )
  // An empty code filter disables code matching.
  const anyCode = normalizeConfig({ codes: [] })
  assert.equal(isUpstream400({ message: UPSTREAM_MESSAGE, code: 'SERVER' }, anyCode), true)
})

test('matches the target failure, waits, and decides to retry', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 25 })
  const started = Date.now()
  const { decision, delegated } = await dispatch(ctx, payload())
  const elapsed = Date.now() - started
  assert.deepEqual(decision, { kind: 'retry' })
  assert.equal(delegated, 0)
  assert.ok(elapsed >= 20, `waited at least the configured delay (${elapsed}ms)`)
  const [level, format, ...args] = ctx.logs.find((entry) => entry[0] === 'warn')
  assert.equal(level, 'warn')
  assert.match(format, /upstream 400 from provider/)
  assert.equal(args[0], 'yjs')
  assert.equal(args.at(-1), 25, 'logged delay matches the configured delayMs')
})

test('delegates unrelated failures downstream', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1 })
  const { decision, delegated } = await dispatch(ctx, payload({
    failure: { message: '403: forbidden', code: 'AUTH' },
  }))
  assert.deepEqual(decision, { kind: 'downstream' })
  assert.equal(delegated, 1)
})

test('delegates the same message when the failure code is excluded', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1, codes: ['RATE_LIMIT'] })
  const { decision, delegated } = await dispatch(ctx, payload())
  assert.deepEqual(decision, { kind: 'downstream' })
  assert.equal(delegated, 1)
})

test('stops at maxRetries and delegates the final failure', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1, maxRetries: 2 })
  for (let i = 0; i < 2; i += 1) {
    const { decision } = await dispatch(ctx, payload())
    assert.deepEqual(decision, { kind: 'retry' })
  }
  const { decision, delegated } = await dispatch(ctx, payload())
  assert.deepEqual(decision, { kind: 'downstream' })
  assert.equal(delegated, 1)
  assert.match(ctx.logs.at(-1)[1], /retry budget exhausted/)
})

test('counts a fresh budget per step', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1, maxRetries: 1 })
  assert.deepEqual((await dispatch(ctx, payload())).decision, { kind: 'retry' })
  assert.deepEqual((await dispatch(ctx, payload({ step: 2 }))).decision, { kind: 'retry' })
  assert.deepEqual((await dispatch(ctx, payload({ step: 2 }))).decision, { kind: 'downstream' })
})

test('an aborted turn wait returns nothing instead of retrying', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 200 })
  const controller = new AbortController()
  const pending = dispatch(ctx, payload({ signal: controller.signal }))
  setTimeout(() => controller.abort(), 10)
  const { decision, delegated } = await pending
  assert.equal(decision, undefined)
  assert.equal(delegated, 0)
})

test('config delay 0 retries immediately', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 0 })
  const { decision } = await dispatch(ctx, payload())
  assert.deepEqual(decision, { kind: 'retry' })
})

test('plugin disposal aborts an in-flight wait', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 5000 })
  const pending = dispatch(ctx, payload())
  // Let the listener reach its wait, then dispose the plugin.
  await new Promise((resolve) => setTimeout(resolve, 20))
  dispose(ctx)
  const { decision } = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve({ decision: 'timeout' }), 500)),
  ])
  assert.equal(decision, undefined, 'disposal makes a captured callback fail closed')
})

test('a disposed plugin stops listening', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1 })
  dispose(ctx)
  assert.equal(ctx.listeners.has('agent/request-error'), false)
})

/* ------------------------------------------------------------------ */
/* Shape-specific rules                                                */
/* ------------------------------------------------------------------ */

test('normalizeConfig defaults the new rules to 10s / 60s / 120s', () => {
  const config = normalizeConfig(undefined)
  assert.equal(config.idleTimeout.delayMs, 10_000)
  assert.equal(config.requestTimeout.delayMs, 60_000)
  assert.equal(config.requestTimeout.probe, true)
  assert.equal(config.serverError.delayMs, 120_000)
  assert.equal(config.serverError.minStatus, 500)
  assert.equal(config.serverError.maxStatus, 599)
  assert.equal(config.prepend, true)
  assert.deepEqual(config.rules.map((rule) => rule.id), [
    RULE.idleTimeout,
    RULE.requestTimeout,
    RULE.serverError,
    RULE.upstream400,
  ])
})

test('normalizeConfig rejects nested typos and out-of-domain values', () => {
  assert.throws(() => normalizeConfig({ idleTimeout: { delay: 1 } }), /unknown key "idleTimeout.delay"/)
  assert.throws(() => normalizeConfig({ requestTimeout: { delayMs: -1 } }), /requestTimeout\.delayMs/)
  assert.throws(() => normalizeConfig({ serverError: { minStatus: 600 } }), /serverError\.minStatus/)
  assert.throws(() => normalizeConfig({ serverError: { minStatus: 500, maxStatus: 500 } }), /lower than/)
  assert.throws(() => normalizeConfig({ networkProbe: { method: 'icmp' } }), /networkProbe\.method/)
  assert.throws(() => normalizeConfig({ networkProbe: { timeoutMs: 0 } }), /networkProbe\.timeoutMs/)
  assert.throws(() => normalizeConfig({ networkProbe: { tcpTargets: ['nohostport'] } }), /must be host:port/)
  assert.throws(() => normalizeConfig({ prepend: 'yes' }), /prepend/)
})

test('selectRule classifies each failure shape to one rule', () => {
  const config = normalizeConfig(undefined)
  const ruleOf = (failure) => selectRule(failure, config)?.id

  assert.equal(ruleOf({ message: 'pi-ai stream idle timeout after 300000ms', code: 'TIMEOUT' }), RULE.idleTimeout)
  assert.equal(ruleOf({ message: 'Request timed out', code: 'TIMEOUT' }), RULE.requestTimeout)
  assert.equal(ruleOf({ message: 'request_timeout while reading the stream', code: 'TRANSPORT' }), RULE.requestTimeout)
  assert.equal(ruleOf({ message: 'internal error', code: 'SERVER', status: 503 }), RULE.serverError)
  assert.equal(ruleOf({ message: '502: bad gateway', code: 'SERVER' }), RULE.serverError)
  assert.equal(ruleOf({ message: UPSTREAM_MESSAGE, code: 'INVALID_REQUEST' }), RULE.upstream400)
  // 400 with the upstream text is the upstream rule, not a server error.
  assert.equal(ruleOf({ message: UPSTREAM_MESSAGE, code: 'INVALID_REQUEST', status: 400 }), RULE.upstream400)
  // Not covered by any rule: delegated downstream.
  assert.equal(ruleOf({ message: '401: unauthorized', code: 'AUTH', status: 401 }), undefined)
  assert.equal(ruleOf({ message: 'context window exceeded', code: 'CONTEXT_WINDOW_EXCEEDED' }), undefined)
})

test('a disabled rule stops claiming its failures', () => {
  const config = normalizeConfig({
    idleTimeout: { enabled: false },
    serverError: { enabled: false },
  })
  assert.equal(selectRule({ message: 'pi-ai stream idle timeout after 300000ms', code: 'TIMEOUT' }, config), undefined)
  assert.equal(selectRule({ message: '503: unavailable', code: 'SERVER' }, config), undefined)
  assert.equal(selectRule({ message: 'Request timed out', code: 'TIMEOUT' }, config)?.id, RULE.requestTimeout)
})

test('the idle timeout waits its own delay and retries', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1, idleTimeout: { delayMs: 30 } })
  const started = Date.now()
  const { decision, delegated } = await dispatch(ctx, payload({
    failure: { message: 'pi-ai stream idle timeout after 300000ms', code: 'TIMEOUT' },
  }))
  const elapsed = Date.now() - started
  assert.deepEqual(decision, { kind: 'retry' })
  assert.equal(delegated, 0)
  assert.ok(elapsed >= 25, `waited the idle-timeout delay (${elapsed}ms)`)
  const [, format, provider, , , retry, max, delay] = ctx.logs.find((entry) => entry[0] === 'warn')
  assert.match(format, /stream idle timeout from provider/)
  assert.equal(provider, 'yjs')
  assert.equal(retry, 1)
  assert.equal(max, 12)
  assert.equal(delay, 30)
})

test('a 5xx waits the two-minute rule delay and retries', async () => {
  const ctx = fakeCtx()
  apply(ctx, { delayMs: 1, serverError: { delayMs: 0 } })
  const { decision } = await dispatch(ctx, payload({
    failure: { message: '503: service unavailable', code: 'SERVER' },
  }))
  assert.deepEqual(decision, { kind: 'retry' })
  assert.match(ctx.logs.find((entry) => entry[0] === 'warn')[1], /server-side failure from provider/)
})

test('each rule keeps its own retry budget on the same step', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    delayMs: 1,
    maxRetries: 1,
    idleTimeout: { delayMs: 1, maxRetries: 1 },
    serverError: { delayMs: 1, maxRetries: 1 },
  })
  const idle = () => payload({ failure: { message: 'pi-ai stream idle timeout after 300000ms', code: 'TIMEOUT' } })
  const server = () => payload({ failure: { message: '500: internal error', code: 'SERVER' } })

  assert.deepEqual((await dispatch(ctx, idle())).decision, { kind: 'retry' })
  assert.deepEqual((await dispatch(ctx, idle())).decision, { kind: 'downstream' }, 'idle budget exhausted')
  assert.deepEqual((await dispatch(ctx, server())).decision, { kind: 'retry' }, 'server budget is untouched')
  assert.deepEqual((await dispatch(ctx, server())).decision, { kind: 'downstream' })
  assert.deepEqual((await dispatch(ctx, payload())).decision, { kind: 'retry' }, 'upstream budget is untouched')
})

test('the listener is prepended by default and can be appended', () => {
  const prepended = fakeCtx()
  apply(prepended, {})
  assert.deepEqual(prepended.listenerOptions, { prepend: true })

  const appended = fakeCtx()
  apply(appended, { prepend: false })
  assert.deepEqual(appended.listenerOptions, { prepend: false })
})

/* ------------------------------------------------------------------ */
/* Request timeout + network probe                                     */
/* ------------------------------------------------------------------ */

test('probeNetwork follows the strategy order and stops at the first success', async () => {
  const spec = normalizeConfig(undefined).networkProbe
  const calls = []
  const result = await probeNetwork(spec, undefined, {
    tcp: (target) => { calls.push(`tcp:${target}`); return Promise.resolve(false) },
    ping: (target) => { calls.push(`ping:${target}`); return Promise.resolve(true) },
    dns: (target) => { calls.push(`dns:${target}`); return Promise.resolve(true) },
  })
  assert.equal(result.online, true)
  assert.equal(result.method, 'ping')
  assert.equal(calls.filter((call) => call.startsWith('ping')).length, 1)
  assert.equal(calls.some((call) => call.startsWith('dns')), false, 'stops after the first success')
  assert.match(describeProbe(result), /tcp api\.deepseek\.com:443 → fail/)
})

test('probeNetwork reports offline when every strategy fails', async () => {
  const spec = normalizeConfig(undefined).networkProbe
  const result = await probeNetwork(spec, undefined, {
    tcp: () => Promise.resolve(false),
    ping: () => Promise.resolve(false),
    dns: () => Promise.resolve(false),
  })
  assert.equal(result.online, false)
  assert.equal(result.tried.length, spec.tcpTargets.length + spec.pingTargets.length + spec.dnsHosts.length)
})

test('probeNetwork honours a single configured method', async () => {
  const spec = normalizeConfig({ networkProbe: { method: 'dns', dnsHosts: ['example.invalid'] } }).networkProbe
  const calls = []
  const result = await probeNetwork(spec, undefined, {
    tcp: () => { calls.push('tcp'); return Promise.resolve(true) },
    ping: () => { calls.push('ping'); return Promise.resolve(true) },
    dns: () => { calls.push('dns'); return Promise.resolve(false) },
  })
  assert.deepEqual(calls, ['dns'])
  assert.equal(result.online, false)
})

test('probeNetwork returns undefined when the signal aborts mid-probe', async () => {
  const spec = normalizeConfig(undefined).networkProbe
  const controller = new AbortController()
  const pending = probeNetwork(spec, controller.signal, {
    tcp: () => new Promise((resolve) => setTimeout(() => resolve(true), 500)),
    ping: () => Promise.resolve(true),
    dns: () => Promise.resolve(true),
  })
  setTimeout(() => controller.abort(), 10)
  assert.equal(await pending, undefined)
})

test('a request timeout with an unreachable network delegates instead of retrying', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    delayMs: 1,
    requestTimeout: { delayMs: 1, probe: true },
    // Port 1 on loopback refuses immediately: deterministic "offline".
    networkProbe: { method: 'tcp', timeoutMs: 300, tcpTargets: ['127.0.0.1:1'] },
  })
  const { decision, delegated } = await dispatch(ctx, payload({
    failure: { message: 'Request timed out', code: 'TIMEOUT' },
  }))
  assert.deepEqual(decision, { kind: 'downstream' })
  assert.equal(delegated, 1)
  assert.match(ctx.logs.at(-1)[1], /network probe failed/)
})

test('a request timeout with a reachable network probes, then retries', async () => {
  const server = await new Promise((resolve) => {
    const listener = net.createServer(() => {})
    listener.listen(0, '127.0.0.1', () => resolve(listener))
  })
  const port = server.address().port
  const ctx = fakeCtx()
  apply(ctx, {
    delayMs: 1,
    requestTimeout: { delayMs: 0, probe: true },
    networkProbe: { method: 'tcp', timeoutMs: 500, tcpTargets: [`127.0.0.1:${port}`] },
  })
  try {
    const { decision, delegated } = await dispatch(ctx, payload({
      failure: { message: 'Request timed out', code: 'TIMEOUT' },
    }))
    assert.deepEqual(decision, { kind: 'retry' })
    assert.equal(delegated, 0)
    const [, format, method, target, ruleId] = ctx.logs.at(-1)
    assert.match(format, /network reachable via %s %s/)
    assert.equal(method, 'tcp')
    assert.equal(target, `127.0.0.1:${port}`)
    assert.equal(ruleId, RULE.requestTimeout)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the network probe is skipped when requestTimeout.probe is false', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    delayMs: 1,
    requestTimeout: { delayMs: 0, probe: false },
    networkProbe: { method: 'tcp', timeoutMs: 300, tcpTargets: ['127.0.0.1:1'] },
  })
  const { decision } = await dispatch(ctx, payload({
    failure: { message: 'Request timed out', code: 'TIMEOUT' },
  }))
  assert.deepEqual(decision, { kind: 'retry' }, 'an unreachable probe host cannot block the retry')
})
