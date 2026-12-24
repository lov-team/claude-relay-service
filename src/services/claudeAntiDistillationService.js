const redis = require('../models/redis')
const logger = require('../utils/logger')
const { normalizeClaudeModelId } = require('../utils/claudeRequestCompat')
const { DEFAULT_ANTI_DISTILLATION_CONFIG } = require('../utils/accountNurtureDefaults')
const accountNurtureConfigService = require('./accountNurtureConfigService')

const WINDOW_TTL_SECONDS = 3600

function sanitizeKeySegment(value, fallback = 'default') {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120)
  return cleaned || fallback
}

function normalizeModelSegment(model) {
  const normalized = normalizeClaudeModelId(model)
  return sanitizeKeySegment(normalized || model, 'default')
}

class ClaudeAntiDistillationService {
  isStreamOnlyAccount(account) {
    return account?.streamOnly === true || account?.streamOnly === 'true'
  }

  _resolveSettings(nurtureConfig) {
    const raw = nurtureConfig?.antiDistillation || {}
    const enabled = raw.enabled !== false && raw.enabled !== 'false'
    const parsedWindow = Number.parseInt(raw.windowSize, 10)
    const windowSize =
      Number.isInteger(parsedWindow) && parsedWindow >= 2
        ? parsedWindow
        : DEFAULT_ANTI_DISTILLATION_CONFIG.windowSize
    const parsedThreshold = Number.parseInt(raw.zeroCacheThreshold, 10)
    const zeroCacheThreshold =
      Number.isInteger(parsedThreshold) && parsedThreshold >= 1 && parsedThreshold <= windowSize
        ? parsedThreshold
        : Math.min(DEFAULT_ANTI_DISTILLATION_CONFIG.zeroCacheThreshold, windowSize)
    const parsedPause = Number.parseInt(raw.pauseMinutes, 10)
    const pauseMinutes =
      Number.isInteger(parsedPause) && parsedPause >= 1
        ? parsedPause
        : DEFAULT_ANTI_DISTILLATION_CONFIG.pauseMinutes

    return {
      enabled,
      windowSize,
      zeroCacheThreshold,
      pauseMinutes
    }
  }

  isAntiDistillationEnabledForAccount(account, nurtureConfig) {
    const settings = this._resolveSettings(nurtureConfig)
    if (!settings.enabled) {
      return false
    }
    if (
      account?.antiDistillationEnabled === false ||
      account?.antiDistillationEnabled === 'false'
    ) {
      return false
    }
    return true
  }

  _getRedisClientSafe() {
    if (!redis || typeof redis.getClientSafe !== 'function') {
      return null
    }
    try {
      return redis.getClientSafe() || null
    } catch {
      return null
    }
  }

  async _loadNurtureConfigSafe(nurtureConfig) {
    if (nurtureConfig && typeof nurtureConfig === 'object') {
      return nurtureConfig
    }
    const client = this._getRedisClientSafe()
    if (!client || typeof client.get !== 'function') {
      return null
    }
    if (
      !accountNurtureConfigService ||
      typeof accountNurtureConfigService.getConfig !== 'function'
    ) {
      return null
    }
    try {
      return await accountNurtureConfigService.getConfig()
    } catch {
      return null
    }
  }

  buildWindowKey(apiKeyId, accountId, model) {
    const owner = sanitizeKeySegment(apiKeyId || 'anon', 'anon')
    const acct = sanitizeKeySegment(accountId, 'unknown')
    const normalizedModel = normalizeModelSegment(model)
    return `claude:anti_distill:win:${owner}:${acct}:${normalizedModel}`
  }

  buildPauseKey(apiKeyId, accountId, model) {
    const owner = sanitizeKeySegment(apiKeyId || 'anon', 'anon')
    const acct = sanitizeKeySegment(accountId, 'unknown')
    const normalizedModel = normalizeModelSegment(model)
    return `claude:anti_distill:pause:${owner}:${acct}:${normalizedModel}`
  }

