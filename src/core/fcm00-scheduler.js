import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson } from './shared-helpers.js'

// The approved provider/model pairs. A catalog entry alone is not spend authorization.
export const APPROVED_MODELS = Object.freeze({
  'gonka/deepseek-ai/DeepSeek-V4-Flash-0731': { quality: 0.92, family: 'deepseek' },
  'gonka/MiniMaxAI/MiniMax-M2.7': { quality: 0.90, family: 'minimax' },
  'gonka/zai-org/GLM-5.3-Flash': { quality: 0.92, family: 'glm' },
  'plusvibe/deepseek-v4-flash-0731:free': { quality: 0.92, family: 'deepseek' },
  'plusvibe/glm-5.3-flash:free': { quality: 0.92, family: 'glm' },
  'googleai/gemini-3-flash-preview': { quality: 0.88, family: 'gemini-3' },
  'googleai/gemini-4-hydrogen': { quality: 0.90, family: 'gemini-4' },
  'googleai/gemini-3.5-flash-lite': { quality: 0.78, family: 'gemini-3.5' },
  'googleai/gemini-3.1-flash-lite': { quality: 0.70, family: 'gemini-3.1' },
  'groq/openai/gpt-oss-120b': { quality: 0.88, family: 'gpt-oss' },
  'groq/openai/gpt-oss-20b': { quality: 0.82, family: 'gpt-oss' },
  'groq/qwen/qwen3.8-27b': { quality: 0.84, family: 'qwen' },
  'kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free': { quality: 0.78, family: 'nemotron' },
  'kilo/nvidia/nemotron-3.5-lightning:free': { quality: 0.82, family: 'nemotron' },
  'kilo/particle-ai/particle-1:free': { quality: 0.72, family: 'particle' },
  'kilo/liquid/lfm-3-1.7b:free': { quality: 0.50, family: 'liquid' },
  'kilo/recursive/flint-v1.1:free': { quality: 0.92, family: 'flint' },
  'kilo/nvidia/nemotron-3.5-super-vl:free': { quality: 0.90, family: 'nemotron' },
  'opencode-go/beam-contributor': { quality: 0.86, family: 'beam' },
  'opencode-go/iceman-contributor-free': { quality: 0.86, family: 'iceman', rateLimitBaseMs: 300_000 },
})

// Conservative local budgets, including model-health probes. The tier priors
// above are routing preferences, not measured benchmark scores.
export const PROVIDER_LIMITS = Object.freeze({
  gonka: { rpm: 5, initialParallel: 1, maxParallel: 2, perModel: 1 },
  plusvibe: { rpm: 24, initialParallel: 2, maxParallel: 3, perModel: 2 },
  googleai: { rpm: 20, initialParallel: 2, maxParallel: 3, perModel: 2 },
  groq: { rpm: 12, initialParallel: 2, maxParallel: 3, perModel: 1 },
  kilo: { rpm: 3, initialParallel: 1, maxParallel: 1, perModel: 1 },
  'opencode-go': { rpm: 12, initialParallel: 2, maxParallel: 3, perModel: 2 },
})

