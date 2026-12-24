const redis = require('../models/redis')
const logger = require('../utils/logger')
const requestIdentityService = require('./requestIdentityService')
const config = require('../../config/config')

const USER_AGENT_POOL_KEY = 'claude:user_agent_pool'
const USER_AGENT_POOL_METADATA_KEY = 'claude:user_agent_pool:metadata'
const MAX_POOL_SIZE = 200
const MAX_USER_AGENT_LENGTH = 1024
const MIN_CLAUDE_CODE_VERSION = '2.1.321'
const DEFAULT_CLAUDE_USER_AGENT = `claude-cli/${MIN_CLAUDE_CODE_VERSION} (external, cli)`
const DEFAULT_CONSOLE_USER_AGENT = DEFAULT_CLAUDE_USER_AGENT
const STRICT_THREE_PART_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
const THIRD_PARTY_CLAUDE_MARKER_RE = /\bclaude-(?:[a-z0-9]+-)+3p\b/i

class UserAgentPoolService {
  constructor() {
    this.syncedVersion = null
  }

  isStrictThreePartSemver(version) {
    return typeof version === 'string' && STRICT_THREE_PART_SEMVER_RE.test(version.trim())
  }

  hasClaudeThirdPartyMarker(userAgent) {
    if (typeof userAgent !== 'string' || !userAgent) {
      return false
    }
    return THIRD_PARTY_CLAUDE_MARKER_RE.test(userAgent)
  }

  isPlausibleClaudeCliVersion(version) {
    if (typeof version !== 'string') {
      return false
    }
    const match = version.trim().match(STRICT_THREE_PART_SEMVER_RE)
    if (!match) {
      return false
    }
    const major = Number.parseInt(match[1], 10)
    return Number.isInteger(major) && major >= 1 && major <= 9
  }

  isAcceptableClaudeCodeUserAgent(userAgent) {
    const normalized = this.normalizeUserAgent(userAgent)
    if (!normalized || this.hasClaudeThirdPartyMarker(normalized)) {
      return false
    }
    const match = normalized.match(/^claude-cli\/(\d+\.\d+\.\d+)(?:\s+\([^\r\n]+\))?$/i)
    if (!match) {
      return false
    }
    return this.isPlausibleClaudeCliVersion(match[1])
  }

  sanitizeClaudeOAuthUserAgent(userAgent, fallbackUserAgent = null) {
    const trimmed = this.normalizeUserAgent(userAgent)
    if (!trimmed) {
      return ''
    }
    const fallback = fallbackUserAgent || this.getDefaultClaudeUserAgent()

    if (this.hasClaudeThirdPartyMarker(trimmed)) {
      const cliMatch = trimmed.match(/^claude-cli\/([^\s]+)/i)
      if (cliMatch && this.isPlausibleClaudeCliVersion(cliMatch[1])) {
        return this.normalizeClaudeCodeUserAgent(`claude-cli/${cliMatch[1]} (external, cli)`)
      }
      return fallback
    }

    if (/^claude-cli\//i.test(trimmed)) {
      const tokenMatch = trimmed.match(/^claude-cli\/([^\s]+)/i)
      if (!tokenMatch || !this.isPlausibleClaudeCliVersion(tokenMatch[1])) {
        return fallback
      }
    }

    return this.normalizeClaudeCodeUserAgent(trimmed)
  }

  setSyncedClaudeCodeVersion(version) {
    if (!this.isPlausibleClaudeCliVersion(version)) {
      return null
    }
    const trimmed = version.trim()
    if (this.compareClaudeCodeVersions(trimmed, MIN_CLAUDE_CODE_VERSION) < 0) {
      return null
    }
    if (this.syncedVersion && this.compareClaudeCodeVersions(trimmed, this.syncedVersion) < 0) {
      return this.syncedVersion
    }
    this.syncedVersion = trimmed
    return this.syncedVersion
  }

  getEffectiveMinClaudeCodeVersion() {
    return this.getConfiguredClaudeCodeVersion() || this.syncedVersion || MIN_CLAUDE_CODE_VERSION
  }

  getDefaultClaudeUserAgent() {
    return `claude-cli/${this.getEffectiveMinClaudeCodeVersion()} (external, cli)`
  }

  normalizeUserAgent(userAgent) {
    if (typeof userAgent !== 'string') {
      return ''
    }
    return userAgent.trim().slice(0, MAX_USER_AGENT_LENGTH)
  }

