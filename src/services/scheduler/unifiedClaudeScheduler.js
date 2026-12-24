const claudeAccountService = require('../account/claudeAccountService')
const claudeAccountNurtureService = require('../account/claudeAccountNurtureService')
const claudeConsoleAccountService = require('../account/claudeConsoleAccountService')
const bedrockAccountService = require('../account/bedrockAccountService')
const ccrAccountService = require('../account/ccrAccountService')
const accountGroupService = require('../accountGroupService')
const redis = require('../../models/redis')
const logger = require('../../utils/logger')
const {
  parseVendorPrefixedModel,
  isOpus45OrNewer,
  getRateLimitModelFamily
} = require('../../utils/modelHelper')
const { isSchedulable, sortAccountsByPriority } = require('../../utils/commonHelper')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const config = require('../../../config/config')
const userAgentPoolService = require('../userAgentPoolService')
const claudeAntiDistillationService = require('../claudeAntiDistillationService')
const accountNurtureConfigService = require('../accountNurtureConfigService')

const MAX_USAGE_SNAPSHOT_STALE_MS = 24 * 60 * 60 * 1000
const HEADROOM_TIE_BREAK_MIN_DIFF_PERCENT = 5
const TRANSIENT_403_SOFT_DEPRIORITIZE_MS = 15 * 1000

/**
 * Check if account is Pro (not Max)
 *
 * ACCOUNT TYPE LOGIC (as of 2025-12-05):
 * Pro accounts can be identified by either:
 *   1. API real-time data: hasClaudePro=true && hasClaudeMax=false
 *   2. Local config data: accountType='claude_pro'
 *
 * Account type restrictions for Opus models:
 *   - Free account: No Opus access at all
 *   - Pro account: Only Opus 4.5+ (new versions)
 *   - Max account: All Opus versions (legacy 3.x, 4.0, 4.1 and new 4.5+)
 *
 * Compatible with both API real-time data (hasClaudePro) and local config (accountType)
 * @param {Object} info - Subscription info object
 * @returns {boolean} - true if Pro account (not Free, not Max)
 */
function isProAccount(info) {
  // API real-time status takes priority
  if (info.hasClaudePro === true && info.hasClaudeMax !== true) {
    return true
  }
  // Local configured account type
  return info.accountType === 'claude_pro'
}

function normalizeExcludeAccountIds(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return new Set()
  }
  return new Set(value.map((id) => String(id || '').trim()).filter(Boolean))
}

class UnifiedClaudeScheduler {
  constructor() {
    this.SESSION_MAPPING_PREFIX = 'unified_claude_session_mapping:'
    this.recentTransient403Until = new Map()
  }

  markRecentTransient403(
    accountId,
    ttlMs = TRANSIENT_403_SOFT_DEPRIORITIZE_MS,
    nowMs = Date.now()
  ) {
    const durationMs = Number(ttlMs)
    if (!accountId || !Number.isFinite(durationMs) || durationMs <= 0) {
      return
    }
    for (const [key, until] of this.recentTransient403Until.entries()) {
      if (until <= nowMs) {
        this.recentTransient403Until.delete(key)
      }
    }
    this.recentTransient403Until.set(String(accountId), nowMs + durationMs)
  }

  clearRecentTransient403(accountId) {
    if (!accountId) {
      return
    }
    this.recentTransient403Until.delete(String(accountId))
  }

  hasRecentTransient403(accountId, nowMs = Date.now()) {
    if (!accountId) {
      return false
    }
    const key = String(accountId)
    const until = this.recentTransient403Until.get(key)
    if (until === undefined) {
      return false
    }
    if (until <= nowMs) {
      this.recentTransient403Until.delete(key)
      return false
    }
    return true
  }

  _preferWithoutRecentTransient403(accounts, nowMs = Date.now()) {
    if (
      !Array.isArray(accounts) ||
      accounts.length <= 1 ||
      this.recentTransient403Until.size === 0
    ) {
      return accounts
    }
    const preferred = accounts.filter(
      (acc) => !this.hasRecentTransient403(acc?.accountId || acc?.id, nowMs)
    )
    return preferred.length > 0 ? preferred : accounts
  }

  _preferSamePlatform(accounts, requestPlatform) {
    if (!Array.isArray(accounts) || requestPlatform === 'unknown') {
      return accounts
    }

    const matchedAccounts = accounts.filter((account) => {
      const accountPlatform =
        account.userAgentPlatform || userAgentPoolService.detectPlatform(account.userAgent)
      return accountPlatform === requestPlatform
    })

    return matchedAccounts.length > 0 ? matchedAccounts : accounts
  }

  async _loadNurtureConfigSafe() {
    try {
      const client = typeof redis.getClientSafe === 'function' ? redis.getClientSafe() : null
      if (!client || typeof client.get !== 'function') {
        return null
      }
      if (
        !accountNurtureConfigService ||
        typeof accountNurtureConfigService.getConfig !== 'function'
      ) {
        return null
      }
      return await accountNurtureConfigService.getConfig()
    } catch {
      return null
    }
  }

  _extractAccountLiveUtilization(account, nowMs = Date.now()) {
    if (!account || typeof account !== 'object') {
      return null
    }

    const parseFinitePercent = (val) => {
      if (val === null || val === undefined || val === '') {
        return null
      }
      const num = Number(val)
      return Number.isFinite(num) && num >= 0 ? num : null
    }

    const isWindowActive = (resetsAt) => {
      if (!resetsAt) {
        return true
      }
      const resetMs = Date.parse(resetsAt)
      return !Number.isFinite(resetMs) || resetMs > nowMs
    }

    const isSnapshotFresh = (updatedAt) => {
      if (!updatedAt) {
        return true
      }
      const updatedMs = Date.parse(updatedAt)
      if (!Number.isFinite(updatedMs)) {
        return false
      }
      return nowMs - updatedMs <= MAX_USAGE_SNAPSHOT_STALE_MS
    }

    let usageObj = null
    if (typeof account.claudeUsage === 'string' && account.claudeUsage.trim()) {
      try {
        const parsed = JSON.parse(account.claudeUsage)
        if (parsed && typeof parsed === 'object') {
          usageObj = parsed
        } else {
          return null
        }
      } catch {
        return null
      }
    } else if (account.claudeUsage && typeof account.claudeUsage === 'object') {
      usageObj = account.claudeUsage
    }

    const values = []
    if (usageObj) {
      if (!isSnapshotFresh(usageObj.updatedAt || account.claudeUsageUpdatedAt)) {
        return null
      }
      const fiveHour = usageObj.fiveHour || usageObj.five_hour
      const sevenDay = usageObj.sevenDay || usageObj.seven_day
      if (fiveHour && isWindowActive(fiveHour.resetsAt || fiveHour.resets_at)) {
        const util5h = parseFinitePercent(fiveHour.utilization)
        if (util5h !== null) {
          values.push(util5h)
        }
      }
      if (sevenDay && isWindowActive(sevenDay.resetsAt || sevenDay.resets_at)) {
        const util7d = parseFinitePercent(sevenDay.utilization)
        if (util7d !== null) {
          values.push(util7d)
        }
      }
    } else if (isSnapshotFresh(account.claudeUsageUpdatedAt)) {
      if (isWindowActive(account.claudeFiveHourResetsAt)) {
        const util5h = parseFinitePercent(account.claudeFiveHourUtilization)
        if (util5h !== null) {
          values.push(util5h)
        }
      }
      if (isWindowActive(account.claudeSevenDayResetsAt)) {
        const util7d = parseFinitePercent(account.claudeSevenDayUtilization)
        if (util7d !== null) {
          values.push(util7d)
        }
      }
    }

    return values.length > 0 ? Math.max(...values) : null
  }

  _resolveSwitchAtUsagePercent(account, nurtureConfig = null) {
    const raw =
      account?.switchAtUsagePercent !== undefined &&
      account?.switchAtUsagePercent !== null &&
      account?.switchAtUsagePercent !== ''
        ? account.switchAtUsagePercent
        : nurtureConfig?.switchAtUsagePercent
    if (raw === undefined || raw === null || raw === '') {
      return null
    }
    const num = Number(raw)
    if (!Number.isInteger(num) || num < 1 || num > 99) {
      return null
    }
    return num
  }

  _filterBySoftUsageThreshold(accounts, nurtureConfig = null, nowMs = Date.now()) {
    if (!Array.isArray(accounts) || accounts.length <= 1) {
      return accounts
    }

    const underThreshold = accounts.filter((account) => {
      const threshold = this._resolveSwitchAtUsagePercent(account, nurtureConfig)
      if (threshold === null) {
        return true
      }
      const util = this._extractAccountLiveUtilization(account, nowMs)
      if (util === null) {
        return true
      }
      return util < threshold
    })

    return underThreshold.length > 0 ? underThreshold : accounts
  }

  _sortAccountsWithHeadroomTieBreak(accounts, nowMs = Date.now()) {
    const baseSorted = sortAccountsByPriority(accounts)
    if (!Array.isArray(baseSorted) || baseSorted.length <= 1) {
      return baseSorted
    }

    const utilByAccount = new Map()
    let numericCount = 0
    for (const acc of baseSorted) {
      const util = this._extractAccountLiveUtilization(acc, nowMs)
      utilByAccount.set(acc, util)
      if (util !== null) {
        numericCount += 1
      }
    }
    let ordered = baseSorted
    if (numericCount >= 2) {
      const result = []
      let idx = 0
      while (idx < baseSorted.length) {
        const groupPriority = parseInt(baseSorted[idx].priority, 10) || 50
        let end = idx + 1
        while (
          end < baseSorted.length &&
          (parseInt(baseSorted[end].priority, 10) || 50) === groupPriority
        ) {
          end += 1
        }

        const group = baseSorted.slice(idx, end)
        const numericPositions = []
        const numericItems = []
        for (let i = 0; i < group.length; i += 1) {
          if (utilByAccount.get(group[i]) !== null) {
            numericPositions.push(i)
            numericItems.push(group[i])
          }
        }

        if (numericItems.length >= 2) {
          const orderedNumeric = this._orderByHeadroomBandsPreservingLru(
            numericItems,
            utilByAccount
          )
          for (let i = 0; i < numericPositions.length; i += 1) {
            group[numericPositions[i]] = orderedNumeric[i]
          }
        }

        result.push(...group)
        idx = end
      }
      ordered = result
    }

    if (this.recentTransient403Until.size === 0) {
      return ordered
    }

    const preferred = []
    const deprioritized = []
    for (const acc of ordered) {
      if (this.hasRecentTransient403(acc?.accountId || acc?.id, nowMs)) {
        deprioritized.push(acc)
      } else {
        preferred.push(acc)
      }
    }

    if (preferred.length > 0 && deprioritized.length > 0) {
      return [...preferred, ...deprioritized]
    }
    return ordered
  }

  _orderByHeadroomBandsPreservingLru(numericItems, utilByAccount) {
    const remaining = [...numericItems]
    const orderedNumeric = []
    while (remaining.length > 0) {
      let bandMin = Infinity
      for (const candidate of remaining) {
        const u = utilByAccount.get(candidate)
        if (u < bandMin) {
          bandMin = u
        }
      }
      const nextRemaining = []
      for (const candidate of remaining) {
        if (utilByAccount.get(candidate) - bandMin < HEADROOM_TIE_BREAK_MIN_DIFF_PERCENT) {
          orderedNumeric.push(candidate)
        } else {
          nextRemaining.push(candidate)
        }
      }
      remaining.splice(0, remaining.length, ...nextRemaining)
    }
    return orderedNumeric
  }

