const redis = require('../models/redis')
const config = require('../../config/config')
const logger = require('../utils/logger')
const {
  deriveSessionBlockKeys,
  redactSafeguardEvidence
} = require('../utils/claudeSafeguardDetector')

const DEFAULT_SAFEGUARD_SESSION_BLOCK_TTL_SECONDS = 1800
const BLOCKED_SESSION_ERROR_MESSAGE =
  'This session is blocked after an upstream refusal or safety policy trigger; start a new session to continue.'

class ClaudeSafeguardService {
  isEnabled() {
    if (config?.claude?.safeguardSessionBlockEnabled === false) {
      return false
    }
    if (process.env.CLAUDE_SAFEGUARD_SESSION_BLOCK_ENABLED === 'false') {
      return false
    }
    return true
  }

  getTtlSeconds() {
    const configured = Number(config?.claude?.safeguardSessionBlockTtlSeconds)
    if (Number.isFinite(configured) && configured > 0) {
      return Math.floor(configured)
    }
    const envVal = Number.parseInt(process.env.CLAUDE_SAFEGUARD_SESSION_BLOCK_TTL_SECONDS || '', 10)
    if (Number.isFinite(envVal) && envVal > 0) {
      return envVal
    }
    return DEFAULT_SAFEGUARD_SESSION_BLOCK_TTL_SECONDS
  }

  _getRedisClientSafe() {
    if (!redis || typeof redis.getClientSafe !== 'function') {
      return null
    }
    try {
      return redis.getClientSafe()
    } catch {
      return null
    }
  }

  buildBlockedHttpResponse(matchedKey = null) {
    return {
      blocked: true,
      statusCode: 403,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'policy_error',
          code: 'claude_session_safeguard_blocked',
          message: BLOCKED_SESSION_ERROR_MESSAGE
        }
      }),
      matchedKey
    }
  }

  async checkRequestBlocked({
    apiKeyData = null,
    requestBody = null,
    clientHeaders = null,
    sessionHash = null
  } = {}) {
    if (!this.isEnabled()) {
      return { blocked: false }
    }

    const keys = deriveSessionBlockKeys({
      apiKeyId: apiKeyData?.id || null,
      requestBody,
      clientHeaders,
      sessionHash
    })
    if (keys.length === 0) {
      return { blocked: false }
    }

    const client = this._getRedisClientSafe()
    if (!client) {
      return { blocked: false }
    }

    try {
      if (typeof client.mget === 'function') {
        const values = await client.mget(...keys)
        if (Array.isArray(values)) {
          for (let i = 0; i < keys.length; i += 1) {
            if (values[i]) {
              return this.buildBlockedHttpResponse(keys[i])
            }
          }
        }
        return { blocked: false }
      }

      if (typeof client.get === 'function') {
        for (const key of keys) {
          const val = await client.get(key)
          if (val) {
            return this.buildBlockedHttpResponse(key)
          }
        }
      }
      return { blocked: false }
    } catch (error) {
      logger.warn(`⚠️ [ClaudeSafeguard] Failed to check session block state: ${error.message}`)
      return { blocked: false }
    }
  }

  async recordSafeguardBlock({
    apiKeyData = null,
    requestBody = null,
    clientHeaders = null,
    sessionHash = null,
    verdict = null,
    accountId = null
  } = {}) {
    if (!this.isEnabled() || !verdict?.blocked) {
      return { recorded: false }
    }

    const keys = deriveSessionBlockKeys({
      apiKeyId: apiKeyData?.id || null,
      requestBody,
      clientHeaders,
      sessionHash
    })
    if (keys.length === 0) {
      return { recorded: false }
    }

    const client = this._getRedisClientSafe()
    if (!client) {
      return { recorded: false }
    }

    const ttlSeconds = this.getTtlSeconds()
    const entry = JSON.stringify({
      kind: verdict.kind,
      category: verdict.category || verdict.kind,
      statusCode: verdict.statusCode || null,
      message: redactSafeguardEvidence(verdict.message || ''),
      accountId: accountId || null,
      blockedAt: new Date().toISOString(),
      ttlSeconds
    })

    try {
      if (typeof client.setex === 'function') {
        for (const key of keys) {
          await client.setex(key, ttlSeconds, entry)
        }
        return { recorded: true, keys, ttlSeconds }
      }
      if (typeof client.set === 'function') {
        for (const key of keys) {
          await client.set(key, entry, 'EX', ttlSeconds)
        }
        return { recorded: true, keys, ttlSeconds }
      }
      return { recorded: false }
    } catch (error) {
      logger.warn(`⚠️ [ClaudeSafeguard] Failed to record session block: ${error.message}`)
      return { recorded: false }
    }
  }
}

module.exports = new ClaudeSafeguardService()
module.exports.DEFAULT_SAFEGUARD_SESSION_BLOCK_TTL_SECONDS =
  DEFAULT_SAFEGUARD_SESSION_BLOCK_TTL_SECONDS
module.exports.BLOCKED_SESSION_ERROR_MESSAGE = BLOCKED_SESSION_ERROR_MESSAGE