  async checkAccountEligibility({
    account,
    apiKeyId = null,
    model = null,
    isStream = undefined,
    isCountTokens = false,
    nurtureConfig = null
  } = {}) {
    // Backward-compatibility invariant: only enforce when explicitly non-stream and not count_tokens.
    if (isStream !== false || isCountTokens === true) {
      return { eligible: true }
    }

    if (this.isStreamOnlyAccount(account)) {
      return {
        eligible: false,
        reason: 'stream_only',
        recoverableUntilMs: null
      }
    }

    const accountId = account?.id || account?.accountId
    if (!accountId) {
      return { eligible: true }
    }

    const resolvedConfig = await this._loadNurtureConfigSafe(nurtureConfig)
    if (!this.isAntiDistillationEnabledForAccount(account, resolvedConfig)) {
      return { eligible: true }
    }

    const client = this._getRedisClientSafe()
    if (!client) {
      return { eligible: true }
    }

    const pauseKey = this.buildPauseKey(apiKeyId, accountId, model)
    const settings = this._resolveSettings(resolvedConfig)
    const nowMs = Date.now()

    try {
      if (typeof client.get === 'function') {
        const raw = await client.get(pauseKey)
        if (!raw) {
          return { eligible: true }
        }
        let expiresAtMs = null
        try {
          const parsed = JSON.parse(raw)
          const candidateMs = Date.parse(parsed?.expiresAt || '')
          if (Number.isFinite(candidateMs)) {
            if (candidateMs <= nowMs) {
              return { eligible: true }
            }
            expiresAtMs = candidateMs
          }
        } catch {
          // non-JSON value treated as active pause
        }

        if (expiresAtMs === null && typeof client.ttl === 'function') {
          const ttl = await client.ttl(pauseKey)
          if (Number.isFinite(ttl) && ttl > 0) {
            expiresAtMs = nowMs + ttl * 1000
          } else if (ttl === -2) {
            return { eligible: true }
          }
        }

        return {
          eligible: false,
          reason: 'anti_distillation_paused',
          recoverableUntilMs: expiresAtMs || nowMs + settings.pauseMinutes * 60 * 1000
        }
      }

      if (typeof client.ttl === 'function') {
        const ttl = await client.ttl(pauseKey)
        if (Number.isFinite(ttl) && ttl > 0) {
          return {
            eligible: false,
            reason: 'anti_distillation_paused',
            recoverableUntilMs: nowMs + ttl * 1000
          }
        }
      }

      return { eligible: true }
    } catch (error) {
      logger.warn(
        `⚠️ [AntiDistillation] Failed to check pause state for account ${accountId}: ${error.message}`
      )
      return { eligible: true }
    }
  }

  async _isPauseAlreadyActive(client, pauseKey, nowMs) {
    if (typeof client.ttl === 'function') {
      const existingTtl = await client.ttl(pauseKey)
      if (Number.isFinite(existingTtl) && existingTtl > 0) {
        return true
      }
      if (existingTtl === -2) {
        return false
      }
    }
    if (typeof client.get === 'function') {
      const raw = await client.get(pauseKey)
      if (!raw) {
        return false
      }
      try {
        const parsed = JSON.parse(raw)
        const expiresAtMs = Date.parse(parsed?.expiresAt || '')
        if (Number.isFinite(expiresAtMs)) {
          return expiresAtMs > nowMs
        }
      } catch {
        // non-JSON active marker
      }
      return true
    }
    return false
  }