  async isNurtureBlocked(accountId) {
    const evaluation = await claudeAccountNurtureService.evaluate(accountId)
    if (evaluation.blocked) {
      await claudeAccountNurtureService.recordBlocked(accountId, evaluation)
      return evaluation
    }
    return null
  }

  _throwDedicatedNurtureError(accountId, evaluation) {
    throw claudeAccountNurtureService.createDedicatedNurtureLimitedError(accountId, evaluation)
  }

  _throwAllNurtureLimitedError(evaluation) {
    throw claudeAccountNurtureService.createAllNurtureLimitedError(evaluation)
  }

  _throwAllTemporarilyUnavailableError(retryAfterSeconds, temporaryUnavailableUntil = null) {
    const normalizedRetryAfterSeconds = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 1))
    const error = new Error('All available Claude accounts are temporarily unavailable')
    error.code = 'CLAUDE_ALL_TEMPORARILY_UNAVAILABLE'
    // 429 而不是 503：new-api 会按 503 自动禁用渠道，临时冷却只应换渠道重试。
    error.statusCode = 429
    error.retryAfterSeconds = normalizedRetryAfterSeconds
    error.temporaryUnavailableUntil =
      temporaryUnavailableUntil ||
      new Date(Date.now() + normalizedRetryAfterSeconds * 1000).toISOString()
    throw error
  }

  _throwAllRateLimitedError({
    nurtureBlockedCount = 0,
    nonNurtureExcludedCount = 0,
    earliestRecoveryAtMs = null
  } = {}) {
    const error = new Error(
      'All eligible Claude accounts are temporarily rate limited or waiting to recover'
    )
    error.code = 'CLAUDE_ALL_RATE_LIMITED'
    error.statusCode = 429
    // 精准恢复：Retry-After 取「最快恢复的账号」的剩余冷却，让上游 new-api
    // 按真实到期时间冷却渠道，而不是固定猜一个窗口。
    if (Number.isFinite(earliestRecoveryAtMs) && earliestRecoveryAtMs > Date.now()) {
      error.retryAfterSeconds = Math.ceil((earliestRecoveryAtMs - Date.now()) / 1000)
      error.retryAt = new Date(earliestRecoveryAtMs).toISOString()
    } else {
      error.retryAfterSeconds = 30
      error.retryAt = null
    }
    error.nurtureBlockedCount = nurtureBlockedCount
    error.nonNurtureExcludedCount = nonNurtureExcludedCount
    throw error
  }

  // 账号可恢复原因对应的恢复时刻（毫秒）。用于向 429 响应提供
  // 「最快恢复的账号」的精准 Retry-After。
  _accountRecoverableUntilMs(account, { family = null } = {}) {
    if (!account) {
      return null
    }
    const candidates = []
    if (account.rateLimitAutoStopped === 'true' || account.rateLimitAutoStopped === true) {
      candidates.push(Date.parse(account.rateLimitEndAt || ''))
    }
    if (account.fiveHourAutoStopped === 'true' || account.fiveHourAutoStopped === true) {
      candidates.push(Date.parse(account.sessionWindowEnd || ''))
    }
    if (family) {
      candidates.push(Date.parse(account[`${family}RateLimitEndAt`] || ''))
    } else {
      candidates.push(Date.parse(account.rateLimitEndAt || ''))
    }
    const now = Date.now()
    const valid = candidates.filter((ms) => Number.isFinite(ms) && ms > now)
    return valid.length ? Math.min(...valid) : null
  }

  _throwNoAvailableAccountsError(detail = '') {
    // 账号池已无任何可调度账号（被封禁/未授权/停用），且不属于临时不可用、
    // 限流或养号护栏场景：回可重试 429，让上游 new-api 判定渠道失效并自动禁用，
    // 避免落到兜底 500「Relay service error」导致渠道保持启用并持续失败。
    const error = new Error(`No Claude accounts available in pool${detail ? `: ${detail}` : ''}`)
    error.code = 'CLAUDE_NO_ACCOUNTS_AVAILABLE'
    error.statusCode = 429
    error.retryAfterSeconds = 30
    throw error
  }

  _shouldEvaluateAutoStoppedNurtureAccount(account, accountType = 'claude-official') {
    return (
      accountType === 'claude-official' &&
      !isSchedulable(account?.schedulable) &&
      (account?.fiveHourAutoStopped === true || account?.fiveHourAutoStopped === 'true') &&
      (account?.nurtureEnabled === true || account?.nurtureEnabled === 'true')
    )
  }

  // 🔍 检查账户是否支持请求的模型
  _isModelSupportedByAccount(account, accountType, requestedModel, context = '') {
    if (!requestedModel) {
      return true // 没有指定模型时，默认支持
    }

    // Claude OAuth 账户的模型检查
    if (accountType === 'claude-official') {
      // 1. 首先检查是否为 Claude 官方支持的模型
      // Claude Official API 只支持 Anthropic 自己的模型,不支持第三方模型(如 deepseek-chat)
      const isClaudeOfficialModel =
        requestedModel.startsWith('claude-') ||
        requestedModel.includes('claude') ||
        requestedModel.includes('sonnet') ||
        requestedModel.includes('opus') ||
        requestedModel.includes('haiku')

      if (!isClaudeOfficialModel) {
        logger.info(
          `🚫 Claude official account ${account.name} does not support non-Claude model ${requestedModel}${context ? ` ${context}` : ''}`
        )
        return false
      }

      // 2. Opus model subscription level check
      // VERSION RESTRICTION LOGIC:
      // - Free: No Opus models
      // - Pro: Only Opus 4.5+ (isOpus45OrNewer = true)
      // - Max: All Opus versions
      if (requestedModel.toLowerCase().includes('opus')) {
        const isNewOpus = isOpus45OrNewer(requestedModel)

        if (account.subscriptionInfo) {
          try {
            const info =
              typeof account.subscriptionInfo === 'string'
                ? JSON.parse(account.subscriptionInfo)
                : account.subscriptionInfo

            // Free account: does not support any Opus model
            if (info.accountType === 'free') {
              logger.info(
                `🚫 Claude account ${account.name} (Free) does not support Opus model${context ? ` ${context}` : ''}`
              )
              return false
            }

            // Pro account: only supports Opus 4.5+
            // Reject legacy Opus (3.x, 4.0-4.4) but allow new Opus (4.5+)
            if (isProAccount(info)) {
              if (!isNewOpus) {
                logger.info(
                  `🚫 Claude account ${account.name} (Pro) does not support legacy Opus model${context ? ` ${context}` : ''}`
                )
                return false
              }
              // Opus 4.5+ supported
              return true
            }

            // Max account: supports all Opus versions (no restriction)
          } catch (e) {
            // Parse failed, assume legacy data (Max), default support
            logger.debug(
              `Account ${account.name} has invalid subscriptionInfo${context ? ` ${context}` : ''}, assuming Max`
            )
          }
        }
        // Account without subscription info, default to supported (legacy data compatibility)
      }
    }

    // Claude Console 账户的模型支持检查
    if (accountType === 'claude-console' && account.supportedModels) {
      // 兼容旧格式（数组）和新格式（对象）
      if (Array.isArray(account.supportedModels)) {
        // 旧格式：数组
        if (
          account.supportedModels.length > 0 &&
          !account.supportedModels.includes(requestedModel)
        ) {
          logger.info(
            `🚫 Claude Console account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      } else if (typeof account.supportedModels === 'object') {
        // 新格式：映射表
        if (
          Object.keys(account.supportedModels).length > 0 &&
          !claudeConsoleAccountService.isModelSupported(account.supportedModels, requestedModel)
        ) {
          logger.info(
            `🚫 Claude Console account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      }
    }

    // CCR 账户的模型支持检查
    if (accountType === 'ccr' && account.supportedModels) {
      // 兼容旧格式（数组）和新格式（对象）
      if (Array.isArray(account.supportedModels)) {
        // 旧格式：数组
        if (
          account.supportedModels.length > 0 &&
          !account.supportedModels.includes(requestedModel)
        ) {
          logger.info(
            `🚫 CCR account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      } else if (typeof account.supportedModels === 'object') {
        // 新格式：映射表
        if (
          Object.keys(account.supportedModels).length > 0 &&
          !ccrAccountService.isModelSupported(account.supportedModels, requestedModel)
        ) {
          logger.info(
            `🚫 CCR account ${account.name} does not support model ${requestedModel}${context ? ` ${context}` : ''}`
          )
          return false
        }
      }
    }

    return true
  }

  // 🎯 统一调度Claude账号（官方和Console）
  async selectAccountForApiKey(
    apiKeyData,
    sessionHash = null,
    requestedModel = null,
    forcedAccount = null,
    clientIdentity = '',
    options = {}
  ) {
    const excludeAccountIds = normalizeExcludeAccountIds(options?.excludeAccountIds)
    try {
      const clientHeaders =
        clientIdentity && typeof clientIdentity === 'object'
          ? clientIdentity
          : { 'user-agent': clientIdentity }
      const clientUserAgent =
        clientHeaders['user-agent'] ||
        clientHeaders['User-Agent'] ||
        clientHeaders['USER-AGENT'] ||
        ''
      // 调度阶段只读取请求平台；UA 池仅在上游成功后写入，避免失败请求污染可分配身份。
      const requestPlatform = userAgentPoolService.detectPlatform(clientUserAgent, clientHeaders)
      // 🔒 如果有强制绑定的账户（全局会话绑定），仅 claude-official 类型受影响
      if (forcedAccount && forcedAccount.accountId && forcedAccount.accountType) {
        // ⚠️ 只有 claude-official 类型账户受全局会话绑定限制
        // 其他类型（bedrock, ccr, claude-console等）忽略绑定，走正常调度
        if (forcedAccount.accountType !== 'claude-official') {
          logger.info(
            `🔗 Session binding ignored for non-official account type: ${forcedAccount.accountType}, proceeding with normal scheduling`
          )
          // 不使用 forcedAccount，继续走下面的正常调度逻辑
        } else {
          // claude-official 类型需要检查可用性并强制使用
          logger.info(
            `🔗 Forced session binding detected: ${forcedAccount.accountId} (${forcedAccount.accountType})`
          )

          const isAvailable = await this._isAccountAvailableForSessionBinding(
            forcedAccount.accountId,
            forcedAccount.accountType,
            requestedModel
          )

          if (isAvailable) {
            logger.info(
              `✅ Using forced session binding account: ${forcedAccount.accountId} (${forcedAccount.accountType})`
            )
            return {
              accountId: forcedAccount.accountId,
              accountType: forcedAccount.accountType
            }
          } else {
            // 绑定账户不可用，抛出特定错误（不 fallback）
            logger.warn(
              `❌ Forced session binding account unavailable: ${forcedAccount.accountId} (${forcedAccount.accountType})`
            )
            const error = new Error('Session binding account unavailable')
            error.code = 'SESSION_BINDING_ACCOUNT_UNAVAILABLE'
            error.accountId = forcedAccount.accountId
            error.accountType = forcedAccount.accountType
            throw error
          }
        }
      }

      // 解析供应商前缀
      const { vendor, baseModel } = parseVendorPrefixedModel(requestedModel)
      const effectiveModel = vendor === 'ccr' ? baseModel : requestedModel

      logger.debug(
        `🔍 Model parsing - Original: ${requestedModel}, Vendor: ${vendor}, Effective: ${effectiveModel}`
      )
      // 请求模型所属的限流家族（opus/sonnet/haiku/fable）；null 表示未知模型
      const requestedModelFamily = getRateLimitModelFamily(effectiveModel)

      // 如果是 CCR 前缀，只在 CCR 账户池中选择
      if (vendor === 'ccr') {
        logger.info(`🎯 CCR vendor prefix detected, routing to CCR accounts only`)
        return await this._selectCcrAccount(apiKeyData, sessionHash, effectiveModel)
      }
      // 如果API Key绑定了专属账户或分组，优先使用
      if (apiKeyData.claudeAccountId) {
        // 检查是否是分组
        if (apiKeyData.claudeAccountId.startsWith('group:')) {
          const groupId = apiKeyData.claudeAccountId.replace('group:', '')
          logger.info(
            `🎯 API key ${apiKeyData.name} is bound to group ${groupId}, selecting from group`
          )
          return await this.selectAccountFromGroup(
            groupId,
            sessionHash,
            effectiveModel,
            vendor === 'ccr',
            requestPlatform,
            excludeAccountIds,
            {
              apiKeyId: apiKeyData?.id || null,
              isStream: options?.isStream,
              isCountTokens: options?.isCountTokens
            }
          )
        }

        // 普通专属账户
        //
        // 专属账号一旦不可用，必须显式报错，绝不能静默回退到共享池，否则
        // 「把 API Key 限定到某个账号」的语义会被破坏（请求会用到别的账号）。
        //
        // 历史 bug：markAccountRateLimited 会同时置 schedulable=false 并写入 temp_unavailable，
        // 而旧代码先判断 temp_unavailable 且仅打日志后继续向下执行，导致
        // CLAUDE_DEDICATED_RATE_LIMITED 永远不会抛出，专属 Key 被静默回退到共享池。
        const boundAccount = await redis.getClaudeAccount(apiKeyData.claudeAccountId)
        const allowDedicatedFallback = config.claude?.dedicatedAccountFallback === true

        const dedicatedUnavailableError = (reason) => {
          const error = new Error(`Dedicated Claude account is unavailable (${reason})`)
          error.code = 'CLAUDE_DEDICATED_UNAVAILABLE'
          error.accountId = apiKeyData.claudeAccountId
          error.reason = reason
          return error
        }

        if (!boundAccount || boundAccount.isActive !== 'true' || boundAccount.status === 'error') {
          logger.warn(
            `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not available (isActive: ${boundAccount?.isActive}, status: ${boundAccount?.status})`
          )
          if (!allowDedicatedFallback) {
            throw dedicatedUnavailableError('inactive_or_error')
          }
        } else {
          // 1) 限流优先判断（必须早于 temp_unavailable / schedulable 判断）
          const rateLimitAutoStopped = boundAccount.rateLimitAutoStopped === 'true'
          const isRateLimited = await claudeAccountService.isAccountRateLimited(boundAccount.id)
          if (isRateLimited || (rateLimitAutoStopped && !isSchedulable(boundAccount.schedulable))) {
            const rateInfo = await claudeAccountService.getAccountRateLimitInfo(boundAccount.id)
            const error = new Error('Dedicated Claude account is rate limited')
            error.code = 'CLAUDE_DEDICATED_RATE_LIMITED'
            error.accountId = boundAccount.id
            error.rateLimitEndAt = rateInfo?.rateLimitEndAt || boundAccount.rateLimitEndAt || null
            throw error
          }

          // 2) 请求模型所属家族的独立限流（opus/sonnet/haiku/fable）
          if (requestedModelFamily) {
            await claudeAccountService.clearExpiredModelRateLimit(
              boundAccount.id,
              requestedModelFamily
            )
            const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
              boundAccount.id,
              requestedModelFamily
            )
            if (isModelRateLimited) {
              const info = await claudeAccountService.getAccountModelRateLimitInfo(
                boundAccount.id,
                requestedModelFamily
              )
              const error = new Error(
                `Dedicated Claude account reached its ${requestedModelFamily} model limit`
              )
              error.code = 'CLAUDE_DEDICATED_RATE_LIMITED'
              error.accountId = boundAccount.id
              error.rateLimitEndAt = info?.resetAt || null
              error.modelFamily = requestedModelFamily
              throw error
            }
          }

          // 3) 养号保护必须早于临时不可用判断，确保自动停调度仍返回明确的 403
          const nurtureEvaluation = await this.isNurtureBlocked(boundAccount.id)
          if (nurtureEvaluation) {
            this._throwDedicatedNurtureError(boundAccount.id, nurtureEvaluation)
          }

          // 4) 临时不可用（5xx / 529 / 超时等短暂抖动）
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            boundAccount.id,
            'claude-official'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Claude OAuth account ${boundAccount.id} is temporarily unavailable`
            )
            if (!allowDedicatedFallback) {
              throw dedicatedUnavailableError('temporarily_unavailable')
            }
          } else if (!isSchedulable(boundAccount.schedulable)) {
            logger.warn(
              `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not schedulable (schedulable: ${boundAccount?.schedulable})`
            )
            if (!allowDedicatedFallback) {
              throw dedicatedUnavailableError('not_schedulable')
            }
          } else {
            if (options?.isStream === false && !options?.isCountTokens) {
              const eligibility = await claudeAntiDistillationService.checkAccountEligibility({
                account: boundAccount,
                apiKeyId: apiKeyData?.id || null,
                model: effectiveModel,
                isStream: options.isStream,
                isCountTokens: options.isCountTokens
              })
              if (!eligibility.eligible) {
                if (eligibility.reason === 'anti_distillation_paused') {
                  this._throwAllRateLimitedError({
                    nonNurtureExcludedCount: 1,
                    earliestRecoveryAtMs: eligibility.recoverableUntilMs
                  })
                }
                if (!allowDedicatedFallback) {
                  throw dedicatedUnavailableError(eligibility.reason)
                }
              }
            }
            logger.info(
              `🎯 Using bound dedicated Claude OAuth account: ${boundAccount.name} (${apiKeyData.claudeAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.claudeAccountId,
              accountType: 'claude-official'
            }
          }
        }
      }

      // 2. 检查Claude Console账户绑定
      if (apiKeyData.claudeConsoleAccountId) {
        const boundConsoleAccount = await claudeConsoleAccountService.getAccount(
          apiKeyData.claudeConsoleAccountId
        )
        if (
          boundConsoleAccount &&
          boundConsoleAccount.isActive === true &&
          boundConsoleAccount.status === 'active' &&
          isSchedulable(boundConsoleAccount.schedulable)
        ) {
          // 检查是否临时不可用
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            boundConsoleAccount.id,
            'claude-console'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Claude Console account ${boundConsoleAccount.id} is temporarily unavailable, falling back to pool`
            )
          } else {
            logger.info(
              `🎯 Using bound dedicated Claude Console account: ${boundConsoleAccount.name} (${apiKeyData.claudeConsoleAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.claudeConsoleAccountId,
              accountType: 'claude-console'
            }
          }
        } else {
          logger.warn(
            `⚠️ Bound Claude Console account ${apiKeyData.claudeConsoleAccountId} is not available (isActive: ${boundConsoleAccount?.isActive}, status: ${boundConsoleAccount?.status}, schedulable: ${boundConsoleAccount?.schedulable}), falling back to pool`
          )
        }
      }

      // 3. 检查Bedrock账户绑定
      if (apiKeyData.bedrockAccountId) {
        const boundBedrockAccountResult = await bedrockAccountService.getAccount(
          apiKeyData.bedrockAccountId
        )
        if (
          boundBedrockAccountResult.success &&
          boundBedrockAccountResult.data.isActive === true &&
          isSchedulable(boundBedrockAccountResult.data.schedulable)
        ) {
          // 检查是否临时不可用
          const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
            apiKeyData.bedrockAccountId,
            'bedrock'
          )
          if (isTempUnavailable) {
            logger.warn(
              `⏱️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is temporarily unavailable, falling back to pool`
            )
          } else {
            logger.info(
              `🎯 Using bound dedicated Bedrock account: ${boundBedrockAccountResult.data.name} (${apiKeyData.bedrockAccountId}) for API key ${apiKeyData.name}`
            )
            return {
              accountId: apiKeyData.bedrockAccountId,
              accountType: 'bedrock'
            }
          }
        } else {
          logger.warn(
            `⚠️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is not available (isActive: ${boundBedrockAccountResult?.data?.isActive}, schedulable: ${boundBedrockAccountResult?.data?.schedulable}), falling back to pool`
          )
        }
      }

      // CCR 账户不支持绑定（仅通过 ccr, 前缀进行 CCR 路由）

      // 如果有会话哈希，检查是否有已映射的账户
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount && excludeAccountIds.has(mappedAccount.accountId)) {
          logger.info(
            `ℹ️ Skipping sticky session mapping ${mappedAccount.accountId}; account was already tried for this request`
          )
          await this._deleteSessionMapping(sessionHash)
        } else if (mappedAccount) {
          // 当本次请求不是 CCR 前缀时，不允许使用指向 CCR 的粘性会话映射
          if (vendor !== 'ccr' && mappedAccount.accountType === 'ccr') {
            logger.info(
              `ℹ️ Skipping CCR sticky session mapping for non-CCR request; removing mapping for session ${sessionHash}`
            )
            await this._deleteSessionMapping(sessionHash)
          } else {
            // 验证映射的账户是否仍然可用
            const isAvailable = await this._isAccountAvailable(
              mappedAccount.accountId,
              mappedAccount.accountType,
              effectiveModel,
              {
                apiKeyId: apiKeyData?.id || null,
                isStream: options?.isStream,
                isCountTokens: options?.isCountTokens
              }
            )
            if (isAvailable) {
              // 🚀 智能会话续期：剩余时间少于14天时自动续期到15天（续期正确的 unified 映射键）
              await this._extendSessionMappingTTL(sessionHash)
              logger.info(
                `🎯 Using sticky session account: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
              )
              return mappedAccount
            } else {
              logger.warn(
                `⚠️ Mapped account ${mappedAccount.accountId} is no longer available, selecting new account`
              )
              await this._deleteSessionMapping(sessionHash)
            }
          }
        }
      }

      // 获取所有可用账户（传递请求的模型进行过滤）
      const availableAccounts = await this._getAllAvailableAccounts(
        apiKeyData,
        effectiveModel,
        false, // 仅前缀才走 CCR：默认池不包含 CCR 账户
        excludeAccountIds,
        options
      )

      if (availableAccounts.length === 0) {
        // _getAllAvailableAccounts 空池时本已抛专用错误码；此处为兜底，
        // 同样回 429（CLAUDE_NO_ACCOUNTS_AVAILABLE）而不是普通 Error 导致的 500。
        if (effectiveModel) {
          this._throwNoAvailableAccountsError(
            `no account supports the requested model: ${effectiveModel}`
          )
        } else {
          this._throwNoAvailableAccountsError('neither official nor console account available')
        }
      }

      const nurtureConfig = await this._loadNurtureConfigSafe()
      const nonTransient403Accounts = this._preferWithoutRecentTransient403(availableAccounts)
      const platformAccounts = this._preferSamePlatform(nonTransient403Accounts, requestPlatform)
      const softFilteredAccounts = this._filterBySoftUsageThreshold(platformAccounts, nurtureConfig)
      const sortedAccounts = this._sortAccountsWithHeadroomTieBreak(softFilteredAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky session mapping: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected account: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority} for API key ${apiKeyData.name}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error('❌ Failed to select account for API key:', error)
      throw error
    }
  }

  // 📋 获取所有可用账户（合并官方和Console）
  async _getAllAvailableAccounts(
    apiKeyData,
    requestedModel = null,
    includeCcr = false,
    excludeAccountIds = new Set(),
    options = {}
  ) {
    const availableAccounts = []
    let nurtureBlockedCount = 0
    let lastNurtureEvaluation = null
    // 因其他可恢复原因（上游限流/模型家族限流/自动停调度待恢复）被排除的账号数。
    // 只要存在这类账号，就不能把整体失败归因到养号护栏上。
    let nonNurtureExcludedCount = 0
    let minTemporaryUnavailableSeconds = null
    let minTemporaryUnavailableUntil = null
    // 「最快恢复的账号」的恢复时刻（毫秒），用于向 429 提供精准 Retry-After
    let earliestRecoveryAtMs = null
    const trackRecoverableUntil = (untilMs) => {
      if (
        Number.isFinite(untilMs) &&
        (earliestRecoveryAtMs === null || untilMs < earliestRecoveryAtMs)
      ) {
        earliestRecoveryAtMs = untilMs
      }
    }
    // 请求模型所属的限流家族（opus/sonnet/haiku/fable）
    const requestedModelFamily = getRateLimitModelFamily(requestedModel)

    // 如果API Key绑定了专属账户，优先返回
    // 1. 检查Claude OAuth账户绑定
    if (apiKeyData.claudeAccountId) {
      const boundAccount = await redis.getClaudeAccount(apiKeyData.claudeAccountId)
      if (
        boundAccount &&
        boundAccount.isActive === 'true' &&
        boundAccount.status !== 'error' &&
        boundAccount.status !== 'blocked' &&
        boundAccount.status !== 'temp_error'
      ) {
        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(boundAccount.id, 'claude-official')) {
          logger.warn(
            `⏱️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is temporarily unavailable in pool selection, falling back to shared pool`
          )
        } else {
          const isRateLimited = await claudeAccountService.isAccountRateLimited(boundAccount.id)
          if (isRateLimited) {
            const rateInfo = await claudeAccountService.getAccountRateLimitInfo(boundAccount.id)
            const error = new Error('Dedicated Claude account is rate limited')
            error.code = 'CLAUDE_DEDICATED_RATE_LIMITED'
            error.accountId = boundAccount.id
            error.rateLimitEndAt = rateInfo?.rateLimitEndAt || boundAccount.rateLimitEndAt || null
            throw error
          }

          const nurtureEvaluation = await this.isNurtureBlocked(boundAccount.id)
          if (nurtureEvaluation) {
            this._throwDedicatedNurtureError(boundAccount.id, nurtureEvaluation)
          }

          // 请求模型所属家族的独立限流（opus/sonnet/haiku/fable）
          const boundModelRateLimited = requestedModelFamily
            ? await claudeAccountService.isAccountModelRateLimited(
                boundAccount.id,
                requestedModelFamily
              )
            : false

          if (boundModelRateLimited) {
            logger.warn(
              `⏱️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} hit its ${requestedModelFamily} limit in pool selection, falling back to shared pool`
            )
          } else if (!isSchedulable(boundAccount.schedulable)) {
            logger.warn(
              `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not schedulable (schedulable: ${boundAccount?.schedulable})`
            )
          } else {
            logger.info(
              `🎯 Using bound dedicated Claude OAuth account: ${boundAccount.name} (${apiKeyData.claudeAccountId})`
            )
            return [
              {
                ...boundAccount,
                accountId: boundAccount.id,
                accountType: 'claude-official',
                priority: parseInt(boundAccount.priority) || 50,
                lastUsedAt: boundAccount.lastUsedAt || '0'
              }
            ]
          }
        }
      } else {
        logger.warn(
          `⚠️ Bound Claude OAuth account ${apiKeyData.claudeAccountId} is not available (isActive: ${boundAccount?.isActive}, status: ${boundAccount?.status})`
        )
      }
    }

    // 2. 检查Claude Console账户绑定
    if (apiKeyData.claudeConsoleAccountId) {
      const boundConsoleAccount = await claudeConsoleAccountService.getAccount(
        apiKeyData.claudeConsoleAccountId
      )
      if (
        boundConsoleAccount &&
        boundConsoleAccount.isActive === true &&
        boundConsoleAccount.status === 'active' &&
        isSchedulable(boundConsoleAccount.schedulable)
      ) {
        // 主动触发一次额度检查
        try {
          await claudeConsoleAccountService.checkQuotaUsage(boundConsoleAccount.id)
        } catch (e) {
          logger.warn(
            `Failed to check quota for bound Claude Console account ${boundConsoleAccount.name}: ${e.message}`
          )
          // 继续使用该账号
        }

        // 检查是否临时不可用
        const isTempUnavailable = await this.isAccountTemporarilyUnavailable(
          boundConsoleAccount.id,
          'claude-console'
        )

        // 检查限流状态和额度状态
        const isRateLimited = await claudeConsoleAccountService.isAccountRateLimited(
          boundConsoleAccount.id
        )
        const isQuotaExceeded = await claudeConsoleAccountService.isAccountQuotaExceeded(
          boundConsoleAccount.id
        )

        if (!isTempUnavailable && !isRateLimited && !isQuotaExceeded) {
          logger.info(
            `🎯 Using bound dedicated Claude Console account: ${boundConsoleAccount.name} (${apiKeyData.claudeConsoleAccountId})`
          )
          return [
            {
              ...boundConsoleAccount,
              accountId: boundConsoleAccount.id,
              accountType: 'claude-console',
              priority: parseInt(boundConsoleAccount.priority) || 50,
              lastUsedAt: boundConsoleAccount.lastUsedAt || '0'
            }
          ]
        }
      } else {
        logger.warn(
          `⚠️ Bound Claude Console account ${apiKeyData.claudeConsoleAccountId} is not available (isActive: ${boundConsoleAccount?.isActive}, status: ${boundConsoleAccount?.status}, schedulable: ${boundConsoleAccount?.schedulable})`
        )
      }
    }

    // 3. 检查Bedrock账户绑定
    if (apiKeyData.bedrockAccountId) {
      const boundBedrockAccountResult = await bedrockAccountService.getAccount(
        apiKeyData.bedrockAccountId
      )
      if (
        boundBedrockAccountResult.success &&
        boundBedrockAccountResult.data.isActive === true &&
        isSchedulable(boundBedrockAccountResult.data.schedulable)
      ) {
        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(apiKeyData.bedrockAccountId, 'bedrock')) {
          logger.warn(
            `⏱️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is temporarily unavailable, falling back to shared pool`
          )
        } else {
          logger.info(
            `🎯 Using bound dedicated Bedrock account: ${boundBedrockAccountResult.data.name} (${apiKeyData.bedrockAccountId})`
          )
          return [
            {
              ...boundBedrockAccountResult.data,
              accountId: boundBedrockAccountResult.data.id,
              accountType: 'bedrock',
              priority: parseInt(boundBedrockAccountResult.data.priority) || 50,
              lastUsedAt: boundBedrockAccountResult.data.lastUsedAt || '0'
            }
          ]
        }
      } else {
        logger.warn(
          `⚠️ Bound Bedrock account ${apiKeyData.bedrockAccountId} is not available (isActive: ${boundBedrockAccountResult?.data?.isActive}, schedulable: ${boundBedrockAccountResult?.data?.schedulable})`
        )
      }
    }

    // 获取官方Claude账户（共享池）
    const enforceAntiDistillation = options?.isStream === false && !options?.isCountTokens
    const nurtureConfigForEligibility = enforceAntiDistillation
      ? await this._loadNurtureConfigSafe()
      : null
    const claudeAccounts = await redis.getAllClaudeAccounts()
    for (const account of claudeAccounts) {
      if (excludeAccountIds.has(account.id)) {
        continue
      }
      if (
        account.isActive === 'true' &&
        account.status !== 'error' &&
        account.status !== 'blocked' &&
        account.status !== 'temp_error' &&
        (account.accountType === 'shared' || !account.accountType) // 兼容旧数据
      ) {
        // 检查模型支持
        if (!this._isModelSupportedByAccount(account, 'claude-official', requestedModel)) {
          continue
        }

        const shouldEvaluateAutoStoppedNurture =
          this._shouldEvaluateAutoStoppedNurtureAccount(account)
        if (!isSchedulable(account.schedulable) && !shouldEvaluateAutoStoppedNurture) {
          if (account.rateLimitAutoStopped === 'true' || account.rateLimitAutoStopped === true) {
            // auto-stopped by upstream rate limit: recoverable, not a nurture block
            nonNurtureExcludedCount += 1
            trackRecoverableUntil(this._accountRecoverableUntilMs(account))
            logger.debug(
              `auto-stopped by rate limit, waiting for reset: ${account.name} (${account.id})`
            )
          } else if (
            account.fiveHourAutoStopped === 'true' ||
            account.fiveHourAutoStopped === true
          ) {
            // auto-stopped by 5h/long-cooldown guard: recoverable at sessionWindowEnd
            trackRecoverableUntil(this._accountRecoverableUntilMs(account))
          }
          continue
        }

        // 检查是否临时不可用
        const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
          account.id,
          'claude-official'
        )
        if (
          temporaryUnavailableInfo ||
          (await this.isAccountTemporarilyUnavailable(account.id, 'claude-official'))
        ) {
          if (
            temporaryUnavailableInfo?.remainingSeconds > 0 &&
            (minTemporaryUnavailableSeconds === null ||
              temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
          ) {
            minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
            minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
          }
          logger.debug(
            `⏭️ Skipping Claude Official account ${account.name} - temporarily unavailable`
          )
          continue
        }

        // 检查是否被限流
        const isRateLimited = await claudeAccountService.isAccountRateLimited(account.id)
        if (isRateLimited) {
          nonNurtureExcludedCount += 1
          trackRecoverableUntil(this._accountRecoverableUntilMs(account))
          continue
        }

        const nurtureEvaluation = await this.isNurtureBlocked(account.id)
        if (nurtureEvaluation) {
          nurtureBlockedCount += 1
          lastNurtureEvaluation = nurtureEvaluation
          logger.info(
            `🌱 Skipping account ${account.name} (${account.id}) due to nurture limit: ${nurtureEvaluation.reason}`
          )
          continue
        }

        // 仅允许 5 小时自动保护停调度的账号越过预过滤完成养号判定。
        // 若当前并未命中养号护栏，仍保持不可调度，避免意外恢复流量。
        if (!isSchedulable(account.schedulable)) {
          // nurture evaluation already passed but the account is still auto-stopped;
          // it is recoverable, so it must not be attributed to the nurture guard
          nonNurtureExcludedCount += 1
          trackRecoverableUntil(this._accountRecoverableUntilMs(account))
          continue
        }

        if (requestedModelFamily) {
          const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
            account.id,
            requestedModelFamily
          )
          if (isModelRateLimited) {
            nonNurtureExcludedCount += 1
            trackRecoverableUntil(
              this._accountRecoverableUntilMs(account, { family: requestedModelFamily })
            )
            logger.info(
              `🚫 Skipping account ${account.name} (${account.id}) due to active ${requestedModelFamily} limit`
            )
            continue
          }
        }

        if (enforceAntiDistillation) {
          const eligibility = await claudeAntiDistillationService.checkAccountEligibility({
            account,
            apiKeyId: apiKeyData?.id || null,
            model: requestedModel,
            isStream: options.isStream,
            isCountTokens: options.isCountTokens,
            nurtureConfig: nurtureConfigForEligibility
          })
          if (!eligibility.eligible) {
            if (eligibility.reason === 'anti_distillation_paused') {
              nonNurtureExcludedCount += 1
              trackRecoverableUntil(eligibility.recoverableUntilMs)
            }
            logger.info(
              `🛡️ Skipping account ${account.name} (${account.id}) for non-stream request: ${eligibility.reason}`
            )
            continue
          }
        }

        availableAccounts.push({
          ...account,
          accountId: account.id,
          accountType: 'claude-official',
          priority: parseInt(account.priority) || 50, // 默认优先级50
          lastUsedAt: account.lastUsedAt || '0'
        })
      }
    }

    // 获取Claude Console账户
    const consoleAccounts = await claudeConsoleAccountService.getAllAccounts()
    logger.info(`📋 Found ${consoleAccounts.length} total Claude Console accounts`)

    // 🔢 统计Console账户并发排除情况
    let consoleAccountsEligibleCount = 0 // 符合基本条件的账户数
    let consoleAccountsExcludedByConcurrency = 0 // 因并发满额被排除的账户数

    // 🚀 收集需要并发检查的账户ID列表（批量查询优化）
    const accountsNeedingConcurrencyCheck = []

    for (const account of consoleAccounts) {
      // 主动检查封禁状态并尝试恢复（在过滤之前执行，确保可以恢复被封禁的账户）
      const wasBlocked = await claudeConsoleAccountService.isAccountBlocked(account.id)

      // 如果账户之前被封禁但现在已恢复，重新获取最新状态
      let currentAccount = account
      if (wasBlocked === false && account.status === 'account_blocked') {
        // 可能刚刚被恢复，重新获取账户状态
        const freshAccount = await claudeConsoleAccountService.getAccount(account.id)
        if (freshAccount) {
          currentAccount = freshAccount
          logger.info(`🔄 Account ${account.name} was recovered from blocked status`)
        }
      }

      // 主动检查配额超限状态并尝试恢复（在过滤之前执行，确保可以恢复配额超限的账户）
      if (currentAccount.status === 'quota_exceeded') {
        // 触发配额检查，如果已到重置时间会自动恢复账户
        const isStillExceeded = await claudeConsoleAccountService.isAccountQuotaExceeded(
          currentAccount.id
        )
        if (!isStillExceeded) {
          // 重新获取账户最新状态
          const refreshedAccount = await claudeConsoleAccountService.getAccount(currentAccount.id)
          if (refreshedAccount) {
            // 更新当前循环中的账户数据
            currentAccount = refreshedAccount
            logger.info(`✅ Account ${currentAccount.name} recovered from quota_exceeded status`)
          }
        }
      }

      logger.info(
        `🔍 Checking Claude Console account: ${currentAccount.name} - isActive: ${currentAccount.isActive}, status: ${currentAccount.status}, accountType: ${currentAccount.accountType}, schedulable: ${currentAccount.schedulable}`
      )

      // 注意：getAllAccounts返回的isActive是布尔值，getAccount返回的也是布尔值
      if (
        currentAccount.isActive === true &&
        currentAccount.status === 'active' &&
        currentAccount.accountType === 'shared' &&
        isSchedulable(currentAccount.schedulable)
      ) {
        // 检查是否可调度

        // 检查模型支持
        if (!this._isModelSupportedByAccount(currentAccount, 'claude-console', requestedModel)) {
          continue
        }

        // 检查订阅是否过期
        if (claudeConsoleAccountService.isSubscriptionExpired(currentAccount)) {
          logger.debug(
            `⏰ Claude Console account ${currentAccount.name} (${currentAccount.id}) expired at ${currentAccount.subscriptionExpiresAt}`
          )
          continue
        }

        // 主动触发一次额度检查，确保状态即时生效
        try {
          await claudeConsoleAccountService.checkQuotaUsage(currentAccount.id)
        } catch (e) {
          logger.warn(
            `Failed to check quota for Claude Console account ${currentAccount.name}: ${e.message}`
          )
          // 继续处理该账号
        }

        // 检查是否临时不可用
        const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
          currentAccount.id,
          'claude-console'
        )
        if (
          temporaryUnavailableInfo ||
          (await this.isAccountTemporarilyUnavailable(currentAccount.id, 'claude-console'))
        ) {
          if (
            temporaryUnavailableInfo?.remainingSeconds > 0 &&
            (minTemporaryUnavailableSeconds === null ||
              temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
          ) {
            minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
            minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
          }
          logger.debug(
            `⏭️ Skipping Claude Console account ${currentAccount.name} - temporarily unavailable`
          )
          continue
        }

        // 检查是否被限流
        const isRateLimited = await claudeConsoleAccountService.isAccountRateLimited(
          currentAccount.id
        )
        const isQuotaExceeded = await claudeConsoleAccountService.isAccountQuotaExceeded(
          currentAccount.id
        )

        // 🔢 记录符合基本条件的账户（通过了前面所有检查，但可能因并发被排除）
        if (!isRateLimited && !isQuotaExceeded) {
          consoleAccountsEligibleCount++
          // 🚀 将符合条件且需要并发检查的账户加入批量查询列表
          if (currentAccount.maxConcurrentTasks > 0) {
            accountsNeedingConcurrencyCheck.push(currentAccount)
          } else {
            // 未配置并发限制的账户直接加入可用池
            availableAccounts.push({
              ...currentAccount,
              accountId: currentAccount.id,
              accountType: 'claude-console',
              priority: parseInt(currentAccount.priority) || 50,
              lastUsedAt: currentAccount.lastUsedAt || '0'
            })
            logger.info(
              `✅ Added Claude Console account to available pool: ${currentAccount.name} (priority: ${currentAccount.priority}, no concurrency limit)`
            )
          }
        } else {
          nonNurtureExcludedCount += 1
          if (isRateLimited) {
            logger.warn(`⚠️ Claude Console account ${currentAccount.name} is rate limited`)
          }
          if (isQuotaExceeded) {
            logger.warn(`💰 Claude Console account ${currentAccount.name} quota exceeded`)
          }
        }
      } else {
        logger.info(
          `❌ Claude Console account ${currentAccount.name} not eligible - isActive: ${currentAccount.isActive}, status: ${currentAccount.status}, accountType: ${currentAccount.accountType}, schedulable: ${currentAccount.schedulable}`
        )
      }
    }

    // 🚀 批量查询所有账户的并发数（Promise.all 并行执行）
    if (accountsNeedingConcurrencyCheck.length > 0) {
      logger.debug(
        `🚀 Batch checking concurrency for ${accountsNeedingConcurrencyCheck.length} accounts`
      )

      const concurrencyCheckPromises = accountsNeedingConcurrencyCheck.map((account) =>
        redis.getConsoleAccountConcurrency(account.id).then((currentConcurrency) => ({
          account,
          currentConcurrency
        }))
      )

      const concurrencyResults = await Promise.all(concurrencyCheckPromises)

      // 处理批量查询结果
      for (const { account, currentConcurrency } of concurrencyResults) {
        const isConcurrencyFull = currentConcurrency >= account.maxConcurrentTasks

        if (!isConcurrencyFull) {
          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType: 'claude-console',
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0'
          })
          logger.info(
            `✅ Added Claude Console account to available pool: ${account.name} (priority: ${account.priority}, concurrency: ${currentConcurrency}/${account.maxConcurrentTasks})`
          )
        } else {
          // 🔢 因并发满额被排除，计数器加1
          consoleAccountsExcludedByConcurrency++
          logger.warn(
            `⚠️ Claude Console account ${account.name} reached concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks}`
          )
        }
      }
    }

    // 获取Bedrock账户（共享池）
    const bedrockAccountsResult = await bedrockAccountService.getAllAccounts()
    if (bedrockAccountsResult.success) {
      const bedrockAccounts = bedrockAccountsResult.data
      logger.info(`📋 Found ${bedrockAccounts.length} total Bedrock accounts`)

      for (const account of bedrockAccounts) {
        logger.info(
          `🔍 Checking Bedrock account: ${account.name} - isActive: ${account.isActive}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
        )

        if (
          account.isActive === true &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable)
        ) {
          // 检查是否临时不可用
          const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
            account.id,
            'bedrock'
          )
          if (
            temporaryUnavailableInfo ||
            (await this.isAccountTemporarilyUnavailable(account.id, 'bedrock'))
          ) {
            if (
              temporaryUnavailableInfo?.remainingSeconds > 0 &&
              (minTemporaryUnavailableSeconds === null ||
                temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
            ) {
              minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
              minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
            }
            logger.debug(`⏭️ Skipping Bedrock account ${account.name} - temporarily unavailable`)
            continue
          }

          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType: 'bedrock',
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0'
          })
          logger.info(
            `✅ Added Bedrock account to available pool: ${account.name} (priority: ${account.priority})`
          )
        } else {
          logger.info(
            `❌ Bedrock account ${account.name} not eligible - isActive: ${account.isActive}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
          )
        }
      }
    }

    // 获取CCR账户（共享池）- 仅当明确要求包含时
    if (includeCcr) {
      const ccrAccounts = await ccrAccountService.getAllAccounts()
      logger.info(`📋 Found ${ccrAccounts.length} total CCR accounts`)

      for (const account of ccrAccounts) {
        logger.info(
          `🔍 Checking CCR account: ${account.name} - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
        )

        if (
          account.isActive === true &&
          account.status === 'active' &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable)
        ) {
          // 检查模型支持
          if (!this._isModelSupportedByAccount(account, 'ccr', requestedModel)) {
            continue
          }

          // 检查订阅是否过期
          if (ccrAccountService.isSubscriptionExpired(account)) {
            logger.debug(
              `⏰ CCR account ${account.name} (${account.id}) expired at ${account.subscriptionExpiresAt}`
            )
            continue
          }

          // 检查是否临时不可用
          const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
            account.id,
            'ccr'
          )
          if (
            temporaryUnavailableInfo ||
            (await this.isAccountTemporarilyUnavailable(account.id, 'ccr'))
          ) {
            if (
              temporaryUnavailableInfo?.remainingSeconds > 0 &&
              (minTemporaryUnavailableSeconds === null ||
                temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
            ) {
              minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
              minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
            }
            logger.debug(`⏭️ Skipping CCR account ${account.name} - temporarily unavailable`)
            continue
          }

          // 检查是否被限流
          const isRateLimited = await ccrAccountService.isAccountRateLimited(account.id)
          const isQuotaExceeded = await ccrAccountService.isAccountQuotaExceeded(account.id)

          if (!isRateLimited && !isQuotaExceeded) {
            availableAccounts.push({
              ...account,
              accountId: account.id,
              accountType: 'ccr',
              priority: parseInt(account.priority) || 50,
              lastUsedAt: account.lastUsedAt || '0'
            })
            logger.info(
              `✅ Added CCR account to available pool: ${account.name} (priority: ${account.priority})`
            )
          } else {
            nonNurtureExcludedCount += 1
            if (isRateLimited) {
              logger.warn(`⚠️ CCR account ${account.name} is rate limited`)
            }
            if (isQuotaExceeded) {
              logger.warn(`💰 CCR account ${account.name} quota exceeded`)
            }
          }
        } else {
          logger.info(
            `❌ CCR account ${account.name} not eligible - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
          )
        }
      }
    }

    logger.info(
      `📊 Total available accounts: ${availableAccounts.length} (Claude: ${availableAccounts.filter((a) => a.accountType === 'claude-official').length}, Console: ${availableAccounts.filter((a) => a.accountType === 'claude-console').length}, Bedrock: ${availableAccounts.filter((a) => a.accountType === 'bedrock').length}, CCR: ${availableAccounts.filter((a) => a.accountType === 'ccr').length})`
    )

    // 🚨 最终检查：只有在没有任何可用账户时，才根据Console并发排除情况抛出专用错误码
    if (availableAccounts.length === 0) {
      if (minTemporaryUnavailableSeconds !== null) {
        this._throwAllTemporarilyUnavailableError(
          minTemporaryUnavailableSeconds,
          minTemporaryUnavailableUntil
        )
      }
      // 如果所有Console账户都因并发满额被排除，抛出专用错误码（503）
      if (
        consoleAccountsEligibleCount > 0 &&
        consoleAccountsExcludedByConcurrency === consoleAccountsEligibleCount
      ) {
        logger.error(
          `❌ All ${consoleAccountsEligibleCount} eligible Console accounts are at concurrency limit (no other account types available)`
        )
        const error = new Error(
          'All available Claude Console accounts have reached their concurrency limit'
        )
        error.code = 'CONSOLE_ACCOUNT_CONCURRENCY_FULL'
        throw error
      }
      if (nonNurtureExcludedCount > 0) {
        // 仍有账号因为可恢复原因（上游限流/模型家族限流/自动停调度待恢复）被排除，
        // 不能向渠道返回 nurture_limit_reached(403, disable_channel)，
        // 否则上游会误以为所有账号都被养号护栏挡住并禁用整个渠道。
        logger.error(
          `❌ No Claude account available: ${nurtureBlockedCount} nurture-blocked, ${nonNurtureExcludedCount} excluded by recoverable limits`
        )
        this._throwAllRateLimitedError({
          nurtureBlockedCount,
          nonNurtureExcludedCount,
          earliestRecoveryAtMs
        })
      }
      if (nurtureBlockedCount > 0) {
        logger.error(
          `❌ ${nurtureBlockedCount} Claude account(s) blocked by nurture guard with no fallback available`
        )
        this._throwAllNurtureLimitedError(lastNurtureEvaluation)
      }
      // 池内账号全部因封禁/未授权/停用等状态不可调度（无可恢复账号）：
      // 抛出专用错误码，由上层回 429 让渠道自动禁用，而不是兜底 500。
      logger.error(
        '❌ No Claude account available in pool (all excluded by account status, e.g. unauthorized/blocked/disabled)'
      )
      this._throwNoAvailableAccountsError()
    }

    return availableAccounts
  }

  // 🔍 检查账户是否可用
  async _isAccountAvailable(accountId, accountType, requestedModel = null, options = {}) {
    try {
      if (accountType === 'claude-official') {
        const account = await redis.getClaudeAccount(accountId)
        if (
          !account ||
          account.isActive !== 'true' ||
          account.status === 'error' ||
          account.status === 'temp_error'
        ) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Account ${accountId} is not schedulable`)
          return false
        }

        // 检查模型兼容性
        if (
          !this._isModelSupportedByAccount(
            account,
            'claude-official',
            requestedModel,
            'in session check'
          )
        ) {
          return false
        }

        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'claude-official')) {
          return false
        }

        // 检查是否限流或过载
        const isRateLimited = await claudeAccountService.isAccountRateLimited(accountId)
        const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
        if (isRateLimited || isOverloaded) {
          return false
        }

        const nurtureEvaluation = await this.isNurtureBlocked(accountId)
        if (nurtureEvaluation) {
          return false
        }

        const sessionModelFamily = getRateLimitModelFamily(requestedModel)
        if (sessionModelFamily) {
          const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
            accountId,
            sessionModelFamily
          )
          if (isModelRateLimited) {
            logger.info(
              `🚫 Account ${accountId} skipped due to active ${sessionModelFamily} limit (session check)`
            )
            return false
          }
        }

        if (options?.isStream === false && !options?.isCountTokens) {
          const eligibility = await claudeAntiDistillationService.checkAccountEligibility({
            account,
            apiKeyId: options?.apiKeyId || null,
            model: requestedModel,
            isStream: options.isStream,
            isCountTokens: options.isCountTokens
          })
          if (!eligibility.eligible) {
            logger.info(
              `🛡️ Account ${accountId} ineligible for sticky non-stream session: ${eligibility.reason}`
            )
            return false
          }
        }

        return true
      } else if (accountType === 'claude-console') {
        const account = await claudeConsoleAccountService.getAccount(accountId)
        if (!account || !account.isActive) {
          return false
        }
        // 检查账户状态
        if (
          account.status !== 'active' &&
          account.status !== 'unauthorized' &&
          account.status !== 'overloaded'
        ) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 Claude Console account ${accountId} is not schedulable`)
          return false
        }
        // 检查模型支持
        if (
          !this._isModelSupportedByAccount(
            account,
            'claude-console',
            requestedModel,
            'in session check'
          )
        ) {
          return false
        }
        // 检查订阅是否过期
        if (claudeConsoleAccountService.isSubscriptionExpired(account)) {
          logger.debug(
            `⏰ Claude Console account ${account.name} (${accountId}) expired at ${account.subscriptionExpiresAt} (session check)`
          )
          return false
        }
        // 检查是否超额
        try {
          await claudeConsoleAccountService.checkQuotaUsage(accountId)
        } catch (e) {
          logger.warn(`Failed to check quota for Claude Console account ${accountId}: ${e.message}`)
          // 继续处理
        }

        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'claude-console')) {
          return false
        }

        // 检查是否被限流
        if (await claudeConsoleAccountService.isAccountRateLimited(accountId)) {
          return false
        }
        if (await claudeConsoleAccountService.isAccountQuotaExceeded(accountId)) {
          return false
        }
        // 检查是否未授权（401错误）
        if (account.status === 'unauthorized') {
          return false
        }
        // 检查是否过载（529错误）
        if (await claudeConsoleAccountService.isAccountOverloaded(accountId)) {
          return false
        }

        // 检查并发限制（预检查，真正的原子抢占在 relayService 中进行）
        if (account.maxConcurrentTasks > 0) {
          const currentConcurrency = await redis.getConsoleAccountConcurrency(accountId)
          if (currentConcurrency >= account.maxConcurrentTasks) {
            logger.info(
              `🚫 Claude Console account ${accountId} reached concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks} (pre-check)`
            )
            return false
          }
        }

        return true
      } else if (accountType === 'bedrock') {
        const accountResult = await bedrockAccountService.getAccount(accountId)
        if (!accountResult.success || !accountResult.data.isActive) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(accountResult.data.schedulable)) {
          logger.info(`🚫 Bedrock account ${accountId} is not schedulable`)
          return false
        }
        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'bedrock')) {
          return false
        }

        // Bedrock账户暂不需要限流检查，因为AWS管理限流
        return true
      } else if (accountType === 'ccr') {
        const account = await ccrAccountService.getAccount(accountId)
        if (!account || !account.isActive) {
          return false
        }
        // 检查账户状态
        if (
          account.status !== 'active' &&
          account.status !== 'unauthorized' &&
          account.status !== 'overloaded'
        ) {
          return false
        }
        // 检查是否可调度
        if (!isSchedulable(account.schedulable)) {
          logger.info(`🚫 CCR account ${accountId} is not schedulable`)
          return false
        }
        // 检查模型支持
        if (!this._isModelSupportedByAccount(account, 'ccr', requestedModel, 'in session check')) {
          return false
        }
        // 检查订阅是否过期
        if (ccrAccountService.isSubscriptionExpired(account)) {
          logger.debug(
            `⏰ CCR account ${account.name} (${accountId}) expired at ${account.subscriptionExpiresAt} (session check)`
          )
          return false
        }
        // 检查是否超额
        try {
          await ccrAccountService.checkQuotaUsage(accountId)
        } catch (e) {
          logger.warn(`Failed to check quota for CCR account ${accountId}: ${e.message}`)
          // 继续处理
        }

        // 检查是否临时不可用
        if (await this.isAccountTemporarilyUnavailable(accountId, 'ccr')) {
          return false
        }

        // 检查是否被限流
        if (await ccrAccountService.isAccountRateLimited(accountId)) {
          return false
        }
        if (await ccrAccountService.isAccountQuotaExceeded(accountId)) {
          return false
        }
        // 检查是否未授权（401错误）
        if (account.status === 'unauthorized') {
          return false
        }
        // 检查是否过载（529错误）
        if (await ccrAccountService.isAccountOverloaded(accountId)) {
          return false
        }
        return true
      }
      return false
    } catch (error) {
      logger.warn(`⚠️ Failed to check account availability: ${accountId}`, error)
      return false
    }
  }

  // 🔗 获取会话映射
  async _getSessionMapping(sessionHash) {
    const client = redis.getClientSafe()
    const mappingData = await client.get(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)

    if (mappingData) {
      try {
        return JSON.parse(mappingData)
      } catch (error) {
        logger.warn('⚠️ Failed to parse session mapping:', error)
        return null
      }
    }

    return null
  }

  // 💾 设置会话映射
  async _setSessionMapping(sessionHash, accountId, accountType) {
    const client = redis.getClientSafe()
    const mappingData = JSON.stringify({ accountId, accountType })
    // 依据配置设置TTL（小时）
    const appConfig = require('../../../config/config')
    const ttlHours = appConfig.session?.stickyTtlHours || 1
    const ttlSeconds = Math.max(1, Math.floor(ttlHours * 60 * 60))
    await client.setex(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`, ttlSeconds, mappingData)
  }

  // 🗑️ 删除会话映射
  async _deleteSessionMapping(sessionHash) {
    const client = redis.getClientSafe()
    await client.del(`${this.SESSION_MAPPING_PREFIX}${sessionHash}`)
  }

  /**
   * 🧹 公共方法：清理粘性会话映射（用于并发满额时的降级处理）
   * @param {string} sessionHash - 会话哈希值
   */
  async clearSessionMapping(sessionHash) {
    // 防御空会话哈希
    if (!sessionHash || typeof sessionHash !== 'string') {
      logger.debug('⚠️ Skipping session mapping clear - invalid sessionHash')
      return
    }

    try {
      await this._deleteSessionMapping(sessionHash)
      logger.info(
        `🧹 Cleared sticky session mapping for session: ${sessionHash.substring(0, 8)}...`
      )
    } catch (error) {
      logger.error(`❌ Failed to clear session mapping for ${sessionHash}:`, error)
      throw error
    }
  }

  // 🔁 续期统一调度会话映射TTL（针对 unified_claude_session_mapping:* 键），遵循会话配置
  async _extendSessionMappingTTL(sessionHash) {
    try {
      const client = redis.getClientSafe()
      const key = `${this.SESSION_MAPPING_PREFIX}${sessionHash}`
      const remainingTTL = await client.ttl(key)

      // -2: key 不存在；-1: 无过期时间
      if (remainingTTL === -2) {
        return false
      }
      if (remainingTTL === -1) {
        return true
      }

      const appConfig = require('../../../config/config')
      const ttlHours = appConfig.session?.stickyTtlHours || 1
      const renewalThresholdMinutes = appConfig.session?.renewalThresholdMinutes || 0

      // 阈值为0则不续期
      if (!renewalThresholdMinutes) {
        return true
      }

      const fullTTL = Math.max(1, Math.floor(ttlHours * 60 * 60))
      const threshold = Math.max(0, Math.floor(renewalThresholdMinutes * 60))

      if (remainingTTL < threshold) {
        await client.expire(key, fullTTL)
        logger.debug(
          `🔄 Renewed unified session TTL: ${sessionHash} (was ${Math.round(remainingTTL / 60)}m, renewed to ${ttlHours}h)`
        )
      } else {
        logger.debug(
          `✅ Unified session TTL sufficient: ${sessionHash} (remaining ${Math.round(remainingTTL / 60)}m)`
        )
      }
      return true
    } catch (error) {
      logger.error('❌ Failed to extend unified session TTL:', error)
      return false
    }
  }

  // ⏱️ 标记账户为临时不可用状态（用于5xx等临时故障，默认5分钟后自动恢复）
  async markAccountTemporarilyUnavailable(
    accountId,
    accountType,
    sessionHash = null,
    ttlSeconds = null,
    statusCode = 500
  ) {
    try {
      await upstreamErrorHelper.markTempUnavailable(accountId, accountType, statusCode, ttlSeconds)
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }
      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to mark account temporarily unavailable: ${accountId}`, error)
      return { success: false }
    }
  }

  // 🔍 检查账户是否临时不可用
  async isAccountTemporarilyUnavailable(accountId, accountType) {
    return upstreamErrorHelper.isTempUnavailable(accountId, accountType)
  }

  async getAccountTemporarilyUnavailableInfo(accountId, accountType) {
    if (typeof upstreamErrorHelper.getTempUnavailableInfo !== 'function') {
      return null
    }
    return upstreamErrorHelper.getTempUnavailableInfo(accountId, accountType)
  }

  // 🚫 标记账户为限流状态
  async markAccountRateLimited(
    accountId,
    accountType,
    sessionHash = null,
    rateLimitResetTimestamp = null
  ) {
    try {
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountRateLimited(
          accountId,
          sessionHash,
          rateLimitResetTimestamp
        )
      } else if (accountType === 'claude-console') {
        await claudeConsoleAccountService.markAccountRateLimited(accountId)
      } else if (accountType === 'ccr') {
        await ccrAccountService.markAccountRateLimited(accountId)
      }

      // 删除会话映射
      if (sessionHash) {
        await this._deleteSessionMapping(sessionHash)
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to mark account as rate limited: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // ✅ 移除账户的限流状态
  async removeAccountRateLimit(accountId, accountType) {
    try {
      if (accountType === 'claude-official') {
        await claudeAccountService.removeAccountRateLimit(accountId)
      } else if (accountType === 'claude-console') {
        await claudeConsoleAccountService.removeAccountRateLimit(accountId)
      } else if (accountType === 'ccr') {
        await ccrAccountService.removeAccountRateLimit(accountId)
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to remove rate limit for account: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // 🔍 检查账户是否处于限流状态
  async isAccountRateLimited(accountId, accountType) {
    try {
      if (accountType === 'claude-official') {
        return await claudeAccountService.isAccountRateLimited(accountId)
      } else if (accountType === 'claude-console') {
        return await claudeConsoleAccountService.isAccountRateLimited(accountId)
      } else if (accountType === 'ccr') {
        return await ccrAccountService.isAccountRateLimited(accountId)
      }
      return false
    } catch (error) {
      logger.error(`❌ Failed to check rate limit status: ${accountId} (${accountType})`, error)
      return false
    }
  }

  // 🚫 标记账户为未授权状态（401错误）
  async markAccountUnauthorized(accountId, accountType, sessionHash = null, details = {}) {
    try {
      // 只处理claude-official类型的账户，不处理claude-console和gemini
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountUnauthorized(accountId, sessionHash, details)

        // 删除会话映射
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }

        logger.warn(`🚫 Account ${accountId} marked as unauthorized due to consecutive 401 errors`)
      } else {
        logger.info(
          `ℹ️ Skipping unauthorized marking for non-Claude OAuth account: ${accountId} (${accountType})`
        )
      }

      return { success: true }
    } catch (error) {
      logger.error(
        `❌ Failed to mark account as unauthorized: ${accountId} (${accountType})`,
        error
      )
      throw error
    }
  }

  // 🚫 标记账户为被封锁状态（403错误）
  async markAccountBlocked(accountId, accountType, sessionHash = null, details = {}) {
    try {
      // 只处理claude-official类型的账户，不处理claude-console和gemini
      if (accountType === 'claude-official') {
        await claudeAccountService.markAccountBlocked(accountId, sessionHash, details)

        // 删除会话映射
        if (sessionHash) {
          await this._deleteSessionMapping(sessionHash)
        }

        logger.warn(`🚫 Account ${accountId} marked as blocked due to 403 error`)
      } else {
        logger.info(
          `ℹ️ Skipping blocked marking for non-Claude OAuth account: ${accountId} (${accountType})`
        )
      }

      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to mark account as blocked: ${accountId} (${accountType})`, error)
      throw error
    }
  }

  // 🚫 标记Claude Console账户为封锁状态（模型不支持）
  async blockConsoleAccount(accountId, reason) {
    try {
      await claudeConsoleAccountService.blockAccount(accountId, reason)
      return { success: true }
    } catch (error) {
      logger.error(`❌ Failed to block console account: ${accountId}`, error)
      throw error
    }
  }

  // 👥 从分组中选择账户
  async selectAccountFromGroup(
    groupId,
    sessionHash = null,
    requestedModel = null,
    allowCcr = false,
    requestPlatform = 'unknown',
    excludeAccountIds = new Set(),
    options = {}
  ) {
    excludeAccountIds = normalizeExcludeAccountIds(
      excludeAccountIds instanceof Set ? [...excludeAccountIds] : excludeAccountIds
    )
    try {
      // 获取分组信息
      const group = await accountGroupService.getGroup(groupId)
      if (!group) {
        throw new Error(`Group ${groupId} not found`)
      }

      logger.info(`👥 Selecting account from group: ${group.name} (${group.platform})`)

      // 如果有会话哈希，检查是否有已映射的账户
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount && excludeAccountIds.has(mappedAccount.accountId)) {
          await this._deleteSessionMapping(sessionHash)
        } else if (mappedAccount) {
          // 验证映射的账户是否属于这个分组
          const memberIds = await accountGroupService.getGroupMembers(groupId)
          if (memberIds.includes(mappedAccount.accountId)) {
            // 非 CCR 请求时不允许 CCR 粘性映射
            if (!allowCcr && mappedAccount.accountType === 'ccr') {
              await this._deleteSessionMapping(sessionHash)
            } else {
              const isAvailable = await this._isAccountAvailable(
                mappedAccount.accountId,
                mappedAccount.accountType,
                requestedModel,
                options
              )
              if (isAvailable) {
                // 🚀 智能会话续期：续期 unified 映射键
                await this._extendSessionMappingTTL(sessionHash)
                logger.info(
                  `🎯 Using sticky session account from group: ${mappedAccount.accountId} (${mappedAccount.accountType}) for session ${sessionHash}`
                )
                return mappedAccount
              }
            }
          }
          // 如果映射的账户不可用或不在分组中，删除映射
          await this._deleteSessionMapping(sessionHash)
        }
      }

      // 获取分组内的所有账户
      const memberIds = await accountGroupService.getGroupMembers(groupId)
      if (memberIds.length === 0) {
        throw new Error(`Group ${group.name} has no members`)
      }

      const availableAccounts = []
      let nurtureBlockedCount = 0
      let lastNurtureEvaluation = null
      // 因其他可恢复原因（上游限流/模型家族限流/并发满额/自动停调度待恢复）被排除的账号数
      let nonNurtureExcludedCount = 0
      let minTemporaryUnavailableSeconds = null
      let minTemporaryUnavailableUntil = null
      // 「最快恢复的账号」的恢复时刻（毫秒），用于向 429 提供精准 Retry-After
      let earliestRecoveryAtMs = null
      const trackRecoverableUntil = (untilMs) => {
        if (
          Number.isFinite(untilMs) &&
          (earliestRecoveryAtMs === null || untilMs < earliestRecoveryAtMs)
        ) {
          earliestRecoveryAtMs = untilMs
        }
      }
      // 请求模型所属的限流家族（opus/sonnet/haiku/fable）
      const requestedModelFamily = getRateLimitModelFamily(requestedModel)
      const enforceGroupAntiDistillation = options?.isStream === false && !options?.isCountTokens
      const nurtureConfig = await this._loadNurtureConfigSafe()

      // 获取所有成员账户的详细信息
      for (const memberId of memberIds) {
        if (excludeAccountIds.has(memberId)) {
          continue
        }
        let account = null
        let accountType = null

        // 根据平台类型获取账户
        if (group.platform === 'claude') {
          // 先尝试官方账户
          account = await redis.getClaudeAccount(memberId)
          if (account?.id) {
            accountType = 'claude-official'
          } else {
            // 尝试Console账户
            account = await claudeConsoleAccountService.getAccount(memberId)
            if (account) {
              accountType = 'claude-console'
            } else {
              // 尝试CCR账户（仅允许在 allowCcr 为 true 时）
              if (allowCcr) {
                account = await ccrAccountService.getAccount(memberId)
                if (account) {
                  accountType = 'ccr'
                }
              }
            }
          }
        } else if (group.platform === 'gemini') {
          // Gemini暂时不支持，预留接口
          logger.warn('⚠️ Gemini group scheduling not yet implemented')
          continue
        }

        if (!account) {
          logger.warn(`⚠️ Account ${memberId} not found in group ${group.name}`)
          continue
        }

        // 检查账户是否可用
        const isActive =
          accountType === 'claude-official'
            ? account.isActive === 'true'
            : account.isActive === true

        const status =
          accountType === 'claude-official'
            ? account.status !== 'error' && account.status !== 'blocked'
            : accountType === 'ccr'
              ? account.status === 'active'
              : account.status === 'active'

        if (isActive && status) {
          // 检查模型支持
          if (!this._isModelSupportedByAccount(account, accountType, requestedModel, 'in group')) {
            continue
          }

          const shouldEvaluateAutoStoppedNurture = this._shouldEvaluateAutoStoppedNurtureAccount(
            account,
            accountType
          )
          if (!isSchedulable(account.schedulable) && !shouldEvaluateAutoStoppedNurture) {
            if (account.rateLimitAutoStopped === 'true' || account.rateLimitAutoStopped === true) {
              // auto-stopped by upstream rate limit: recoverable, not a nurture block
              nonNurtureExcludedCount += 1
              trackRecoverableUntil(this._accountRecoverableUntilMs(account))
            } else if (
              account.fiveHourAutoStopped === 'true' ||
              account.fiveHourAutoStopped === true
            ) {
              trackRecoverableUntil(this._accountRecoverableUntilMs(account))
            }
            continue
          }

          // 检查是否临时不可用
          const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
            account.id,
            accountType
          )
          if (
            temporaryUnavailableInfo ||
            (await this.isAccountTemporarilyUnavailable(account.id, accountType))
          ) {
            if (
              temporaryUnavailableInfo?.remainingSeconds > 0 &&
              (minTemporaryUnavailableSeconds === null ||
                temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
            ) {
              minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
              minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
            }
            continue
          }

          // 检查是否被限流
          const isRateLimited = await this.isAccountRateLimited(account.id, accountType)
          if (isRateLimited) {
            nonNurtureExcludedCount += 1
            trackRecoverableUntil(this._accountRecoverableUntilMs(account))
            continue
          }

          if (accountType === 'claude-official') {
            const nurtureEvaluation = await this.isNurtureBlocked(account.id)
            if (nurtureEvaluation) {
              nurtureBlockedCount += 1
              lastNurtureEvaluation = nurtureEvaluation
              logger.info(
                `🌱 Skipping group member ${account.name} (${account.id}) due to nurture limit: ${nurtureEvaluation.reason}`
              )
              continue
            }
          }

          if (!isSchedulable(account.schedulable)) {
            // nurture evaluation already passed but still auto-stopped: recoverable
            nonNurtureExcludedCount += 1
            trackRecoverableUntil(this._accountRecoverableUntilMs(account))
            continue
          }

          if (accountType === 'claude-official' && requestedModelFamily) {
            const isModelRateLimited = await claudeAccountService.isAccountModelRateLimited(
              account.id,
              requestedModelFamily
            )
            if (isModelRateLimited) {
              nonNurtureExcludedCount += 1
              trackRecoverableUntil(
                this._accountRecoverableUntilMs(account, { family: requestedModelFamily })
              )
              logger.info(
                `🚫 Skipping group member ${account.name} (${account.id}) due to active ${requestedModelFamily} limit`
              )
              continue
            }
          }

          if (accountType === 'claude-official' && enforceGroupAntiDistillation) {
            const eligibility = await claudeAntiDistillationService.checkAccountEligibility({
              account,
              apiKeyId: options?.apiKeyId || null,
              model: requestedModel,
              isStream: options.isStream,
              isCountTokens: options.isCountTokens,
              nurtureConfig
            })
            if (!eligibility.eligible) {
              if (eligibility.reason === 'anti_distillation_paused') {
                nonNurtureExcludedCount += 1
                trackRecoverableUntil(eligibility.recoverableUntilMs)
              }
              logger.info(
                `🛡️ Skipping group member ${account.name} (${account.id}) for non-stream request: ${eligibility.reason}`
              )
              continue
            }
          }

          // 🔒 检查 Claude Console 账户的并发限制
          if (accountType === 'claude-console' && account.maxConcurrentTasks > 0) {
            const currentConcurrency = await redis.getConsoleAccountConcurrency(account.id)
            if (currentConcurrency >= account.maxConcurrentTasks) {
              nonNurtureExcludedCount += 1
              logger.info(
                `🚫 Skipping group member ${account.name} (${account.id}) due to concurrency limit: ${currentConcurrency}/${account.maxConcurrentTasks}`
              )
              continue
            }
          }

          availableAccounts.push({
            ...account,
            accountId: account.id,
            accountType,
            priority: parseInt(account.priority) || 50,
            lastUsedAt: account.lastUsedAt || '0'
          })
        }
      }

      if (availableAccounts.length === 0) {
        if (minTemporaryUnavailableSeconds !== null) {
          this._throwAllTemporarilyUnavailableError(
            minTemporaryUnavailableSeconds,
            minTemporaryUnavailableUntil
          )
        }
        if (nonNurtureExcludedCount > 0) {
          // 仍有账号因为可恢复原因被排除：不能返回 nurture_limit_reached(403, disable_channel)
          logger.error(
            `❌ No available member in group ${group.name}: ${nurtureBlockedCount} nurture-blocked, ${nonNurtureExcludedCount} excluded by recoverable limits`
          )
          this._throwAllRateLimitedError({
            nurtureBlockedCount,
            nonNurtureExcludedCount,
            earliestRecoveryAtMs
          })
        }
        if (nurtureBlockedCount > 0) {
          logger.error(
            `❌ All ${nurtureBlockedCount} nurture-eligible group member(s) in ${group.name} are under nurture guard limits`
          )
          this._throwAllNurtureLimitedError(lastNurtureEvaluation)
        }
        this._throwNoAvailableAccountsError(`no schedulable member in group ${group.name}`)
      }

      const nonTransient403Accounts = this._preferWithoutRecentTransient403(availableAccounts)
      const platformAccounts = this._preferSamePlatform(nonTransient403Accounts, requestPlatform)
      const softFilteredAccounts = this._filterBySoftUsageThreshold(platformAccounts, nurtureConfig)
      const sortedAccounts = this._sortAccountsWithHeadroomTieBreak(softFilteredAccounts)

      // 选择第一个账户
      const selectedAccount = sortedAccounts[0]

      // 如果有会话哈希，建立新的映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky session mapping in group: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected account from group ${group.name}: ${selectedAccount.name} (${selectedAccount.accountId}, ${selectedAccount.accountType}) with priority ${selectedAccount.priority}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error(`❌ Failed to select account from group ${groupId}:`, error)
      throw error
    }
  }

  // 🎯 专门选择CCR账户（仅限CCR前缀路由使用）
  async _selectCcrAccount(apiKeyData, sessionHash = null, effectiveModel = null) {
    try {
      // 1. 检查会话粘性
      if (sessionHash) {
        const mappedAccount = await this._getSessionMapping(sessionHash)
        if (mappedAccount && mappedAccount.accountType === 'ccr') {
          // 验证映射的CCR账户是否仍然可用
          const isAvailable = await this._isAccountAvailable(
            mappedAccount.accountId,
            mappedAccount.accountType,
            effectiveModel
          )
          if (isAvailable) {
            // 🚀 智能会话续期：续期 unified 映射键
            await this._extendSessionMappingTTL(sessionHash)
            logger.info(
              `🎯 Using sticky CCR session account: ${mappedAccount.accountId} for session ${sessionHash}`
            )
            return mappedAccount
          } else {
            logger.warn(
              `⚠️ Mapped CCR account ${mappedAccount.accountId} is no longer available, selecting new account`
            )
            await this._deleteSessionMapping(sessionHash)
          }
        }
      }

      // 2. 获取所有可用的CCR账户
      const availableCcrAccounts = await this._getAvailableCcrAccounts(effectiveModel)

      if (availableCcrAccounts.length === 0) {
        this._throwNoAvailableAccountsError(
          `no CCR account supports the requested model: ${effectiveModel || 'unspecified'}`
        )
      }

      // 3. 按优先级和最后使用时间排序
      const sortedAccounts = sortAccountsByPriority(availableCcrAccounts)
      const selectedAccount = sortedAccounts[0]

      // 4. 建立会话映射
      if (sessionHash) {
        await this._setSessionMapping(
          sessionHash,
          selectedAccount.accountId,
          selectedAccount.accountType
        )
        logger.info(
          `🎯 Created new sticky CCR session mapping: ${selectedAccount.name} (${selectedAccount.accountId}) for session ${sessionHash}`
        )
      }

      logger.info(
        `🎯 Selected CCR account: ${selectedAccount.name} (${selectedAccount.accountId}) with priority ${selectedAccount.priority} for API key ${apiKeyData.name}`
      )

      return {
        accountId: selectedAccount.accountId,
        accountType: selectedAccount.accountType
      }
    } catch (error) {
      logger.error('❌ Failed to select CCR account:', error)
      throw error
    }
  }

  // 📋 获取所有可用的CCR账户
  async _getAvailableCcrAccounts(requestedModel = null) {
    const availableAccounts = []
    let minTemporaryUnavailableSeconds = null
    let minTemporaryUnavailableUntil = null

    try {
      const ccrAccounts = await ccrAccountService.getAllAccounts()
      logger.info(`📋 Found ${ccrAccounts.length} total CCR accounts for CCR-only selection`)

      for (const account of ccrAccounts) {
        logger.debug(
          `🔍 Checking CCR account: ${account.name} - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
        )

        if (
          account.isActive === true &&
          account.status === 'active' &&
          account.accountType === 'shared' &&
          isSchedulable(account.schedulable)
        ) {
          // 检查模型支持
          if (!this._isModelSupportedByAccount(account, 'ccr', requestedModel)) {
            logger.debug(`CCR account ${account.name} does not support model ${requestedModel}`)
            continue
          }

          // 检查订阅是否过期
          if (ccrAccountService.isSubscriptionExpired(account)) {
            logger.debug(
              `⏰ CCR account ${account.name} (${account.id}) expired at ${account.subscriptionExpiresAt}`
            )
            continue
          }

          // 检查是否临时不可用
          const temporaryUnavailableInfo = await this.getAccountTemporarilyUnavailableInfo(
            account.id,
            'ccr'
          )
          if (
            temporaryUnavailableInfo ||
            (await this.isAccountTemporarilyUnavailable(account.id, 'ccr'))
          ) {
            if (
              temporaryUnavailableInfo?.remainingSeconds > 0 &&
              (minTemporaryUnavailableSeconds === null ||
                temporaryUnavailableInfo.remainingSeconds < minTemporaryUnavailableSeconds)
            ) {
              minTemporaryUnavailableSeconds = temporaryUnavailableInfo.remainingSeconds
              minTemporaryUnavailableUntil = temporaryUnavailableInfo.expiresAt || null
            }
            continue
          }

          // 检查是否被限流或超额
          const isRateLimited = await ccrAccountService.isAccountRateLimited(account.id)
          const isQuotaExceeded = await ccrAccountService.isAccountQuotaExceeded(account.id)
          const isOverloaded = await ccrAccountService.isAccountOverloaded(account.id)

          if (!isRateLimited && !isQuotaExceeded && !isOverloaded) {
            availableAccounts.push({
              ...account,
              accountId: account.id,
              accountType: 'ccr',
              priority: parseInt(account.priority) || 50,
              lastUsedAt: account.lastUsedAt || '0'
            })
            logger.debug(`✅ Added CCR account to available pool: ${account.name}`)
          } else {
            logger.debug(
              `❌ CCR account ${account.name} not available - rateLimited: ${isRateLimited}, quotaExceeded: ${isQuotaExceeded}, overloaded: ${isOverloaded}`
            )
          }
        } else {
          logger.debug(
            `❌ CCR account ${account.name} not eligible - isActive: ${account.isActive}, status: ${account.status}, accountType: ${account.accountType}, schedulable: ${account.schedulable}`
          )
        }
      }

      logger.info(`📊 Total available CCR accounts: ${availableAccounts.length}`)
      if (availableAccounts.length === 0 && minTemporaryUnavailableSeconds !== null) {
        this._throwAllTemporarilyUnavailableError(
          minTemporaryUnavailableSeconds,
          minTemporaryUnavailableUntil
        )
      }
      return availableAccounts
    } catch (error) {
      logger.error('❌ Failed to get available CCR accounts:', error)
      if (error.code === 'CLAUDE_ALL_TEMPORARILY_UNAVAILABLE') {
        throw error
      }
      return []
    }
  }

  /**
   * 🔒 检查 claude-official 账户是否可用于会话绑定
   * 注意：此方法仅用于 claude-official 类型账户，其他类型不受会话绑定限制
   * @param {string} accountId - 账户ID
   * @param {string} accountType - 账户类型（应为 'claude-official'）
   * @param {string} requestedModel - 请求的模型，用于检查独立模型家族限流
   * @returns {Promise<boolean>}
   */
  async _isAccountAvailableForSessionBinding(accountId, accountType, requestedModel = null) {
    try {
      // 此方法仅处理 claude-official 类型
      if (accountType !== 'claude-official') {
        logger.warn(
          `Session binding: _isAccountAvailableForSessionBinding called for non-official type: ${accountType}`
        )
        return true // 非 claude-official 类型不受限制
      }

      const account = await redis.getClaudeAccount(accountId)
      if (!account) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} not found`)
        return false
      }

      const isActive = account.isActive === 'true' || account.isActive === true
      const { status } = account

      if (!isActive) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is not active`)
        return false
      }

      if (status === 'error' || status === 'temp_error') {
        logger.warn(
          `Session binding: Claude OAuth account ${accountId} has error status: ${status}`
        )
        return false
      }

      // 检查是否被限流
      if (await claudeAccountService.isAccountRateLimited(accountId)) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is rate limited`)
        return false
      }

      // 强制会话绑定不能绕过模型家族限流，否则 sticky session 会持续命中同一 429 账号。
      const requestedModelFamily = getRateLimitModelFamily(requestedModel)
      if (
        requestedModelFamily &&
        (await claudeAccountService.isAccountModelRateLimited(accountId, requestedModelFamily))
      ) {
        logger.warn(
          `Session binding: Claude OAuth account ${accountId} is rate limited for ${requestedModelFamily}`
        )
        return false
      }

      const nurtureEvaluation = await this.isNurtureBlocked(accountId)
      if (nurtureEvaluation) {
        logger.warn(
          `Session binding: Claude OAuth account ${accountId} blocked by nurture: ${nurtureEvaluation.reason}`
        )
        return false
      }

      // 检查临时不可用
      if (await this.isAccountTemporarilyUnavailable(accountId, accountType)) {
        logger.warn(`Session binding: Claude OAuth account ${accountId} is temporarily unavailable`)
        return false
      }

      return true
    } catch (error) {
      logger.error(
        `❌ Error checking account availability for session binding: ${accountId} (${accountType})`,
        error
      )
      return false
    }
  }
}

module.exports = new UnifiedClaudeScheduler()
module.exports.TRANSIENT_403_SOFT_DEPRIORITIZE_MS = TRANSIENT_403_SOFT_DEPRIORITIZE_MS