export class RequestScheduler {
  constructor({ statePath = null, logger = console, limits = PROVIDER_LIMITS, approved = APPROVED_MODELS, maxQueue = 64 } = {}) {
    this.statePath = statePath
    this.logger = logger
    this.limits = limits
    this.approved = approved
    this.maxQueue = maxQueue
    this.queue = []
    this.providers = new Map()
    this.models = new Map()
    this.lastProvider = null
    this.lastModel = null
    this.lastFamily = null
    this.lastModelByProvider = new Map()
    this.sequence = 0
    this.timer = null
    this.draining = false
    this.waitSamples = []
    this.dispatched = 0
    this.timedOut = 0
    this.cancelled = 0
    for (const [provider, limit] of Object.entries(limits)) {
      this.providers.set(provider, { active: 0, capacity: limit.initialParallel, times: [], successes: 0, failed: 0, pauseUntil: 0, rateLimitStreak: 0 })
    }
    if (statePath && existsSync(statePath)) {
      try {
        const saved = JSON.parse(readFileSync(statePath, 'utf8'))
        for (const [provider, state] of this.providers) {
          const previous = saved.providers?.[provider]
          if (!previous) continue
          if (!Array.isArray(previous.times) || !previous.times.every(Number.isFinite)) throw new Error('invalid rate window')
          state.times = previous.times.filter(at => at > Date.now() - 60_000)
          state.pauseUntil = previous.paymentBlocked ? Infinity : Number(previous.pauseUntil) || 0
          state.rateLimitStreak = Math.max(0, Math.min(20, Number(previous.rateLimitStreak) || 0))
        }
        for (const [key, state] of Object.entries(saved.modelPauses || {})) {
          if (!this.isApproved(key)) continue
          const model = this.modelState(key)
          model.pauseUntil = state.paymentBlocked ? Infinity : Number(state.pauseUntil) || 0
          model.rateLimitStreak = Math.max(0, Math.min(20, Number(state.rateLimitStreak) || 0))
        }
      } catch {
        for (const state of this.providers.values()) state.pauseUntil = Infinity
        this.logger.warn('FCM queue rate state invalid; provider admission paused')
      }
    }
  }

  isApproved(key) { return Object.hasOwn(this.approved, key) }

  modelState(key) {
    if (!this.models.has(key)) this.models.set(key, { active: 0, calls: 0, failures: 0, latencyMs: null, tokensPerSecond: null, last: 0, pauseUntil: 0, rateLimitStreak: 0 })
    return this.models.get(key)
  }

  prune(state, now = Date.now()) {
    state.times = state.times.filter(at => at > now - 60_000)
  }

  available(candidate) {
    if (!this.isApproved(candidate.key)) return false
    const state = this.providers.get(candidate.provider)
    const limit = this.limits[candidate.provider]
    if (!state || !limit) return false
    this.prune(state)
    const model = this.modelState(candidate.key)
    return Date.now() >= state.pauseUntil && Date.now() >= model.pauseUntil && state.times.length < limit.rpm
      && state.active < state.capacity && model.active < limit.perModel
  }

  persist() {
    if (!this.statePath) return true
    try {
      atomicWriteJson(this.statePath, { providers: Object.fromEntries([...this.providers].map(([key, state]) => [key, {
        times: state.times,
        pauseUntil: Number.isFinite(state.pauseUntil) ? state.pauseUntil : 0,
        paymentBlocked: state.pauseUntil === Infinity,
        rateLimitStreak: state.rateLimitStreak,
      }])), modelPauses: Object.fromEntries([...this.models].filter(([, state]) => (state.pauseUntil > Date.now() || state.rateLimitStreak > 0)).map(([key, state]) => [key, {
        pauseUntil: Number.isFinite(state.pauseUntil) ? state.pauseUntil : 0,
        paymentBlocked: state.pauseUntil === Infinity,
        rateLimitStreak: state.rateLimitStreak,
      }])) })
      return true
    } catch {
      for (const state of this.providers.values()) state.pauseUntil = Infinity
      this.logger.warn('FCM queue rate-state write failed; admission paused')
      return false
    }
  }