  async observeNonStreamUsage({
    apiKeyData = null,
    account = null,
    accountId = null,
    accountType = null,
    model = null,
    isStream = undefined,
    isCountTokens = false,
    usage = null,
    nurtureConfig = null
  } = {}) {
    if (
      accountType !== 'claude-official' ||
      isStream !== false ||
      isCountTokens === true ||
      !usage ||
      typeof usage !== 'object'
    ) {
      return { observed: false }
    }

    const resolvedAccountId = accountId || account?.id || account?.accountId
    if (!resolvedAccountId) {
      return { observed: false }
    }

    const inputTokens = Number(usage.input_tokens) || 0
    const cacheReadTokens = Number(usage.cache_read_input_tokens) || 0
    const cacheCreationTokens =
      Number(usage.cache_creation_input_tokens) ||
      (Number(usage.cache_creation?.ephemeral_5m_input_tokens) || 0) +
        (Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0)
    const totalInputTokens = inputTokens + cacheReadTokens + cacheCreationTokens
    if (totalInputTokens <= 0) {
      return { observed: false, reason: 'zero_input_tokens' }
    }

    const resolvedConfig = await this._loadNurtureConfigSafe(nurtureConfig)
    if (!this.isAntiDistillationEnabledForAccount(account, resolvedConfig)) {
      return { observed: false, reason: 'disabled' }
    }

    const client = this._getRedisClientSafe()
    if (!client) {
      return { observed: false, reason: 'redis_unavailable' }
    }

    const settings = this._resolveSettings(resolvedConfig)
    const apiKeyId = apiKeyData?.id || null
    const winKey = this.buildWindowKey(apiKeyId, resolvedAccountId, model)
    const pauseKey = this.buildPauseKey(apiKeyId, resolvedAccountId, model)
    const sample = cacheReadTokens === 0 ? '1' : '0'

    try {
      let samples = null
      if (typeof client.lpush === 'function' && typeof client.lrange === 'function') {
        await client.lpush(winKey, sample)
        if (typeof client.ltrim === 'function') {
          await client.ltrim(winKey, 0, settings.windowSize - 1)
        }
        if (typeof client.expire === 'function') {
          await client.expire(winKey, WINDOW_TTL_SECONDS)
        }
        samples = await client.lrange(winKey, 0, settings.windowSize - 1)
      } else if (
        typeof client.get === 'function' &&
        (typeof client.setex === 'function' || typeof client.set === 'function')
      ) {
        let current = []
        const existingRaw = await client.get(winKey)
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw)
            if (Array.isArray(parsed)) {
              current = parsed
            }
          } catch {
            current = []
          }
        }
        samples = [sample, ...current].slice(0, settings.windowSize)
        const serialized = JSON.stringify(samples)
        if (typeof client.setex === 'function') {
          await client.setex(winKey, WINDOW_TTL_SECONDS, serialized)
        } else {
          await client.set(winKey, serialized, 'EX', WINDOW_TTL_SECONDS)
        }
      } else {
        return { observed: false, reason: 'redis_methods_unavailable' }
      }

      if (!Array.isArray(samples)) {
        return { observed: false }
      }

      const sampleCount = samples.length
      const zeroCacheCount = samples.filter(
        (entry) => entry === '1' || entry === 1 || entry === true
      ).length

      if (sampleCount < settings.windowSize || zeroCacheCount < settings.zeroCacheThreshold) {
        return {
          observed: true,
          paused: false,
          zeroCacheCount,
          sampleCount
        }
      }

      const nowMs = Date.now()
      const alreadyPaused = await this._isPauseAlreadyActive(client, pauseKey, nowMs)
      if (alreadyPaused) {
        return {
          observed: true,
          paused: true,
          newlyPaused: false,
          zeroCacheCount,
          sampleCount
        }
      }

      const pauseSeconds = settings.pauseMinutes * 60
      const expiresAt = new Date(nowMs + pauseSeconds * 1000).toISOString()
      const pauseRecord = JSON.stringify({
        reason: 'anti_distillation_zero_cache_burst',
        zeroCacheCount,
        sampleCount,
        windowSize: settings.windowSize,
        zeroCacheThreshold: settings.zeroCacheThreshold,
        pauseSeconds,
        pausedAt: new Date(nowMs).toISOString(),
        expiresAt
      })

      if (typeof client.setex === 'function') {
        await client.setex(pauseKey, pauseSeconds, pauseRecord)
      } else if (typeof client.set === 'function') {
        await client.set(pauseKey, pauseRecord, 'EX', pauseSeconds)
      } else {
        return { observed: true, paused: false, zeroCacheCount, sampleCount }
      }

      logger.warn(
        `🛡️ [AntiDistillation] Paused non-stream routing for account ${resolvedAccountId} (key=${apiKeyId || 'anon'}, model=${normalizeModelSegment(model)}) for ${settings.pauseMinutes}m after ${zeroCacheCount}/${sampleCount} zero-cache responses`
      )

      return {
        observed: true,
        paused: true,
        newlyPaused: true,
        zeroCacheCount,
        sampleCount,
        pauseSeconds,
        expiresAt
      }
    } catch (error) {
      logger.warn(
        `⚠️ [AntiDistillation] Failed to observe non-stream usage for account ${resolvedAccountId}: ${error.message}`
      )
      return { observed: false }
    }
  }
}

module.exports = new ClaudeAntiDistillationService()
module.exports.DEFAULT_ANTI_DISTILLATION_CONFIG = DEFAULT_ANTI_DISTILLATION_CONFIG