  getConfiguredClaudeCodeVersion() {
    const configured = String(config?.claude?.codeVersion || '').trim()
    return /^\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?$/.test(configured) ? configured : ''
  }

  extractClaudeCodeVersion(userAgent) {
    const match = this.normalizeUserAgent(userAgent).match(
      /claude-cli\/([\d.]+(?:[a-zA-Z0-9-]*)?)/i
    )
    return match ? match[1] : null
  }

  compareClaudeCodeVersions(version1, version2) {
    const parts1 = String(version1 || '')
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0)
    const parts2 = String(version2 || '')
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0)
    for (let index = 0; index < Math.max(parts1.length, parts2.length); index += 1) {
      if ((parts1[index] || 0) > (parts2[index] || 0)) {
        return 1
      }
      if ((parts1[index] || 0) < (parts2[index] || 0)) {
        return -1
      }
    }
    return 0
  }

  normalizeClaudeCodeUserAgent(userAgent) {
    const normalized = this.normalizeUserAgent(userAgent)
    if (!/^claude-cli\/[\w.-]+(?:\s+\(|$)/i.test(normalized)) {
      return normalized
    }

    const currentVersion = this.extractClaudeCodeVersion(normalized)
    if (!currentVersion) {
      return normalized
    }

    const targetVersion = this.getEffectiveMinClaudeCodeVersion()
    const resolvedVersion =
      this.getConfiguredClaudeCodeVersion() ||
      (this.compareClaudeCodeVersions(currentVersion, targetVersion) < 0
        ? targetVersion
        : currentVersion)

    if (resolvedVersion === currentVersion) {
      return normalized
    }
    return normalized.replace(`claude-cli/${currentVersion}`, `claude-cli/${resolvedVersion}`)
  }

  detectPlatform(userAgent, headersOrFingerprint = null) {
    const fingerprint = requestIdentityService.extractStainlessFingerprint(headersOrFingerprint)
    const stainlessOs = String(fingerprint['x-stainless-os'] || '').toLowerCase()
    if (/windows|win32|win64/.test(stainlessOs)) {
      return 'windows'
    }
    if (/mac|darwin|osx/.test(stainlessOs)) {
      return 'mac'
    }
    if (/linux|ubuntu|debian|fedora|centos/.test(stainlessOs)) {
      return 'linux'
    }

    const normalized = this.normalizeUserAgent(userAgent).toLowerCase()
    if (!normalized) {
      return 'unknown'
    }
    if (/windows|win32|win64|windows nt/.test(normalized)) {
      return 'windows'
    }
    if (/macintosh|mac os x|macos|darwin/.test(normalized)) {
      return 'mac'
    }
    if (/linux|x11|ubuntu|debian|fedora|centos/.test(normalized)) {
      return 'linux'
    }
    return 'unknown'
  }

  isClaudeCodeUserAgent(userAgent) {
    const normalized = this.normalizeUserAgent(userAgent)
    return /^claude-cli\/[\w.-]+\s+\([^\r\n]+\)$/i.test(normalized)
  }

  async recordUserAgent(userAgent, clientHeaders = null) {
    const rawNormalized = this.normalizeUserAgent(userAgent)
    // UA 池只接受真实且版本合理的 Claude Code 格式，拒绝浏览器、curl、
    // 第三方 -3p 标记或 999.0.0 等异常版本进入新账号池。
    if (!this.isAcceptableClaudeCodeUserAgent(rawNormalized)) {
      return null
    }
    const normalized = this.normalizeClaudeCodeUserAgent(rawNormalized)

    const stainlessFingerprint = requestIdentityService.extractStainlessFingerprint(clientHeaders)
    const platform = this.detectPlatform(normalized, stainlessFingerprint)
    const captured = {
      userAgent: normalized,
      platform,
      stainlessFingerprint,
      detectionSource:
        stainlessFingerprint['x-stainless-os'] !== undefined ? 'stainless_headers' : 'user_agent',
      lastSeenAt: Date.now()
    }

    try {
      const client = redis.getClientSafe()
      const pipeline = client.pipeline()
      pipeline.zadd(USER_AGENT_POOL_KEY, captured.lastSeenAt, normalized)
      pipeline.hset(USER_AGENT_POOL_METADATA_KEY, normalized, JSON.stringify(captured))
      pipeline.zremrangebyrank(USER_AGENT_POOL_KEY, 0, -(MAX_POOL_SIZE + 1))
      await pipeline.exec()
      return captured
    } catch (error) {
      logger.warn(`⚠️ Failed to record upstream User-Agent: ${error.message}`)
      return captured
    }
  }

  async getLatestUserAgent() {
    try {
      const client = redis.getClientSafe()
      const entries = await client.zrevrange(USER_AGENT_POOL_KEY, 0, 0, 'WITHSCORES')
      if (!entries || entries.length === 0) {
        return null
      }

      const rawUserAgent = entries[0]
      const userAgent = this.sanitizeClaudeOAuthUserAgent(rawUserAgent)
      if (!userAgent) {
        return null
      }

      const metadataRaw = await client.hget(USER_AGENT_POOL_METADATA_KEY, rawUserAgent)
      const metadata = this._parseMetadata(metadataRaw)
      return {
        userAgent,
        platform: metadata?.platform || this.detectPlatform(userAgent),
        stainlessFingerprint: metadata?.stainlessFingerprint || {},
        detectionSource: metadata?.detectionSource || 'user_agent',
        lastSeenAt: Number(entries[1]) || metadata?.lastSeenAt || null
      }
    } catch (error) {
      logger.warn(`⚠️ Failed to read latest User-Agent from pool: ${error.message}`)
      return null
    }
  }

  async listRecentUserAgents(limit = 50) {
    const normalizedLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200)
    try {
      const client = redis.getClientSafe()
      const entries = await client.zrevrange(
        USER_AGENT_POOL_KEY,
        0,
        normalizedLimit - 1,
        'WITHSCORES'
      )
      const items = []
      const observations = []
      const seenUserAgents = new Set()
      for (let index = 0; index < entries.length; index += 2) {
        const rawUserAgent = entries[index]
        const userAgent = this.sanitizeClaudeOAuthUserAgent(rawUserAgent)
        if (!userAgent || seenUserAgents.has(userAgent)) {
          continue
        }
        seenUserAgents.add(userAgent)
        observations.push({
          rawUserAgent,
          userAgent,
          lastSeenAt: Number(entries[index + 1]) || null
        })
      }
      const metadataList =
        observations.length > 0
          ? await client.hmget(
              USER_AGENT_POOL_METADATA_KEY,
              ...observations.map((item) => item.rawUserAgent)
            )
          : []
      for (let index = 0; index < observations.length; index += 1) {
        const observation = observations[index]
        const metadata = this._parseMetadata(metadataList[index])
        items.push({
          userAgent: observation.userAgent,
          platform: metadata?.platform || this.detectPlatform(observation.userAgent),
          stainlessFingerprint: metadata?.stainlessFingerprint || {},
          detectionSource: metadata?.detectionSource || 'user_agent',
          lastSeenAt: observation.lastSeenAt || metadata?.lastSeenAt || null
        })
      }
      return items
    } catch (error) {
      logger.warn(`⚠️ Failed to list User-Agent pool: ${error.message}`)
      return []
    }
  }

  async assignLatestUserAgent(fallbackUserAgent) {
    const latest = await this.getLatestUserAgent()
    if (latest) {
      return latest
    }

    const fallback = fallbackUserAgent || this.getDefaultClaudeUserAgent()
    const userAgent =
      this.sanitizeClaudeOAuthUserAgent(fallback, this.getDefaultClaudeUserAgent()) ||
      this.getDefaultClaudeUserAgent()
    return {
      userAgent,
      platform: this.detectPlatform(userAgent),
      stainlessFingerprint: {},
      detectionSource: 'fallback_default',
      lastSeenAt: null
    }
  }

  _parseMetadata(raw) {
    if (typeof raw !== 'string' || !raw) {
      return null
    }
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch (error) {
      return null
    }
  }
}

module.exports = new UserAgentPoolService()
module.exports.USER_AGENT_POOL_KEY = USER_AGENT_POOL_KEY
module.exports.USER_AGENT_POOL_METADATA_KEY = USER_AGENT_POOL_METADATA_KEY
module.exports.DEFAULT_CLAUDE_USER_AGENT = DEFAULT_CLAUDE_USER_AGENT
module.exports.DEFAULT_CONSOLE_USER_AGENT = DEFAULT_CONSOLE_USER_AGENT
module.exports.MIN_CLAUDE_CODE_VERSION = MIN_CLAUDE_CODE_VERSION
module.exports.THIRD_PARTY_CLAUDE_MARKER_RE = THIRD_PARTY_CLAUDE_MARKER_RE