  choose(candidates) {
    const health = { CLOSED: 0, DEGRADED: 1, HALF_OPEN: 2 }
    const ranked = candidates.filter(c => this.available(c))
    function rank(candidate) { return (health[candidate.circuit?.state] ?? 3) * 2 + Number(candidate.stats?.last?.ok === false) }
    const merit = candidate => {
      const state = this.modelState(candidate.key)
      const provider = this.providers.get(candidate.provider)
      const latency = state.latencyMs ?? candidate.stats?.p95 ?? 5000
      const delayScore = 1 / (1 + latency / 5000)
      const throughputScore = state.tokensPerSecond == null ? delayScore : state.tokensPerSecond / (state.tokensPerSecond + 20)
      const speed = (delayScore + throughputScore) / 2
      const quality = this.approved[candidate.key].quality
      const spare = 1 - provider.active / provider.capacity
      const age = Math.min(1, (this.sequence - state.last) / Math.max(1, Object.keys(this.approved).length))
      const repeatFamily = Number(this.approved[candidate.key].family === this.lastFamily)
      const repeatModel = Number(candidate.key === this.lastModelByProvider.get(candidate.provider))
      return 0.50 * quality + 0.30 * speed + 0.10 * spare + 0.10 * age
        - 0.05 * repeatFamily - 0.08 * repeatModel
    }
    ranked.sort((a, b) => rank(a) - rank(b)
      || Number(Boolean(b.preferred)) - Number(Boolean(a.preferred))
      || Number(a.provider === this.lastProvider) - Number(b.provider === this.lastProvider)
      || merit(b) - merit(a) || a.priority - b.priority)
    return ranked[0] || null
  }

  reserve(candidate, externalReserve, probe = false) {
    if (!this.available(candidate) || !externalReserve(candidate.provider)) return null
    const provider = this.providers.get(candidate.provider)
    const model = this.modelState(candidate.key)
    provider.times.push(Date.now())
    if (!this.persist()) return null
    provider.active += 1
    model.active += 1
    if (!probe) {
      model.last = ++this.sequence
      this.lastProvider = candidate.provider
      this.lastModel = candidate.key
      this.lastFamily = this.approved[candidate.key].family
      this.lastModelByProvider.set(candidate.provider, candidate.key)
      this.dispatched += 1
    }
    return { candidate, probe, released: false, admittedAt: Date.now() }
  }

  tryProbe(candidate, externalReserve) {
    if (this.queue.length) return null
    return this.reserve(candidate, externalReserve, true)
  }

  release(lease, result = null) {
    if (!lease || lease.released) return
    lease.released = true
    const { candidate, probe } = lease
    const state = this.providers.get(candidate.provider)
    const model = this.modelState(candidate.key)
    state.active = Math.max(0, state.active - 1)
    model.active = Math.max(0, model.active - 1)
    const status = result?.status
    if (status === 429 || status === 402) {
      const now = Date.now()
      const scope = candidate.provider === 'opencode-go' ? model : state
      // Only a new recovery attempt advances the exponent; overlapping 429s
      // from the same burst extend Retry-After without compounding the streak.
      if (status === 429 && lease.admittedAt >= scope.pauseUntil) {
        scope.rateLimitStreak = Math.min(20, scope.rateLimitStreak + 1)
      }
      const base = Math.min(900_000, (this.approved[candidate.key].rateLimitBaseMs || 60_000) * 2 ** Math.max(0, scope.rateLimitStreak - 1))
      const jittered = Math.min(900_000, Math.round(base * (1 + Math.random() * 0.25)))
      const retryAfter = Number.isFinite(result?.retryAfterMs) ? result.retryAfterMs : 0
      const until = status === 402 ? Infinity : now + Math.max(jittered, retryAfter)
      model.pauseUntil = Math.max(model.pauseUntil, until)
      const anotherGoModelPaused = [...this.models].some(([key, other]) => key !== candidate.key
        && key.startsWith('opencode-go/') && other.pauseUntil > now)
      if (status === 402 || candidate.provider !== 'opencode-go' || anotherGoModelPaused) {
        state.pauseUntil = Math.max(state.pauseUntil, until)
      }
      state.capacity = Math.max(1, Math.floor(state.capacity / 2))
      state.successes = 0
      this.persist()
    }
    if (result && (result.success ?? status === 200)) {
      const scope = candidate.provider === 'opencode-go' ? model : state
      if (scope.rateLimitStreak && lease.admittedAt >= scope.pauseUntil) {
        scope.rateLimitStreak = 0
        this.persist()
      }
    }
    if (!probe && result) {
      model.calls += 1
      const successful = result.success ?? status === 200
      if (successful) {
        if (Number.isFinite(result.latencyMs)) {
          model.latencyMs = model.latencyMs == null ? result.latencyMs : 0.7 * model.latencyMs + 0.3 * result.latencyMs
          if (result.completionTokens > 0 && result.latencyMs > 0) {
            const rate = result.completionTokens * 1000 / result.latencyMs
            model.tokensPerSecond = model.tokensPerSecond == null ? rate : 0.7 * model.tokensPerSecond + 0.3 * rate
          }
        }
        state.successes += 1
        if (state.successes >= 6) {
          state.capacity = Math.min(this.limits[candidate.provider].maxParallel, state.capacity + 1)
          state.successes = 0
        }
      } else {
        model.failures += 1
        state.failed += 1
        state.successes = 0
      }
    }
    this.drain()
  }

  acquire({ candidates, externalReserve, deadline, signal }) {
    if (signal?.aborted) return Promise.resolve({ reason: 'cancelled' })
    if (this.queue.length >= this.maxQueue) return Promise.resolve({ reason: 'queue_full' })
    return new Promise(resolve => {
      const entry = { candidates, externalReserve, deadline, signal, resolve, at: Date.now() }
      entry.onAbort = () => this.drain()
      signal?.addEventListener('abort', entry.onAbort, { once: true })
      this.queue.push(entry)
      this.drain()
    })
  }

  finishEntry(index, result) {
    const [entry] = this.queue.splice(index, 1)
    entry.signal?.removeEventListener('abort', entry.onAbort)
    const waitMs = Date.now() - entry.at
    if (result.lease) {
      this.waitSamples.push(waitMs)
      if (this.waitSamples.length > 200) this.waitSamples.shift()
    } else if (result.reason === 'cancelled') this.cancelled += 1
    else if (result.reason === 'queue_timeout') this.timedOut += 1
    entry.resolve({ ...result, waitMs })
  }

  drain() {
    if (this.draining) return
    this.draining = true
    try {
      let index = 0
      while (index < this.queue.length) {
        const entry = this.queue[index]
        if (entry.signal?.aborted) { this.finishEntry(index, { reason: 'cancelled' }); continue }
        if (Date.now() >= entry.deadline) { this.finishEntry(index, { reason: 'queue_timeout' }); continue }
        let candidate
        try {
          candidate = this.choose(entry.candidates())
        } catch {
          this.logger.warn('FCM queue candidate selection failed')
          this.finishEntry(index, { reason: 'selection_failed' })
          continue
        }
        const lease = candidate && this.reserve(candidate, entry.externalReserve)
        if (lease) { this.finishEntry(index, { candidate, lease }); continue }
        index += 1
      }
    } finally {
      this.draining = false
      if (this.queue.length && !this.timer) {
        this.timer = setTimeout(() => { this.timer = null; this.drain() }, 250)
        this.timer.unref?.()
      }
    }
  }

  snapshot() {
    const samples = [...this.waitSamples].sort((a, b) => a - b)
    const percentile = p => samples.length ? samples[Math.ceil(samples.length * p) - 1] : null
    return {
      queued: this.queue.length, maxQueue: this.maxQueue, dispatched: this.dispatched,
      timedOut: this.timedOut, cancelled: this.cancelled, p50WaitMs: percentile(0.5), p95WaitMs: percentile(0.95),
      providers: Object.fromEntries([...this.providers].map(([key, state]) => {
        this.prune(state)
        return [key, { active: state.active, capacity: state.capacity, rpm: state.times.length, rpmLimit: this.limits[key].rpm,
          paused: Date.now() < state.pauseUntil, pauseUntil: Number.isFinite(state.pauseUntil) ? state.pauseUntil : null, rateLimitStreak: state.rateLimitStreak, paymentBlocked: state.pauseUntil === Infinity, failures: state.failed }]
      })),
      models: Object.fromEntries(Object.entries(this.approved).map(([key, policy]) => {
        const state = this.modelState(key)
        return [key, { ...state, paused: state.pauseUntil > Date.now(), quality: policy.quality }]
      })),
    }
  }
}

