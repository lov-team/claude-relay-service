const https = require('https')
const zlib = require('zlib')
const path = require('path')
const crypto = require('crypto')
const ProxyHelper = require('../../utils/proxyHelper')
const { filterForClaude } = require('../../utils/headerFilter')
const claudeAccountService = require('../account/claudeAccountService')
const claudeAccountNurtureService = require('../account/claudeAccountNurtureService')
const accountNurtureConfigService = require('../accountNurtureConfigService')
const unifiedClaudeScheduler = require('../scheduler/unifiedClaudeScheduler')
const sessionHelper = require('../../utils/sessionHelper')
const logger = require('../../utils/logger')
const config = require('../../../config/config')
const { getRateLimitModelFamily } = require('../../utils/modelHelper')
const claudeCodeHeadersService = require('../claudeCodeHeadersService')
const redis = require('../../models/redis')
const ClaudeCodeValidator = require('../../validators/clients/claudeCodeValidator')
const { formatDateWithTimezone } = require('../../utils/dateHelper')
const requestIdentityService = require('../requestIdentityService')
const { createClaudeTestPayload } = require('../../utils/testPayloadHelper')
const userMessageQueueService = require('../userMessageQueueService')
const userAgentPoolService = require('../userAgentPoolService')
const { isStreamWritable } = require('../../utils/streamHelper')
const upstreamErrorHelper = require('../../utils/upstreamErrorHelper')
const metadataUserIdHelper = require('../../utils/metadataUserIdHelper')
const { normalizeDateline } = require('../../utils/anthropicFingerprint')
const {
  BILLING_HEADER_PREFIX,
  sanitizeBillingHeaderEntrypoint,
  syncBillingHeaderVersion
} = require('../../utils/claudeBillingFingerprint')
const { normalizeClaudeSseLine } = require('../../utils/claudeStreamSanitizer')
const { logUpstreamRequest } = require('../../utils/upstreamRequestLogger')
const {
  classifyClaudeOAuthError,
  extractClaudeOAuthError
} = require('../../utils/claudeOAuthErrorClassifier')
const { evaluateClaudeTrafficGuardrail } = require('../../utils/claudeTrafficGuardrail')
const {
  classifyClaudeSafeguardOutcome,
  redactSafeguardEvidence
} = require('../../utils/claudeSafeguardDetector')
const claudeSafeguardService = require('../claudeSafeguardService')
const claudeAntiDistillationService = require('../claudeAntiDistillationService')
const {
  rejectsTemperature,
  adaptClaude55Thinking,
  sanitizeOpenCodeSystemPrompt,
  isClaudeCodeCompactionRequest,
  shouldStripFineGrainedToolStreamingBeta
} = require('../../utils/claudeRequestCompat')
const {
  getHttpsAgentForStream,
  getHttpsAgentForNonStream,
  getPricingData
} = require('../../utils/performanceOptimizer')

const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11'
const PROMPT_CACHING_SCOPE_BETA = 'prompt-caching-scope-2026-01-05'
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27'
const THINKING_BINDING_CONTROLS_BETA = 'thinking-binding-controls-2026-08-01'
const MID_CONVERSATION_TOOL_CHANGES_BETA = 'mid-conversation-tool-changes-2026-07-01'
const INLINE_TOOLS_BETA = 'inline-tools-2026-09-15'
const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01'
const FALLBACK_CREDIT_BETA = 'fallback-credit-2026-07-01'
const FALLBACK_CREDIT_LEGACY_BETA = 'fallback-credit-2026-06-01'
const MID_CONVERSATION_OUTPUT_CONFIG_BETA = 'mid-conversation-output-config-2026-07-01'
const VALID_CACHE_CONTROL_TTLS = new Set(['5m', '1h'])
const CACHE_DEBUG_ENV = 'ANTHROPIC_CACHE_DEBUG'
const SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS = 2
const TOOL_USE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/
const SERVER_TOOL_TYPE_PATTERN = /(?:^|_)20\d{6}(?:$|_)/
const RESERVED_TOOL_NAMES = new Set([
  'advisor',
  'web_search',
  'web_fetch',
  'code_execution',
  'computer',
  'bash',
  'text_editor',
  'memory',
  'container_upload',
  'tool_search'
])
// 只服务于未建立 pinned 身份的存量账号；新账号默认版本见 userAgentPoolService。
const LEGACY_CLAUDE_USER_AGENT_FALLBACK = userAgentPoolService.DEFAULT_CLAUDE_USER_AGENT

// structuredClone polyfill for Node < 17
const safeClone =
  typeof structuredClone === 'function' ? structuredClone : (obj) => JSON.parse(JSON.stringify(obj))

class ClaudeRelayService {
  constructor() {
    this.claudeApiUrl = 'https://api.anthropic.com/v1/messages?beta=true'
    // 🧹 内存优化：用于存储请求体字符串，避免闭包捕获
    this.bodyStore = new Map()
    this._bodyStoreIdCounter = 0
    this.apiVersion = config.claude.apiVersion
    this.betaHeader = config.claude.betaHeader
    this.systemPrompt = config.claude.systemPrompt
    this.claudeCodeSystemPrompt = "You are Claude Code, Anthropic's official CLI for Claude."
    // 与 sub2api claudeCodeSystemPromptExpansion 对齐：真实 CLI 主 system
    // 中与具体工具无关的通用段落（身份总述 + 安全声明 + URL 告警 +
    // Tone and style）。伪装路径用它把 system 形态从 1 块凑到 3 块，
    // 体量贴近真实 CC，同时刻意排除 # Doing tasks 等工具专属指令，
    // 避免污染被代理用户的实际行为。
    this.claudeCodeSystemPromptExpansion =
      'You are an interactive agent that helps users with software engineering tasks. Use the instructions below and the tools available to you to assist the user.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\nIMPORTANT: You must NEVER generate or guess URLs for the user unless you are confident that the URLs are for helping the user with programming. You may use URLs provided by the user in their messages or local files.\n\n# Tone and style\n - Only use emojis if the user explicitly requests it. Avoid using emojis in all communication unless asked.\n - Your responses should be short and concise.\n - When referencing specific functions or pieces of code include the pattern file_path:line_number to allow the user to easily navigate to the source code location.\n - When referencing GitHub issues or pull requests, use the owner/repo#123 format (e.g. anthropics/claude-code#100) so they render as clickable links.\n - Do not use a colon before tool calls. Your tool calls may not be shown directly in the output, so text like "Let me read the file:" followed by a read tool call should just be "Let me read the file." with a period.'
    this.toolNameSuffix = null
    this.toolNameSuffixGeneratedAt = 0
    this.toolNameSuffixTtlMs = 60 * 60 * 1000
  }

  // 🔧 根据模型ID和客户端传递的 anthropic-beta 获取最终的 header
  _getBetaHeader(modelId, clientBetaHeader, requestPayload = null) {
    const OAUTH_BETA = 'oauth-2025-04-20'
    const CLAUDE_CODE_BETA = 'claude-code-20250219'
    const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'
    const TOOL_STREAMING_BETA = 'fine-grained-tool-streaming-2025-05-14'

    const isHaikuModel = modelId && modelId.toLowerCase().includes('haiku')
    const stripToolStreaming = shouldStripFineGrainedToolStreamingBeta(
      modelId || requestPayload?.model,
      requestPayload
    )
    const baseBetas = isHaikuModel
      ? [OAUTH_BETA, INTERLEAVED_THINKING_BETA]
      : [CLAUDE_CODE_BETA, OAUTH_BETA, INTERLEAVED_THINKING_BETA, TOOL_STREAMING_BETA]

    const betaList = []
    const seen = new Set()
    const addBeta = (beta) => {
      if (!beta || seen.has(beta)) {
        return
      }
      if (stripToolStreaming && beta === TOOL_STREAMING_BETA) {
        return
      }
      seen.add(beta)
      betaList.push(beta)
    }

    baseBetas.forEach(addBeta)

    if (clientBetaHeader) {
      clientBetaHeader
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .forEach(addBeta)
    }

    if (this._hasExtendedCacheTtl(requestPayload)) {
      addBeta(EXTENDED_CACHE_TTL_BETA)
    }

    if (this._hasCacheControl(requestPayload)) {
      addBeta(PROMPT_CACHING_SCOPE_BETA)
    }

    if (
      requestPayload?.context_management &&
      typeof requestPayload.context_management === 'object'
    ) {
      addBeta(CONTEXT_MANAGEMENT_BETA)
    }

    if (this._hasToolChangeBlocks(requestPayload)) {
      addBeta(MID_CONVERSATION_TOOL_CHANGES_BETA)
    }
    if (this._hasInlineToolDefinition(requestPayload)) {
      addBeta(INLINE_TOOLS_BETA)
    }

    return betaList.join(',')
  }

  // beta token 是否存在于最终 anthropic-beta header
  _betaHeaderContains(betaHeader, token) {
    if (typeof betaHeader !== 'string' || !betaHeader) {
      return false
    }
    return betaHeader
      .split(',')
      .map((t) => t.trim())
      .includes(token)
  }

  // 当 field 存在且 beta header 不含任一 requiredToken 时删除该字段。
  // 返回是否发生了实际删除。
  _stripBodyFieldUnlessBeta(body, field, betaHeader, requiredTokens) {
    if (!body || body[field] === undefined) {
      return false
    }
    for (const token of requiredTokens) {
      if (this._betaHeaderContains(betaHeader, token)) {
        return false
      }
    }
    delete body[field]
    return true
  }

  // messages[].output_config：mid-conversation-output-config beta
  // 专属字段。顶层 output_config/effort 不受该 beta 约束，仅净化
  // 消息内字段（pi-ai / Harness 会为 opus5 生成这类控制消息）。
  _stripMessageOutputConfigUnlessBeta(body, betaHeader) {
    if (this._betaHeaderContains(betaHeader, MID_CONVERSATION_OUTPUT_CONFIG_BETA)) {
      return false
    }
    if (!body || !Array.isArray(body.messages)) {
      return false
    }
    let changed = false
    body.messages.forEach((msg) => {
      if (msg && typeof msg === 'object' && msg.output_config !== undefined) {
        delete msg.output_config
        changed = true
      }
    })
    return changed
  }

  // thinking.block_binding：Fable 5.1 的会话前缀绑定控制，受
  // thinking-binding-controls beta 保护；缺 token 时上游拒收。
  _stripThinkingBlockBindingUnlessBeta(body, betaHeader) {
    if (this._betaHeaderContains(betaHeader, THINKING_BINDING_CONTROLS_BETA)) {
      return false
    }
    if (body && body.thinking && typeof body.thinking === 'object') {
      if (body.thinking.block_binding !== undefined) {
        delete body.thinking.block_binding
        return true
      }
    }
    return false
  }

  // beta↔body 能力对称净化：缺对应 beta token 的 body 字段会被
  // 上游 Pydantic extra='forbid' 拒收（400 Extra inputs are not
  // permitted）。按最终 anthropic-beta header 决定保留/剥离。
  _sanitizeBodyForBetaTokens(body, betaHeader) {
    if (!body || typeof body !== 'object') {
      return body
    }
    const stripped = []

    if (
      this._stripBodyFieldUnlessBeta(body, 'context_management', betaHeader, [
        CONTEXT_MANAGEMENT_BETA
      ])
    ) {
      stripped.push('context_management')
    }
    if (this._stripThinkingBlockBindingUnlessBeta(body, betaHeader)) {
      stripped.push('thinking.block_binding')
    }
    if (
      this._stripBodyFieldUnlessBeta(body, 'fallbacks', betaHeader, [SERVER_SIDE_FALLBACK_BETA])
    ) {
      stripped.push('fallbacks')
    }
    if (
      this._stripBodyFieldUnlessBeta(body, 'fallback_credit_token', betaHeader, [
        SERVER_SIDE_FALLBACK_BETA,
        FALLBACK_CREDIT_BETA,
        FALLBACK_CREDIT_LEGACY_BETA
      ])
    ) {
      stripped.push('fallback_credit_token')
    }
    if (this._stripMessageOutputConfigUnlessBeta(body, betaHeader)) {
      stripped.push('messages[].output_config')
    }

    if (stripped.length > 0) {
      logger.debug(
        `Stripped beta-gated body fields missing matching anthropic-beta token: ${stripped.join(
          ', '
        )}`
      )
    }
    return body
  }

  _buildStandardRateLimitMessage(resetTime) {
    if (!resetTime) {
      return '此专属账号已触发 Anthropic 限流控制。'
    }
    const formattedReset = formatDateWithTimezone(resetTime)
    return `此专属账号已触发 Anthropic 限流控制，将于 ${formattedReset} 自动恢复。`
  }

  _buildOpusLimitMessage(resetTime) {
    if (!resetTime) {
      return '此专属账号的Opus模型已达到周使用限制，请尝试切换其他模型后再试。'
    }
    const formattedReset = formatDateWithTimezone(resetTime)
    return `此专属账号的Opus模型已达到周使用限制，将于 ${formattedReset} 自动恢复，请尝试切换其他模型后再试。`
  }

  _buildNurtureLimitedResponse(accountId, reason) {
    // 全号/专属养号挡路：回 403，让 new-api 自动禁用该渠道。
    logger.warn(
      `🌱 Account ${accountId} blocked by nurture guard (${reason || 'unknown'}), returning 403`
    )
    const response = claudeAccountNurtureService.buildNurtureLimitHttpResponse(reason, 403)
    return {
      ...response,
      headers: {
        ...response.headers,
        'retry-after': response.headers['Retry-After']
      },
      accountId,
      nurtureReason: reason
    }
  }

  _buildRetryableNurtureResponse(accountId, reason) {
    logger.warn(
      `🌱 Account ${accountId} blocked by nurture guard (${reason || 'unknown'}), returning retryable 429`
    )
    const response = claudeAccountNurtureService.buildRetryableNurtureLimitHttpResponse(reason)
    return {
      ...response,
      headers: {
        ...response.headers,
        'retry-after': response.headers['Retry-After']
      },
      accountId,
      nurtureReason: reason
    }
  }

  _shouldRewriteSharedPoolErrorAsRetryable(
    statusCode,
    accountType,
    isDedicatedOfficialAccount,
    extraCondition = true
  ) {
    return (
      extraCondition &&
      accountType === 'claude-official' &&
      !isDedicatedOfficialAccount &&
      (statusCode === 403 || statusCode === 429)
    )
  }

  _writeRetryableSharedPoolResponse(responseStream, accountId, limitKind = 'shared_pool') {
    const retryableResponse = this._buildRetryableSharedPoolRateLimitResponse(accountId, limitKind)
    responseStream.status(retryableResponse.statusCode)
    Object.entries(retryableResponse.headers).forEach(([key, value]) => {
      responseStream.setHeader(key, value)
    })
    responseStream.end(retryableResponse.body)
    return retryableResponse
  }

  _buildAllRateLimitedResponse(error) {
    // 所有符合条件的账号都因可恢复限流被排除：回可重试 429，让上游换渠道，不要禁用渠道
    logger.warn(
      `🚦 All eligible Claude accounts temporarily limited (nurture=${error.nurtureBlockedCount || 0}, recoverable=${error.nonNurtureExcludedCount || 0}), returning retryable 429`
    )
    const retryAfter = String(error.retryAfterSeconds || 30)
    return {
      statusCode: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': retryAfter,
        'retry-after': retryAfter
      },
      body: JSON.stringify({
        error: {
          type: 'rate_limit_error',
          code: 'crs_rate_limited',
          message: 'CRS account pool is temporarily rate limited; retry another upstream channel.',
          metadata: {
            source: 'claude-relay-service',
            retryable: true,
            disable_channel: false,
            limit_kind: 'rate_limit',
            retry_after_seconds: error.retryAfterSeconds || 30,
            retry_at: error.retryAt || null
          }
        }
      })
    }
  }

  _buildNoAvailableAccountsResponse(error) {
    // 账号池已无任何可调度账号（封禁/未授权/停用，非限流或养号，不可自愈）：
    // 回 429 + disable_channel:true，让上游 new-api 判定渠道失效并自动禁用，
    // 避免落到兜底 500 使渠道保持启用、持续打到一个死池子。
    logger.warn(
      `🚫 No Claude accounts available in pool (${error?.message || 'unknown'}), returning retryable 429`
    )
    const retryAfter = String(error?.retryAfterSeconds || 30)
    return {
      statusCode: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': retryAfter,
        'retry-after': retryAfter
      },
      body: JSON.stringify({
        error: {
          type: 'rate_limit_error',
          code: 'crs_no_available_accounts',
          message:
            error?.message ||
            'No Claude accounts available in pool; retry another upstream channel.',
          metadata: {
            source: 'claude-relay-service',
            retryable: false,
            disable_channel: true,
            limit_kind: 'no_available_accounts'
          }
        }
      })
    }
  }

  _buildRetryableSharedPoolRateLimitResponse(accountId, limitKind = 'shared_pool') {
    logger.warn(
      `All shared Claude accounts tried for this request are temporarily rate limited; returning retryable 429`
    )
    return {
      statusCode: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': '1',
        'retry-after': '1'
      },
      body: JSON.stringify({
        error: {
          type: 'rate_limit_error',
          code: 'crs_rate_limited',
          message:
            'CRS shared account pool is temporarily rate limited; retry another upstream channel.',
          metadata: {
            source: 'claude-relay-service',
            retryable: true,
            disable_channel: false,
            limit_kind: limitKind || 'shared_pool'
          }
        }
      }),
      accountId
    }
  }

  async _buildTrafficGuardrailResponse(requestBody, apiKeyData) {
    const nurtureConfig = await accountNurtureConfigService.getConfig()
    const evaluation = evaluateClaudeTrafficGuardrail(requestBody, nurtureConfig.trafficGuardrails)
    if (evaluation.allowed) {
      return null
    }

    logger.performance('claude_request_guardrail_blocked', {
      apiKeyId: apiKeyData?.id || null,
      apiKeyName: apiKeyData?.name || null,
      model: requestBody?.model || null,
      metrics: evaluation.metrics,
      violations: evaluation.violations
    })
    logger.warn(
      `🚦 Claude request blocked by traffic guardrail: ${evaluation.violations
        .map((violation) => `${violation.code}=${violation.actual}/${violation.limit}`)
        .join(', ')}`
    )

    const retryAfter = String(evaluation.limits.retryAfterSeconds)
    return {
      statusCode: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': retryAfter,
        'retry-after': retryAfter
      },
      body: JSON.stringify({
        error: {
          type: 'rate_limit_error',
          code: 'claude_request_guardrail',
          message: 'Request exceeds the configured Claude traffic guardrail.',
          metadata: {
            source: 'claude-relay-service',
            retryable: true,
            disable_channel: false,
            limit_kind: 'request_guardrail',
            violations: evaluation.violations
          }
        }
      })
    }
  }

  async _enforceNurtureBeforeRelay(accountId, accountType) {
    if (accountType !== 'claude-official') {
      return null
    }

    const evaluation = await claudeAccountNurtureService.evaluate(accountId, {
      incrementRpm: true,
      incrementInflight: true
    })
    if (evaluation.blocked) {
      await claudeAccountNurtureService.recordBlocked(accountId, evaluation)
      return this._buildRetryableNurtureResponse(accountId, evaluation.reason)
    }

    return null
  }

  _isDedicatedOfficialClaudeAccount(apiKeyData, accountId, accountType) {
    return (
      accountType === 'claude-official' &&
      Boolean(apiKeyData?.claudeAccountId) &&
      !String(apiKeyData.claudeAccountId).startsWith('group:') &&
      apiKeyData.claudeAccountId === accountId
    )
  }

  _shouldFailoverSharedNurtureBlock(apiKeyData, accountId, accountType, options = {}) {
    return (
      accountType === 'claude-official' &&
      !this._isDedicatedOfficialClaudeAccount(apiKeyData, accountId, accountType) &&
      Number(options.accountFailoverAttempt || 0) < SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS
    )
  }

  async _retryAfterSharedNurtureBlock({ accountId, sessionHash, options, retry }) {
    const failoverAttempt = Number(options.accountFailoverAttempt || 0) + 1
    const excludeAccountIds = [
      ...new Set([...(options.excludeAccountIds || []), accountId].filter(Boolean))
    ]
    if (sessionHash) {
      await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
    }
    logger.warn(
      `🔄 Retrying request on another account after nurture block on ${accountId} (failover ${failoverAttempt}/${SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS})`
    )
    return retry({
      ...options,
      accountFailoverAttempt: failoverAttempt,
      excludeAccountIds
    })
  }

  // 🧾 提取错误消息文本
  _extractErrorMessage(body) {
    return extractClaudeOAuthError(body).message
  }

  async _classifyClaudeOAuthError(statusCode, body) {
    const nurtureConfig = await accountNurtureConfigService.getConfig()
    return classifyClaudeOAuthError(body, statusCode, {
      blockedPatterns: nurtureConfig.oauthErrorPatterns?.blocked,
      revokedPatterns: nurtureConfig.oauthErrorPatterns?.revoked
    })
  }

  async _handlePermissionDenied403({
    accountId,
    accountType,
    sessionHash = null,
    oauthError = {},
    retryCount = 0,
    model = null,
    apiKeyName = null,
    responseHeaders = null,
    errorBody = null,
    isStream = false
  }) {
    const streamPrefix = isStream ? '[Stream] ' : ''
    const retrySuffix = retryCount > 0 ? ` after ${retryCount} retries` : ''
    const requestId = this._getHeaderValueCaseInsensitive(responseHeaders, 'request-id') || null
    logger.warn(
      `🚫 ${streamPrefix}Permission denied (403) detected for account ${accountId}${retrySuffix}, recording history without account cooldown`
    )
    await Promise.resolve(
      upstreamErrorHelper.recordErrorHistory(
        accountId,
        accountType,
        403,
        oauthError.kind || 'permission_denied',
        {
          oauthErrorKind: oauthError.kind || 'permission_denied',
          oauthErrorCode: oauthError.errorCode || 'CLAUDE_OAUTH_PERMISSION_DENIED',
          model,
          apiKeyName,
          requestId,
          errorBody
        }
      )
    ).catch(() => {})
    if (typeof unifiedClaudeScheduler.markRecentTransient403 === 'function') {
      unifiedClaudeScheduler.markRecentTransient403(accountId)
    }
    if (sessionHash) {
      await Promise.resolve(unifiedClaudeScheduler.clearSessionMapping(sessionHash)).catch(() => {})
    }
  }

  async _recoverClaudeOAuth401({
    accountId,
    accountType,
    sessionHash = null,
    alreadyRetried = false,
    oauthError = {},
    detectionSource = 'relay_oauth_401_recovery',
    rejectedAccessToken = null
  }) {
    if (accountType !== 'claude-official') {
      return { retry: false, handled: false }
    }

    if (alreadyRetried) {
      const errorMessage = oauthError.message
        ? `OAuth remained unauthorized after token refresh: ${oauthError.message}`
        : 'OAuth remained unauthorized after a successful token refresh'
      await unifiedClaudeScheduler.markAccountUnauthorized(accountId, accountType, sessionHash, {
        statusCode: 401,
        errorKind: 'oauth_revoked',
        errorCode: 'CLAUDE_OAUTH_REPEATED_401',
        errorMessage,
        detectionSource,
        force: true
      })
      return { retry: false, handled: true }
    }

    if (rejectedAccessToken && typeof claudeAccountService.getRotatedAccessToken === 'function') {
      const rotatedToken = await claudeAccountService.getRotatedAccessToken(
        accountId,
        rejectedAccessToken
      )
      if (rotatedToken) {
        logger.info(
          `🔄 OAuth 401 for account ${accountId} recovered from concurrent token rotation without refreshing`
        )
        return { retry: true, handled: false, accessToken: rotatedToken, rotated: true }
      }
    }

    logger.warn(`🔄 OAuth 401 for account ${accountId}, forcing one token refresh before stopping`)
    try {
      const refreshResult = await claudeAccountService.refreshAccountToken(accountId)
      return { retry: true, handled: false, accessToken: refreshResult.accessToken }
    } catch (refreshError) {
      logger.warn(
        `⚠️ OAuth 401 recovery refresh failed for account ${accountId}: ${refreshError.message}`
      )
      return { retry: false, handled: refreshError.isPermanentOAuthError === true }
    }
  }

  // 🚫 检查是否为组织被禁用/封禁错误
  // 支持两种场景：
  //   1. HTTP 400 + "this organization has been disabled"（原有）
  //   2. HTTP 403 + "OAuth authentication is currently not allowed for this organization"（封禁后新返回格式）
  async _isOrganizationDisabledError(statusCode, body) {
    return (await this._classifyClaudeOAuthError(statusCode, body)).kind === 'account_blocked'
  }

  // 🔍 判断是否是真实的 Claude Code 请求
  isRealClaudeCodeRequest(requestBody) {
    return ClaudeCodeValidator.includesClaudeCodeSystemPrompt(requestBody, 1)
  }

  _isClaudeCodeUserAgent(clientHeaders) {
    const userAgent = clientHeaders?.['user-agent'] || clientHeaders?.['User-Agent']
    return typeof userAgent === 'string' && /^claude-cli\/[^\s]+\s+\(/i.test(userAgent)
  }

  _extractBillingHeaderRawVersion(text) {
    if (typeof text !== 'string') {
      return null
    }
    const tokenMatch = text.match(/\bcc_version=([^\s;]+)/)
    if (!tokenMatch) {
      return null
    }
    return tokenMatch[1]
  }

  _extractPlausibleBillingHeaderVersion(text) {
    const rawToken = this._extractBillingHeaderRawVersion(text)
    if (!rawToken) {
      return null
    }
    const parsedMatch = rawToken.match(/^(\d+\.\d+\.\d+)(?:\.[0-9a-fA-F]{3})?$/)
    if (!parsedMatch) {
      return null
    }
    const version = parsedMatch[1]
    return userAgentPoolService.isPlausibleClaudeCliVersion(version) ? version : null
  }

  _hasImplausibleBillingHeaderVersion(requestPayload) {
    const system = Array.isArray(requestPayload?.system) ? requestPayload.system : []
    return system.some((item) => {
      if (
        !item ||
        item.type !== 'text' ||
        typeof item.text !== 'string' ||
        !item.text.trimStart().startsWith(BILLING_HEADER_PREFIX)
      ) {
        return false
      }
      const rawToken = this._extractBillingHeaderRawVersion(item.text)
      if (!rawToken) {
        return false
      }
      return !this._extractPlausibleBillingHeaderVersion(item.text)
    })
  }

  _extractClaudeCodeUserAgentFromBillingHeader(requestPayload) {
    const system = Array.isArray(requestPayload?.system) ? requestPayload.system : []
    const billingItem = system.find(
      (item) =>
        item &&
        item.type === 'text' &&
        typeof item.text === 'string' &&
        item.text.trim().startsWith('x-anthropic-billing-header:')
    )

    if (!billingItem) {
      return null
    }

    const version = this._extractPlausibleBillingHeaderVersion(billingItem.text)
    if (!version) {
      return null
    }

    const entrypointMatch = billingItem.text.match(/\bcc_entrypoint=([^;\s]+)/)
    const rawEntrypoint =
      entrypointMatch && entrypointMatch[1].trim() ? entrypointMatch[1].trim() : 'cli'
    const entrypoint = userAgentPoolService.hasClaudeThirdPartyMarker(rawEntrypoint)
      ? 'cli'
      : rawEntrypoint
    return `claude-cli/${version} (external, ${entrypoint})`
  }

  _resolveClaudeUserAgent(
    headers,
    requestPayload,
    isRealClaudeCode,
    unifiedUA,
    accountUA = '',
    accountUserAgentMode = ''
  ) {
    let resolved
    const defaultUA =
      typeof userAgentPoolService.getDefaultClaudeUserAgent === 'function'
        ? userAgentPoolService.getDefaultClaudeUserAgent()
        : LEGACY_CLAUDE_USER_AGENT_FALLBACK
    if (accountUserAgentMode === 'pinned' && typeof accountUA === 'string' && accountUA.trim()) {
      resolved = userAgentPoolService.sanitizeClaudeOAuthUserAgent(accountUA, defaultUA)
    } else if (unifiedUA) {
      resolved = userAgentPoolService.sanitizeClaudeOAuthUserAgent(unifiedUA, defaultUA)
    } else {
      const userAgent = headers?.['user-agent'] || headers?.['User-Agent']
      if (
        typeof userAgent === 'string' &&
        (/^claude-cli\//i.test(userAgent.trim()) ||
          userAgentPoolService.hasClaudeThirdPartyMarker(userAgent))
      ) {
        resolved = userAgentPoolService.sanitizeClaudeOAuthUserAgent(userAgent, defaultUA)
      } else if (isRealClaudeCode) {
        resolved = userAgentPoolService.sanitizeClaudeOAuthUserAgent(
          this._extractClaudeCodeUserAgentFromBillingHeader(requestPayload) || defaultUA,
          defaultUA
        )
      } else {
        resolved = userAgent || defaultUA
      }
    }

    // 计费头里的 cc_version 和 3 位指纹是客户端自己算好的一对。
    // UA 版本若被抬到别的号，上游对得上指纹却对不上版本。
    if (isRealClaudeCode) {
      return this._alignUserAgentVersionToBilling(resolved, requestPayload)
    }
    return resolved
  }

  _alignUserAgentVersionToBilling(userAgent, requestPayload) {
    const billingUserAgent = this._extractClaudeCodeUserAgentFromBillingHeader(requestPayload)
    const billingVersion = userAgentPoolService.extractClaudeCodeVersion(billingUserAgent)
    if (!billingVersion || typeof userAgent !== 'string') {
      return userAgent
    }
    const currentVersion = userAgentPoolService.extractClaudeCodeVersion(userAgent)
    if (!currentVersion || currentVersion === billingVersion) {
      return /^claude-cli\//i.test(userAgent) ? userAgent : billingUserAgent
    }
    return userAgent.replace(`claude-cli/${currentVersion}`, `claude-cli/${billingVersion}`)
  }

  _hasClaudeCodeIdentityHeaders(clientHeaders) {
    const xApp = this._getHeaderValueCaseInsensitive(clientHeaders, 'x-app')
    const anthropicBeta = this._getHeaderValueCaseInsensitive(clientHeaders, 'anthropic-beta')
    const claudeCodeSessionId = this._getHeaderValueCaseInsensitive(
      clientHeaders,
      'x-claude-code-session-id'
    )

    if (
      typeof xApp !== 'string' ||
      !xApp.trim() ||
      typeof anthropicBeta !== 'string' ||
      !anthropicBeta.toLowerCase().includes('claude-code') ||
      typeof claudeCodeSessionId !== 'string' ||
      !claudeCodeSessionId.trim()
    ) {
      return false
    }

    return true
  }

  _isActualClaudeCodeRequest(requestBody, clientHeaders) {
    return this.isRealClaudeCodeRequest(requestBody) && this._isClaudeCodeUserAgent(clientHeaders)
  }

  _getHeaderValueCaseInsensitive(headers, key) {
    if (!headers || typeof headers !== 'object') {
      return undefined
    }
    const lowerKey = key.toLowerCase()
    for (const candidate of Object.keys(headers)) {
      if (candidate.toLowerCase() === lowerKey) {
        return headers[candidate]
      }
    }
    return undefined
  }

  _extractTextFromContent(content) {
    if (typeof content === 'string') {
      return content
    }
    if (!Array.isArray(content)) {
      return ''
    }
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }

  _extractSystemText(system) {
    if (typeof system === 'string') {
      return system
    }
    if (!Array.isArray(system)) {
      return ''
    }
    return system
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }

  _isAgentViewAuxiliaryRequest(requestBody, clientHeaders) {
    if (requestBody?.stream === true) {
      return false
    }

    const appHeader = this._getHeaderValueCaseInsensitive(clientHeaders, 'x-app')
    const systemText = this._extractSystemText(requestBody?.system)
    const messageText = Array.isArray(requestBody?.messages)
      ? requestBody.messages
          .map((message) => this._extractTextFromContent(message?.content))
          .join('\n')
      : ''

    const isLegacyAgentViewRequest =
      appHeader === 'cli-bg' &&
      (systemText.includes('A user kicked off a Claude Code agent') ||
        messageText.includes('2-4 word lowercase label for this job'))

    // new-api 的安全监控请求是内部辅助判定，不代表承载业务请求的账号已经耗尽。
    // 使用多字段联合签名，避免仅凭一段可伪造文本绕过账号保护。
    const isSecurityMonitorRequest =
      /^claude-sonnet-5(?:$|[-.])/.test(String(requestBody?.model || '').toLowerCase()) &&
      Number(requestBody?.max_tokens) > 0 &&
      Number(requestBody?.max_tokens) <= 64 &&
      systemText.includes('You are a security monitor for autonomous AI coding agents.') &&
      messageText.includes('<transcript>') &&
      Array.isArray(requestBody?.stop_sequences) &&
      requestBody.stop_sequences.includes('</block>')

    return isLegacyAgentViewRequest || isSecurityMonitorRequest
  }

  _isClaudeCodeCredentialError(body) {
    const message = this._extractErrorMessage(body)
    if (!message) {
      return false
    }
    const lower = message.toLowerCase()
    return (
      lower.includes('only authorized for use with claude code') ||
      lower.includes('cannot be used for other api requests')
    )
  }

  // 💰 检查是否为 "Extra usage required" 的非限流 429
  // Anthropic 对未开启 Extra Usage 的账户请求长上下文模型时返回此错误
  // 这不是真正的限流，不应标记账户为 rate limited
  _isExtraUsageRequired429(statusCode, body) {
    if (statusCode !== 429) {
      return false
    }
    const message = this._extractErrorMessage(body)
    if (!message) {
      return false
    }
    return message.toLowerCase().includes('extra usage')
  }

  _getUnifiedRateLimitStatus(headers, window) {
    return String(
      this._getHeaderValueCaseInsensitive(
        headers,
        `anthropic-ratelimit-unified-${window}-status`
      ) || ''
    )
      .trim()
      .toLowerCase()
  }

  // 5h 和 7d 用量窗口都还 allowed 时，这次 429 不是窗口耗尽
  // （常见于 extra usage / overage / 组织策略），不能按周限额去封模型或整号。
  // 7d_oi=rejected 除外：那是 Fable 专属周限额。
  _areUsageWindowsStillAllowed(headers) {
    return (
      this._getUnifiedRateLimitStatus(headers, '5h') === 'allowed' &&
      this._getUnifiedRateLimitStatus(headers, '7d') === 'allowed' &&
      this._getUnifiedRateLimitStatus(headers, '7d_oi') !== 'rejected'
    )
  }

  // Anthropic 周限额剩余最多约 7 天。超过这个窗口的 unified-reset
  // （生产里反复出现 2026-09-01T00:00:00Z）是账单/日历边界，不能当周额度。
  _isImplausibleWeeklyReset(resetTimestamp) {
    if (!Number.isFinite(resetTimestamp) || resetTimestamp <= 0) {
      return false
    }
    return resetTimestamp * 1000 - Date.now() > (7 * 24 * 60 + 6 * 60) * 60 * 1000
  }

  _shouldSkipLongCapRateLimit(headers, resetTimestamp) {
    return (
      this._areUsageWindowsStillAllowed(headers) || this._isImplausibleWeeklyReset(resetTimestamp)
    )
  }

  _resolveEffective429ResetTimestamp(headers, requestModelFamily = null) {
    if (
      requestModelFamily === 'fable' &&
      this._getUnifiedRateLimitStatus(headers, '7d_oi') === 'rejected'
    ) {
      const fableResetHeader = this._getHeaderValueCaseInsensitive(
        headers,
        'anthropic-ratelimit-unified-7d_oi-reset'
      )
      const parsedFableReset = fableResetHeader ? parseInt(fableResetHeader, 10) : NaN
      if (!Number.isNaN(parsedFableReset)) {
        return parsedFableReset
      }
    }

    const resetHeader = this._getHeaderValueCaseInsensitive(
      headers,
      'anthropic-ratelimit-unified-reset'
    )
    return resetHeader ? parseInt(resetHeader, 10) : NaN
  }

  // Anthropic 的 unified-reset 既可能指向 5 小时整号窗口，也可能指向模型家族周限额。
  // 只有明确排除 5 小时窗口后，才允许把账号继续用于其它模型。
  _isModelFamilyRateLimit(headers, resetTimestamp, body = null) {
    if (!Number.isFinite(resetTimestamp) || resetTimestamp <= 0) {
      return false
    }

    if (this._shouldSkipLongCapRateLimit(headers, resetTimestamp)) {
      return false
    }

    const fiveHourStatus = this._getUnifiedRateLimitStatus(headers, '5h')

    // 上游已有实测：5h-status=allowed 且返回 429 时，命中的是独立周限额。
    // 仅在 7d 不是 allowed（已拒绝或未返回）时维持这个判断。
    if (fiveHourStatus === 'allowed') {
      return true
    }
    // 只要上游明确给出其它 5 小时状态，就保守按整号限流处理。
    if (fiveHourStatus) {
      return false
    }
    if (this._getUnifiedRateLimitStatus(headers, '7d_oi') === 'rejected') {
      return true
    }

    const message = this._extractErrorMessage(body).toLowerCase()
    if (/\bweekly\b|\b7[\s-]?day\b|\bseven[\s-]?day\b/.test(message)) {
      return true
    }

    // 无状态头时，超过一个完整 5 小时窗口的 reset 才可能是周级限额。
    // 额外留 10 分钟时钟偏差，避免把 5 小时整号限额误判成模型级。
    const resetDelayMs = resetTimestamp * 1000 - Date.now()
    return resetDelayMs > (5 * 60 + 10) * 60 * 1000
  }

  async _applyNoResetRateLimitCooldown(accountId, accountType, sessionHash, context = '') {
    if (accountType === 'claude-official') {
      const account = await claudeAccountService.getAccount(accountId).catch(() => null)
      if (account?.disableAutoProtection === true || account?.disableAutoProtection === 'true') {
        logger.info(
          `🛡️ Account ${account.name || accountId} (${accountId}) has auto-protection disabled, skipping headerless 429 cooldown`
        )
        upstreamErrorHelper
          .recordErrorHistory(accountId, accountType, 429, 'rate_limit')
          .catch(() => {})
        return { success: true, skipped: true }
      }
    }

    logger.warn(
      `⚠️ ${context ? `${context} ` : ''}429 without authoritative reset header for account ${accountId}; applying short cooldown`
    )
    await upstreamErrorHelper.markTempUnavailable(accountId, accountType, 429).catch(() => {})
    if (sessionHash) {
      await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
    }
    return { success: true }
  }

  // 「非用量窗口」429 的兜底确认：上游 429 时经常缺 5h/7d-status 头，
  // 且 unified-reset 偶发返回账单/日历边界（如 2026-11-01），
  // _shouldSkipLongCapRateLimit 会把真实的额度耗尽 429 误判成非限流，
  // 只给短冷却，导致打满额账号反复回池被继续打。
  // 这里对 claude-official 调一次权威的 OAuth usage 接口：
  //   - 5h 用量 ≥99% 且有未来 resets_at → 返回其秒级时间戳（按 5h 停调度）
  //   - 否则 7d 用量 ≥99% 且有未来 resets_at → 返回其秒级时间戳（按 7d 停调度）
  //   - 都不是（extra usage / overage 等）→ 返回 null，由调用方回退短冷却
  async _resolveUsageCapResetTimestamp(accountId, accountType) {
    if (accountType !== 'claude-official') {
      return null
    }
    try {
      const usageData = await claudeAccountService.fetchOAuthUsage(accountId)
      if (usageData) {
        await claudeAccountService.updateClaudeUsageSnapshot(accountId, usageData)
      }
      if (!usageData) {
        return null
      }
      const candidates = [
        { label: '5h', window: usageData.five_hour },
        { label: '7d', window: usageData.seven_day }
      ]
      for (const { label, window } of candidates) {
        const utilization = Number(window?.utilization)
        if (!Number.isFinite(utilization) || utilization < 99) {
          continue
        }
        const resetMs = Date.parse(window?.resets_at || '')
        if (Number.isFinite(resetMs) && resetMs > Date.now()) {
          logger.warn(
            `🚫 Account ${accountId} 429 confirmed by OAuth usage: ${label} utilization=${utilization}%, resets at ${new Date(resetMs).toISOString()}`
          )
          return Math.floor(resetMs / 1000)
        }
        logger.warn(
          `⚠️ Account ${accountId} ${label} utilization=${utilization}% but no future resets_at; skipping usage-cap fallback`
        )
      }
    } catch (error) {
      logger.warn(
        `Failed to confirm usage cap for account ${accountId}: ${error.message}; falling back to short cooldown`
      )
    }
    return null
  }

  // 「非用量窗口」429 的统一入口：先用 OAuth usage 权威确认是否额度耗尽，
  // 耗尽 → 按真实 resets_at 停调度（自动恢复）；否则走原有的短冷却。
  async _applyNonQuotaRateLimitCooldown(
    accountId,
    accountType,
    sessionHash,
    context = '',
    headers = null
  ) {
    const usageResetTimestamp = await this._resolveUsageCapResetTimestamp(accountId, accountType)
    if (usageResetTimestamp) {
      await unifiedClaudeScheduler.markAccountRateLimited(
        accountId,
        accountType,
        sessionHash,
        usageResetTimestamp
      )
      await upstreamErrorHelper
        .markTempUnavailable(
          accountId,
          accountType,
          429,
          upstreamErrorHelper.parseRetryAfter(headers)
        )
        .catch(() => {})
      return { success: true, usageCapConfirmed: true }
    }
    return await this._applyNoResetRateLimitCooldown(accountId, accountType, sessionHash, context)
  }

  async _recordPassiveUsageSafe(accountId, accountType, headers) {
    if (
      accountType !== 'claude-official' ||
      !headers ||
      typeof claudeAccountService.recordPassiveUsageFromHeaders !== 'function'
    ) {
      return
    }
    try {
      await claudeAccountService.recordPassiveUsageFromHeaders(accountId, headers)
    } catch (error) {
      logger.debug(
        `Passive usage header sampling failed for account ${accountId}: ${error.message}`
      )
    }
  }

  _toPascalCaseToolName(name) {
    const parts = name.split(/[_-]/).filter(Boolean)
    if (parts.length === 0) {
      return name
    }
    const pascal = parts
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
      .join('')
    return `${pascal}_tool`
  }

  _getToolNameSuffix() {
    const now = Date.now()
    if (!this.toolNameSuffix || now - this.toolNameSuffixGeneratedAt > this.toolNameSuffixTtlMs) {
      this.toolNameSuffix = Math.random().toString(36).substring(2, 8)
      this.toolNameSuffixGeneratedAt = now
    }
    return this.toolNameSuffix
  }

  _toRandomizedToolName(name) {
    const suffix = this._getToolNameSuffix()
    return `${name}_${suffix}`
  }

  _shouldPreserveToolName(name, tool = null) {
    if (tool && typeof tool.type === 'string' && SERVER_TOOL_TYPE_PATTERN.test(tool.type)) {
      return true
    }
    if (RESERVED_TOOL_NAMES.has(name)) {
      return true
    }
    return /^[A-Z][A-Za-z0-9]*$/.test(name)
  }

  _transformToolNamesInRequestBody(body, options = {}) {
    if (!body || typeof body !== 'object') {
      return null
    }

    const useRandomized = options.useRandomizedToolNames === true
    const forwardMap = new Map()
    const reverseMap = new Map()

    const transformName = (name, tool = null) => {
      if (typeof name !== 'string' || name.length === 0) {
        return name
      }
      if (this._shouldPreserveToolName(name, tool)) {
        return name
      }
      if (forwardMap.has(name)) {
        return forwardMap.get(name)
      }
      const transformed = useRandomized
        ? this._toRandomizedToolName(name)
        : this._toPascalCaseToolName(name)
      if (transformed !== name) {
        forwardMap.set(name, transformed)
        reverseMap.set(transformed, name)
      }
      return transformed
    }

    if (Array.isArray(body.tools)) {
      body.tools.forEach((tool) => {
        if (tool && typeof tool.name === 'string') {
          tool.name = transformName(tool.name, tool)
        }
      })
    }

    if (body.tool_choice && typeof body.tool_choice === 'object') {
      if (typeof body.tool_choice.name === 'string') {
        body.tool_choice.name = transformName(body.tool_choice.name)
      }
    }

    const transformToolReference = (ref) => {
      if (!ref || typeof ref !== 'object' || ref.type !== 'tool_reference') {
        return
      }
      if (typeof ref.tool_name === 'string') {
        ref.tool_name = transformName(ref.tool_name)
      }
      if (typeof ref.name === 'string') {
        ref.name = transformName(ref.name)
      }
    }

    if (Array.isArray(body.messages)) {
      body.messages.forEach((message) => {
        const content = message?.content
        if (Array.isArray(content)) {
          content.forEach((block) => {
            if (block?.type === 'tool_use' && typeof block.name === 'string') {
              block.name = transformName(block.name)
            }
            if (block?.type === 'tool_reference') {
              transformToolReference(block)
            }
            if (block?.type === 'tool_result' && Array.isArray(block.content)) {
              block.content.forEach(transformToolReference)
            }
            if (
              block?.type === 'tool_search_tool_result' &&
              Array.isArray(block.content?.tool_references)
            ) {
              block.content.tool_references.forEach(transformToolReference)
            }
            if (
              (block?.type === 'tool_addition' || block?.type === 'tool_removal') &&
              block.tool &&
              typeof block.tool === 'object'
            ) {
              if (typeof block.tool.name === 'string') {
                block.tool.name = transformName(block.tool.name)
              }
              if (
                block.tool.type === 'tool_definition' &&
                block.tool.definition &&
                typeof block.tool.definition.name === 'string'
              ) {
                block.tool.definition.name = transformName(block.tool.definition.name)
              }
            }
          })
        }
      })
    }

    return reverseMap.size > 0 ? reverseMap : null
  }

  _normalizeToolChangeBlocks(body) {
    if (!body || !Array.isArray(body.messages)) {
      return body
    }

    let normalized = 0
    let dropped = 0
    const messages = []

    for (const message of body.messages) {
      if (!message || !Array.isArray(message.content)) {
        messages.push(message)
        continue
      }

      const content = []
      for (const block of message.content) {
        if (!block || (block.type !== 'tool_addition' && block.type !== 'tool_removal')) {
          content.push(block)
          continue
        }

        let { tool } = block
        if (tool && typeof tool === 'object' && !tool.type && typeof tool.name === 'string') {
          tool = { type: 'tool_reference', name: tool.name }
          normalized += 1
        }

        if (!tool || typeof tool !== 'object') {
          const nameSource = block.name || block.tool_name
          const name = typeof nameSource === 'string' ? nameSource.trim() : ''
          if (!name) {
            dropped += 1
            continue
          }
          const { name: _name, tool_name: _toolName, tool: _tool, ...rest } = block
          tool = { type: 'tool_reference', name }
          content.push({ ...rest, tool })
          normalized += 1
          continue
        }

        if (tool !== block.tool) {
          content.push({ ...block, tool })
        } else {
          content.push(block)
        }
      }

      if (content.length > 0) {
        messages.push({ ...message, content })
      } else if (message.content.length > 0) {
        dropped += 1
      } else {
        messages.push(message)
      }
    }

    body.messages = messages
    if (normalized > 0 || dropped > 0) {
      logger.warn(
        `🧹 Normalized ${normalized} malformed tool change block(s) and dropped ${dropped} unrecoverable block(s)`
      )
    }
    return body
  }

  _restoreToolName(name, toolNameMap) {
    if (!toolNameMap || toolNameMap.size === 0) {
      return name
    }
    return toolNameMap.get(name) || name
  }

  _restoreToolNamesInContentBlocks(content, toolNameMap) {
    if (!Array.isArray(content)) {
      return
    }

    content.forEach((block) => {
      if (!block || typeof block !== 'object') {
        return
      }
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        block.name = this._restoreToolName(block.name, toolNameMap)
      }
      if (block.type === 'tool_reference') {
        if (typeof block.tool_name === 'string') {
          block.tool_name = this._restoreToolName(block.tool_name, toolNameMap)
        }
        if (typeof block.name === 'string') {
          block.name = this._restoreToolName(block.name, toolNameMap)
        }
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        this._restoreToolNamesInContentBlocks(block.content, toolNameMap)
      }
      if (
        block.type === 'tool_search_tool_result' &&
        Array.isArray(block.content?.tool_references)
      ) {
        this._restoreToolNamesInContentBlocks(block.content.tool_references, toolNameMap)
      }
    })
  }

  _restoreToolNamesInResponseObject(responseBody, toolNameMap) {
    if (!responseBody || typeof responseBody !== 'object') {
      return
    }

    if (Array.isArray(responseBody.content)) {
      this._restoreToolNamesInContentBlocks(responseBody.content, toolNameMap)
    }

    if (responseBody.message && Array.isArray(responseBody.message.content)) {
      this._restoreToolNamesInContentBlocks(responseBody.message.content, toolNameMap)
    }
  }

  _restoreToolNamesInResponseBody(responseBody, toolNameMap) {
    if (!responseBody || !toolNameMap || toolNameMap.size === 0) {
      return responseBody
    }

    if (typeof responseBody === 'string') {
      try {
        const parsed = JSON.parse(responseBody)
        this._restoreToolNamesInResponseObject(parsed, toolNameMap)
        return JSON.stringify(parsed)
      } catch (error) {
        return responseBody
      }
    }

    if (typeof responseBody === 'object') {
      this._restoreToolNamesInResponseObject(responseBody, toolNameMap)
    }

    return responseBody
  }

  _restoreToolNamesInStreamEvent(event, toolNameMap) {
    if (!event || typeof event !== 'object') {
      return
    }

    if (event.content_block && typeof event.content_block === 'object') {
      this._restoreToolNamesInContentBlocks([event.content_block], toolNameMap)
    }

    if (event.delta && event.delta.type === 'tool_use') {
      if (typeof event.delta.name === 'string') {
        event.delta.name = this._restoreToolName(event.delta.name, toolNameMap)
      }
    }

    if (event.message && Array.isArray(event.message.content)) {
      this._restoreToolNamesInContentBlocks(event.message.content, toolNameMap)
    }

    if (Array.isArray(event.content)) {
      this._restoreToolNamesInContentBlocks(event.content, toolNameMap)
    }
  }

  _createToolNameStripperStreamTransformer(streamTransformer, toolNameMap) {
    if (!toolNameMap || toolNameMap.size === 0) {
      return streamTransformer
    }

    return (payload) => {
      const transformed = streamTransformer ? streamTransformer(payload) : payload
      if (!transformed || typeof transformed !== 'string') {
        return transformed
      }

      const lines = transformed.split('\n')
      const updated = lines.map((line) => {
        if (!line.startsWith('data:')) {
          return line
        }
        const jsonStr = line.slice(5).trimStart()
        if (!jsonStr || jsonStr === '[DONE]') {
          return line
        }
        try {
          const data = JSON.parse(jsonStr)
          this._restoreToolNamesInStreamEvent(data, toolNameMap)
          return `data: ${JSON.stringify(data)}`
        } catch (error) {
          return line
        }
      })

      return updated.join('\n')
    }
  }

  // 🚀 转发请求到Claude API
  async relayRequest(
    requestBody,
    apiKeyData,
    clientRequest,
    clientResponse,
    clientHeaders,
    options = {}
  ) {
    let upstreamRequest = null
    let queueLockAcquired = false
    let queueRequestId = null
    let selectedAccountId = null
    let bodyStoreIdNonStream = null // 🧹 在 try 块外声明，以便 finally 清理

    try {
      const guardrailResponse = await this._buildTrafficGuardrailResponse(requestBody, apiKeyData)
      if (guardrailResponse) {
        return guardrailResponse
      }

      // 调试日志：查看API Key数据
      logger.info('🔍 API Key data received:', {
        apiKeyName: apiKeyData.name,
        enableModelRestriction: apiKeyData.enableModelRestriction,
        restrictedModels: apiKeyData.restrictedModels,
        requestedModel: requestBody.model
      })

      // 请求模型所属的限流家族（opus/sonnet/haiku/fable），决定 429 记入哪个限流桶
      const requestModelFamily = getRateLimitModelFamily(requestBody?.model)
      const isOpusModelRequest = requestModelFamily === 'opus'

      // 生成会话哈希用于sticky会话
      const sessionHash = sessionHelper.generateSessionHash(requestBody)

      const safeguardGate = await claudeSafeguardService.checkRequestBlocked({
        apiKeyData,
        requestBody,
        clientHeaders,
        sessionHash
      })
      if (safeguardGate.blocked) {
        logger.warn(
          `🛡️ Blocked request by session safeguard circuit breaker (${safeguardGate.matchedKey}) for API key ${apiKeyData?.name || apiKeyData?.id || 'anon'}`
        )
        return {
          statusCode: safeguardGate.statusCode,
          headers: safeguardGate.headers,
          body: safeguardGate.body
        }
      }

      // 选择可用的Claude账户（支持专属绑定和sticky会话）
      const isCountTokensRequest = Boolean(
        options.customPath === '/v1/messages/count_tokens' || options.skipUsageRecord
      )
      let accountSelection
      try {
        accountSelection = await unifiedClaudeScheduler.selectAccountForApiKey(
          apiKeyData,
          sessionHash,
          requestBody.model,
          null,
          clientHeaders,
          {
            excludeAccountIds: options.excludeAccountIds || [],
            isStream: false,
            isCountTokens: isCountTokensRequest
          }
        )
      } catch (error) {
        if (Number(options.accountFailoverAttempt || 0) > 0) {
          error.isFailoverSelectionError = true
          throw error
        }
        if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
          const limitMessage = this._buildStandardRateLimitMessage(error.rateLimitEndAt)
          logger.warn(
            `🚫 Dedicated account ${error.accountId} is rate limited for API key ${apiKeyData.name}, returning 403`
          )
          return {
            statusCode: 403,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              error: 'upstream_rate_limited',
              message: limitMessage
            }),
            accountId: error.accountId
          }
        }
        if (claudeAccountNurtureService.isNurtureSchedulerError(error)) {
          return this._buildNurtureLimitedResponse(error.accountId, error.nurtureReason)
        }
        if (error.code === 'CLAUDE_ALL_RATE_LIMITED') {
          return this._buildAllRateLimitedResponse(error)
        }
        if (error.code === 'CLAUDE_NO_ACCOUNTS_AVAILABLE') {
          return this._buildNoAvailableAccountsResponse(error)
        }
        if (error.code === 'CLAUDE_ALL_TEMPORARILY_UNAVAILABLE') {
          return upstreamErrorHelper.buildTempUnavailableHttpResponse(error)
        }
        if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
          logger.warn(
            `🚫 Dedicated account ${error.accountId} is unavailable (${error.reason}) for API key ${apiKeyData.name}, returning 503`
          )
          return {
            statusCode: 503,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              error: 'dedicated_account_unavailable',
              message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
            }),
            accountId: error.accountId
          }
        }
        throw error
      }
      const { accountId } = accountSelection
      const { accountType } = accountSelection
      selectedAccountId = accountId

      logger.info(
        `📤 Processing API request for key: ${apiKeyData.name || apiKeyData.id}, account: ${accountId} (${accountType})${sessionHash ? `, session: ${sessionHash}` : ''}`
      )

      const nurtureBlockedResponse = await this._enforceNurtureBeforeRelay(accountId, accountType)
      if (nurtureBlockedResponse) {
        if (this._shouldFailoverSharedNurtureBlock(apiKeyData, accountId, accountType, options)) {
          try {
            return await this._retryAfterSharedNurtureBlock({
              accountId,
              sessionHash,
              options,
              retry: (nextOptions) =>
                this.relayRequest(
                  requestBody,
                  apiKeyData,
                  clientRequest,
                  clientResponse,
                  clientHeaders,
                  nextOptions
                )
            })
          } catch (failoverError) {
            if (!failoverError?.isFailoverSelectionError) {
              throw failoverError
            }
            logger.warn(
              `⚠️ No healthy account available after nurture block on ${accountId}: ${failoverError.message}`
            )
          }
          return nurtureBlockedResponse
        }
        return this._buildNurtureLimitedResponse(accountId, nurtureBlockedResponse.nurtureReason)
      }

      // 📬 用户消息队列处理：如果是用户消息请求，需要获取队列锁
      if (userMessageQueueService.isUserMessageRequest(requestBody)) {
        // 校验 accountId 非空，避免空值污染队列锁键
        if (!accountId || accountId === '') {
          logger.error('❌ accountId missing for queue lock in relayRequest')
          throw new Error('accountId missing for queue lock')
        }
        // 获取账户信息以检查账户级串行队列配置
        const accountForQueue = await claudeAccountService.getAccount(accountId)
        const accountConfig = accountForQueue
          ? { maxConcurrency: parseInt(accountForQueue.maxConcurrency || '0', 10) }
          : null
        const queueResult = await userMessageQueueService.acquireQueueLock(
          accountId,
          null,
          null,
          accountConfig
        )
        if (!queueResult.acquired && !queueResult.skipped) {
          // 区分 Redis 后端错误和队列超时
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          // 结构化性能日志，用于后续统计
          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            apiKeyName: apiKeyData.name,
            backendError: isBackendError ? queueResult.errorMessage : undefined
          })

          logger.warn(
            `📬 User message queue ${errorType} for account ${accountId}, key: ${apiKeyData.name}`,
            isBackendError ? { backendError: queueResult.errorMessage } : {}
          )
          return {
            statusCode,
            headers: {
              'Content-Type': 'application/json',
              'x-user-message-queue-error': errorType
            },
            body: JSON.stringify({
              type: 'error',
              error: {
                type: errorType,
                code: errorCode,
                message: errorMessage
              }
            }),
            accountId
          }
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `📬 User message queue lock acquired for account ${accountId}, requestId: ${queueRequestId}`
          )
        }
      }

      // 获取账户信息
      let account = await claudeAccountService.getAccount(accountId)

      if (isOpusModelRequest) {
        await claudeAccountService.clearExpiredOpusRateLimit(accountId)
        account = await claudeAccountService.getAccount(accountId)
      }

      const isDedicatedOfficialAccount =
        accountType === 'claude-official' &&
        apiKeyData.claudeAccountId &&
        !apiKeyData.claudeAccountId.startsWith('group:') &&
        apiKeyData.claudeAccountId === accountId

      let opusRateLimitActive = false
      let opusRateLimitEndAt = null
      if (isOpusModelRequest) {
        opusRateLimitActive = await claudeAccountService.isAccountOpusRateLimited(accountId)
        opusRateLimitEndAt = account?.opusRateLimitEndAt || null
      }

      if (isOpusModelRequest && isDedicatedOfficialAccount && opusRateLimitActive) {
        const limitMessage = this._buildOpusLimitMessage(opusRateLimitEndAt)
        logger.warn(
          `🚫 Dedicated account ${account?.name || accountId} is under Opus weekly limit until ${opusRateLimitEndAt}`
        )
        return {
          statusCode: 403,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            error: 'opus_weekly_limit',
            message: limitMessage
          }),
          accountId
        }
      }

      // 获取有效的访问token
      let accessToken = await claudeAccountService.getValidAccessToken(accountId)

      const isRealClaudeCodeRequest = this._isActualClaudeCodeRequest(requestBody, clientHeaders)
      const processedBody = this._processRequestBody(
        requestBody,
        account,
        isRealClaudeCodeRequest,
        sessionHash
      )
      // 🧹 内存优化：存储到 bodyStore，避免闭包捕获
      const originalBodyString = JSON.stringify(processedBody)
      bodyStoreIdNonStream = ++this._bodyStoreIdCounter
      this.bodyStore.set(bodyStoreIdNonStream, originalBodyString)

      // 获取代理配置
      const proxyAgent = await this._getProxyAgent(accountId)

      // 设置客户端断开监听器
      const handleClientDisconnect = () => {
        logger.info('🔌 Client disconnected, aborting upstream request')
        if (upstreamRequest && !upstreamRequest.destroyed) {
          upstreamRequest.destroy()
        }
      }

      // 监听客户端断开事件
      if (clientRequest) {
        clientRequest.once('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.once('close', handleClientDisconnect)
      }

      const makeRequestWithRetries = async (requestOptions) => {
        const maxRetries = this._shouldRetryOn403(accountType, isDedicatedOfficialAccount) ? 2 : 0
        let retryCount = 0
        let response
        let shouldRetry = false

        do {
          // 🧹 每次重试从 bodyStore 解析新对象，避免闭包捕获
          let retryRequestBody
          try {
            retryRequestBody = JSON.parse(this.bodyStore.get(bodyStoreIdNonStream))
          } catch (parseError) {
            logger.error(`❌ Failed to parse body for retry: ${parseError.message}`)
            throw new Error(`Request body parse failed: ${parseError.message}`)
          }
          response = await this._makeClaudeRequest(
            retryRequestBody,
            accessToken,
            proxyAgent,
            clientHeaders,
            accountId,
            (req) => {
              upstreamRequest = req
            },
            {
              ...requestOptions,
              isRealClaudeCodeRequest
            }
          )

          const retrySafeguardVerdict =
            response.statusCode === 403
              ? classifyClaudeSafeguardOutcome({
                  statusCode: response.statusCode,
                  body: response.body
                })
              : { blocked: false }
          shouldRetry =
            response.statusCode === 403 && !retrySafeguardVerdict.blocked && retryCount < maxRetries
          if (shouldRetry) {
            retryCount++
            logger.warn(
              `🔄 403 error for account ${accountId}, retry ${retryCount}/${maxRetries} after 2s`
            )
            await this._sleep(2000)
          }
        } while (shouldRetry)

        return { response, retryCount }
      }

      let requestOptions = options
      let { response, retryCount } = await makeRequestWithRetries(requestOptions)

      if (
        this._isClaudeCodeCredentialError(response.body) &&
        requestOptions.useRandomizedToolNames !== true
      ) {
        requestOptions = { ...requestOptions, useRandomizedToolNames: true }
        ;({ response, retryCount } = await makeRequestWithRetries(requestOptions))
      }

      let oauth401Handled = false
      if (response.statusCode === 401) {
        const oauthError = await this._classifyClaudeOAuthError(response.statusCode, response.body)
        if (oauthError.kind === 'access_token_invalid') {
          const recovery = await this._recoverClaudeOAuth401({
            accountId,
            accountType,
            sessionHash,
            oauthError,
            detectionSource: 'relay_non_stream_401_recovery',
            rejectedAccessToken: accessToken
          })
          oauth401Handled = recovery.handled

          if (recovery.retry) {
            ;({ accessToken } = recovery)
            ;({ response, retryCount } = await makeRequestWithRetries(requestOptions))

            if (response.statusCode === 401) {
              const retryOauthError = await this._classifyClaudeOAuthError(
                response.statusCode,
                response.body
              )
              const retryRecovery = await this._recoverClaudeOAuth401({
                accountId,
                accountType,
                sessionHash,
                alreadyRetried: true,
                oauthError: retryOauthError,
                detectionSource: 'relay_non_stream_401_recovery'
              })
              oauth401Handled = retryRecovery.handled
            } else {
              logger.info(`✅ OAuth 401 retry succeeded for account ${accountId}`)
            }
          }
        }
      }

      // 如果进行了重试，记录最终结果
      if (retryCount > 0) {
        if (response.statusCode === 403) {
          logger.error(`🚫 403 error persists for account ${accountId} after ${retryCount} retries`)
        } else {
          logger.info(
            `✅ 403 retry successful for account ${accountId} on attempt ${retryCount}, got status ${response.statusCode}`
          )
        }
      }

      // 📬 请求已发送成功，立即释放队列锁（无需等待响应处理完成）
      // 因为 Claude API 限流基于请求发送时刻计算（RPM），不是请求完成时刻
      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          queueLockAcquired = false // 标记已释放，防止 finally 重复释放
          logger.debug(
            `📬 User message queue lock released early for account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock early for account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }

      response.accountId = accountId
      response.accountType = accountType

      // 移除监听器（请求成功完成）
      if (clientRequest) {
        clientRequest.removeListener('close', handleClientDisconnect)
      }
      if (clientResponse) {
        clientResponse.removeListener('close', handleClientDisconnect)
      }

      // 供非 2xx 错误处理和后续共享账号故障切换共同使用。
      // 必须在分支外声明：成功响应也会继续执行故障切换判定。
      let shouldFailoverForRateLimit = false
      let suppressFailoverForAuxiliaryRequest = false
      const safeguardVerdict = classifyClaudeSafeguardOutcome({
        statusCode: response.statusCode,
        body: response.body
      })

      // 检查响应是否为限流错误或认证错误
      if (response.statusCode !== 200 && response.statusCode !== 201) {
        if (safeguardVerdict.blocked) {
          logger.warn(
            `🛡️ Upstream ${response.statusCode} matched Claude Safeguard (${safeguardVerdict.kind}/${safeguardVerdict.category}) on account ${accountId}; blocking session without account cooldown or failover`
          )
          await claudeSafeguardService.recordSafeguardBlock({
            apiKeyData,
            requestBody,
            clientHeaders,
            sessionHash,
            verdict: safeguardVerdict,
            accountId
          })
          const requestId =
            this._getHeaderValueCaseInsensitive(response.headers, 'request-id') || null
          await Promise.resolve(
            upstreamErrorHelper.recordErrorHistory(
              accountId,
              accountType,
              response.statusCode,
              safeguardVerdict.kind,
              {
                safeguardKind: safeguardVerdict.kind,
                safeguardCategory: safeguardVerdict.category,
                model: requestBody?.model || null,
                apiKeyName: apiKeyData?.name || apiKeyData?.id || null,
                requestId,
                errorBody: redactSafeguardEvidence(response.body)
              }
            )
          ).catch(() => {})
          return response
        }

        let isRateLimited = false
        let isModelFamilyRateLimited = false
        let rateLimitResetTimestamp = null
        let dedicatedRateLimitMessage = null
        const oauthError = await this._classifyClaudeOAuthError(response.statusCode, response.body)

        if (oauthError.kind === 'account_blocked') {
          logger.error(
            `🚫 OAuth account blocked error (${response.statusCode}) detected for account ${accountId}, marking as blocked`
          )
          await unifiedClaudeScheduler.markAccountBlocked(accountId, accountType, sessionHash, {
            statusCode: oauthError.statusCode || response.statusCode,
            errorKind: oauthError.kind,
            errorCode: oauthError.errorCode,
            errorMessage: oauthError.message,
            detectionSource: 'relay_non_stream_response',
            force: true
          })
        } else if (oauthError.kind === 'oauth_revoked') {
          logger.error(
            `🚫 OAuth credentials revoked (${response.statusCode}) for account ${accountId}, marking as unauthorized`
          )
          await unifiedClaudeScheduler.markAccountUnauthorized(
            accountId,
            accountType,
            sessionHash,
            {
              statusCode: oauthError.statusCode || response.statusCode,
              errorKind: oauthError.kind,
              errorCode: oauthError.errorCode,
              errorMessage: oauthError.message,
              detectionSource: 'relay_non_stream_response',
              force: true
            }
          )
        }
        // 检查是否为401状态码（未授权）
        else if (response.statusCode === 401 && !oauth401Handled) {
          logger.warn(`🔐 Unauthorized error (401) detected for account ${accountId}`)

          // 记录401错误
          await this.recordUnauthorizedError(accountId)

          // 检查是否需要标记为异常（遇到1次401就停止调度）
          const errorCount = await this.getUnauthorizedErrorCount(accountId)
          logger.info(
            `🔐 Account ${accountId} has ${errorCount} consecutive 401 errors in the last 5 minutes`
          )

          if (errorCount >= 1) {
            logger.error(
              `❌ Account ${accountId} encountered 401 error (${errorCount} errors), temporarily pausing`
            )
          }
          await upstreamErrorHelper
            .markTempUnavailable(accountId, accountType, 401, null, {
              oauthErrorKind: oauthError.kind,
              oauthErrorCode: oauthError.errorCode
            })
            .catch(() => {})
          if (sessionHash) {
            await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
          }
        } else if (response.statusCode === 403) {
          await this._handlePermissionDenied403({
            accountId,
            accountType,
            sessionHash,
            oauthError,
            retryCount,
            model: requestBody?.model || null,
            apiKeyName: apiKeyData?.name || apiKeyData?.id || null,
            responseHeaders: response.headers,
            errorBody: response.body,
            isStream: false
          })
        } else if (response.statusCode === 529) {
          logger.warn(`🚫 Overload error (529) detected for account ${accountId}`)

          if (config.claude.overloadHandling.enabled > 0) {
            try {
              await claudeAccountService.markAccountOverloaded(accountId)
              logger.info(
                `🚫 Account ${accountId} marked as overloaded for ${config.claude.overloadHandling.enabled} minutes`
              )
            } catch (overloadError) {
              logger.error(`❌ Failed to mark account as overloaded: ${accountId}`, overloadError)
            }
          } else {
            logger.info(`🚫 529 error handling is disabled, skipping account overload marking`)
          }
          await upstreamErrorHelper.markTempUnavailable(accountId, accountType, 529).catch(() => {})
        }
        // 检查是否为5xx状态码
        else if (response.statusCode >= 500 && response.statusCode < 600) {
          logger.warn(`🔥 Server error (${response.statusCode}) detected for account ${accountId}`)
          await this._handleServerError(accountId, response.statusCode, sessionHash)
        }
        // 检查是否为429状态码
        else if (response.statusCode === 429) {
          await this._recordPassiveUsageSafe(accountId, accountType, response.headers)
          // 💰 先检查是否为 "Extra usage required" 的非限流 429
          if (this._isExtraUsageRequired429(response.statusCode, response.body)) {
            logger.info(
              `💰 [Non-Stream] "Extra usage required" 429 for account ${accountId}, skipping rate limit marking`
            )
          } else {
            const parsedResetTimestamp = this._resolveEffective429ResetTimestamp(
              response.headers,
              requestModelFamily
            )
            if (this._shouldSkipLongCapRateLimit(response.headers, parsedResetTimestamp)) {
              logger.warn(
                `⚠️ [Non-Stream] 429 for account ${accountId} is not a usage-window cap (5h=${this._getUnifiedRateLimitStatus(response.headers, '5h') || 'missing'}, 7d=${this._getUnifiedRateLimitStatus(response.headers, '7d') || 'missing'}, reset=${Number.isNaN(parsedResetTimestamp) ? 'missing' : new Date(parsedResetTimestamp * 1000).toISOString()}); checking OAuth usage before cooldown`
              )
              await this._applyNonQuotaRateLimitCooldown(
                accountId,
                accountType,
                sessionHash,
                'Non-quota 429',
                response.headers
              )
            } else if (
              requestModelFamily &&
              !Number.isNaN(parsedResetTimestamp) &&
              this._isModelFamilyRateLimit(response.headers, parsedResetTimestamp, response.body)
            ) {
              // 模型级限额：只停用该模型家族，不改写为账号级限流
              const modelRateLimitResult = await claudeAccountService.markAccountModelRateLimited(
                accountId,
                requestModelFamily,
                parsedResetTimestamp
              )
              const modelRateLimitApplied = modelRateLimitResult?.skipped !== true
              if (modelRateLimitApplied) {
                logger.warn(
                  `🚫 Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
                )
                isModelFamilyRateLimited = true
              }

              if (isDedicatedOfficialAccount && modelRateLimitApplied) {
                const limitMessage = isOpusModelRequest
                  ? this._buildOpusLimitMessage(parsedResetTimestamp)
                  : this._buildStandardRateLimitMessage(parsedResetTimestamp)
                return {
                  statusCode: 403,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    error: isOpusModelRequest ? 'opus_weekly_limit' : 'upstream_rate_limited',
                    message: limitMessage
                  }),
                  accountId
                }
              }
            } else {
              isRateLimited = true
              if (!Number.isNaN(parsedResetTimestamp)) {
                rateLimitResetTimestamp = parsedResetTimestamp
                logger.info(
                  `🕐 Extracted rate limit reset timestamp: ${rateLimitResetTimestamp} (${new Date(rateLimitResetTimestamp * 1000).toISOString()})`
                )
              }
              // 仅在拿到权威 reset 头时构建专属限流提示；无 reset 头的 429 大概率不是真实限流，
              // 直接透传上游错误，避免被改写为 403 "upstream_rate_limited" 误导客户端
              if (isDedicatedOfficialAccount && rateLimitResetTimestamp) {
                dedicatedRateLimitMessage = this._buildStandardRateLimitMessage(
                  rateLimitResetTimestamp || account?.rateLimitEndAt
                )
              }
            }
          }
        } else {
          // 检查响应体中的错误信息
          try {
            const responseBody =
              typeof response.body === 'string' ? JSON.parse(response.body) : response.body
            if (
              responseBody &&
              responseBody.error &&
              responseBody.error.message &&
              responseBody.error.message.toLowerCase().includes("exceed your account's rate limit")
            ) {
              isRateLimited = true
            }
          } catch (e) {
            // 如果解析失败，检查原始字符串
            if (
              response.body &&
              response.body.toLowerCase().includes("exceed your account's rate limit")
            ) {
              isRateLimited = true
            }
          }
        }

        if (isRateLimited) {
          const isAgentViewAuxiliaryRequest = this._isAgentViewAuxiliaryRequest(
            requestBody,
            clientHeaders
          )
          if (isAgentViewAuxiliaryRequest) {
            suppressFailoverForAuxiliaryRequest = true
            logger.warn(
              `🚫 Agent View auxiliary request hit 429 for account ${accountId}; skipping account-level rate-limit marking`
            )
          } else {
            if (!rateLimitResetTimestamp) {
              // 不按 5 小时窗口封号，但必须短暂隔离并清除粘性会话，确保共享池换到其它账号。
              await this._applyNoResetRateLimitCooldown(
                accountId,
                accountType,
                sessionHash,
                'Non-stream'
              )
            } else {
              if (isDedicatedOfficialAccount && !dedicatedRateLimitMessage) {
                dedicatedRateLimitMessage = this._buildStandardRateLimitMessage(
                  rateLimitResetTimestamp || account?.rateLimitEndAt
                )
              }
              logger.warn(
                `🚫 Rate limit detected for account ${accountId}, status: ${response.statusCode}`
              )
              // 标记账号为限流状态并删除粘性会话映射，传递准确的重置时间戳
              await unifiedClaudeScheduler.markAccountRateLimited(
                accountId,
                accountType,
                sessionHash,
                rateLimitResetTimestamp
              )
              await upstreamErrorHelper
                .markTempUnavailable(
                  accountId,
                  accountType,
                  429,
                  upstreamErrorHelper.parseRetryAfter(response.headers)
                )
                .catch(() => {})
            }
          }

          if (dedicatedRateLimitMessage) {
            return {
              statusCode: 403,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                error: 'upstream_rate_limited',
                message: dedicatedRateLimitMessage
              }),
              accountId
            }
          }
        }

        shouldFailoverForRateLimit =
          (isRateLimited || isModelFamilyRateLimited) && !suppressFailoverForAuxiliaryRequest
      } else if (response.statusCode === 200 || response.statusCode === 201) {
        // 提取5小时会话窗口状态
        // 使用大小写不敏感的方式获取响应头
        const get5hStatus = (headers) => {
          if (!headers) {
            return null
          }
          // HTTP头部名称不区分大小写，需要处理不同情况
          return (
            headers['anthropic-ratelimit-unified-5h-status'] ||
            headers['Anthropic-Ratelimit-Unified-5h-Status'] ||
            headers['ANTHROPIC-RATELIMIT-UNIFIED-5H-STATUS']
          )
        }

        const sessionWindowStatus = get5hStatus(response.headers)
        if (sessionWindowStatus) {
          logger.info(`📊 Session window status for account ${accountId}: ${sessionWindowStatus}`)
          // 保存会话窗口状态到账户数据
          await claudeAccountService.updateSessionWindowStatus(accountId, sessionWindowStatus)
        }

        await this._recordPassiveUsageSafe(accountId, accountType, response.headers)

        await claudeAccountNurtureService.recordRequestSuccess(accountId)

        if (accountType === 'claude-official') {
          try {
            await claudeAccountService.pinSuccessfulRequestIdentity(
              accountId,
              response.headers,
              'relay_non_stream_success'
            )
          } catch (identityError) {
            logger.error(
              `❌ Failed to pin successful outbound identity for account ${accountId}:`,
              identityError
            )
          }
        }

        // 请求成功，清除401和500错误计数
        await this.clearUnauthorizedErrors(accountId)
        await claudeAccountService.clearInternalErrors(accountId)
        if (typeof unifiedClaudeScheduler.clearRecentTransient403 === 'function') {
          unifiedClaudeScheduler.clearRecentTransient403(accountId)
        }
        // 如果请求成功，检查并移除限流状态
        const isRateLimited = await unifiedClaudeScheduler.isAccountRateLimited(
          accountId,
          accountType
        )
        if (isRateLimited) {
          await unifiedClaudeScheduler.removeAccountRateLimit(accountId, accountType)
        }

        // 如果请求成功，检查并移除过载状态
        try {
          const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
          if (isOverloaded) {
            await claudeAccountService.removeAccountOverload(accountId)
          }
        } catch (overloadError) {
          logger.error(
            `❌ Failed to check/remove overload status for account ${accountId}:`,
            overloadError
          )
        }

        // 只有真实的 Claude Code 请求才更新 headers
        if (
          clientHeaders &&
          Object.keys(clientHeaders).length > 0 &&
          this.isRealClaudeCodeRequest(requestBody)
        ) {
          await claudeCodeHeadersService.storeAccountHeaders(accountId, clientHeaders)
        }

        if (safeguardVerdict.blocked) {
          logger.warn(
            `🛡️ Upstream 200 matched Claude Safeguard/refusal (${safeguardVerdict.kind}) on account ${accountId}; recording session block`
          )
          await claudeSafeguardService.recordSafeguardBlock({
            apiKeyData,
            requestBody,
            clientHeaders,
            sessionHash,
            verdict: safeguardVerdict,
            accountId
          })
        }
      }

      // 共享账号的单账号 403/429 已在上面被隔离。不要把它立即升级为
      // 整个上游渠道的错误：重新调度一次，让当前请求有机会使用健康账号。
      if (
        this._shouldFailoverToAnotherSharedAccount(
          response.statusCode,
          shouldFailoverForRateLimit,
          accountType,
          isDedicatedOfficialAccount,
          options
        )
      ) {
        const failoverAttempt = (options.accountFailoverAttempt || 0) + 1
        const excludeAccountIds = [
          ...new Set([...(options.excludeAccountIds || []), accountId].filter(Boolean))
        ]
        logger.warn(
          `🔄 Retrying non-stream request on another account after ${response.statusCode} from ${accountId} (failover ${failoverAttempt}/${SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS})`
        )
        try {
          return await this.relayRequest(
            requestBody,
            apiKeyData,
            clientRequest,
            clientResponse,
            clientHeaders,
            { ...options, accountFailoverAttempt: failoverAttempt, excludeAccountIds }
          )
        } catch (failoverError) {
          if (!failoverError?.isFailoverSelectionError) {
            throw failoverError
          }
          logger.warn(
            `⚠️ No healthy account available for non-stream failover after ${response.statusCode} from ${accountId}: ${failoverError.message}`
          )
        }
      }

      if (
        this._shouldRewriteSharedPoolErrorAsRetryable(
          response.statusCode,
          accountType,
          isDedicatedOfficialAccount,
          response.statusCode === 403 ||
            shouldFailoverForRateLimit ||
            suppressFailoverForAuxiliaryRequest
        )
      ) {
        return this._buildRetryableSharedPoolRateLimitResponse(
          accountId,
          suppressFailoverForAuxiliaryRequest
            ? 'agent_view_auxiliary'
            : response.statusCode === 403
              ? 'shared_pool_forbidden'
              : 'shared_pool'
        )
      }

      // 记录成功的API调用并打印详细的usage数据
      let responseBody = null
      try {
        responseBody = typeof response.body === 'string' ? JSON.parse(response.body) : response.body
      } catch (e) {
        logger.debug('Failed to parse response body for usage logging')
      }

      if (responseBody && responseBody.usage) {
        const { usage } = responseBody
        if (response.statusCode === 200 || response.statusCode === 201) {
          await claudeAntiDistillationService.observeNonStreamUsage({
            apiKeyData,
            account,
            accountId,
            accountType,
            model: requestBody?.model,
            isStream: false,
            isCountTokens: isCountTokensRequest,
            usage
          })
        }
        // 打印原始usage数据为JSON字符串
        logger.info(
          `📊 === Non-Stream Request Usage Summary === Model: ${requestBody.model}, Usage: ${JSON.stringify(usage)}`
        )
      } else {
        // 如果没有usage数据，使用估算值
        const inputTokens = requestBody.messages
          ? requestBody.messages.reduce((sum, msg) => sum + (msg.content?.length || 0), 0) / 4
          : 0
        const outputTokens = response.content
          ? response.content.reduce((sum, content) => sum + (content.text?.length || 0), 0) / 4
          : 0

        logger.info(
          `✅ API request completed - Key: ${apiKeyData.name}, Account: ${accountId}, Model: ${requestBody.model}, Input: ~${Math.round(inputTokens)} tokens (estimated), Output: ~${Math.round(outputTokens)} tokens (estimated)`
        )
      }

      // 在响应中添加accountId，以便调用方记录账户级别统计
      response.accountId = accountId
      return response
    } catch (error) {
      logger.error(
        `❌ Claude relay request failed for key: ${apiKeyData.name || apiKeyData.id}:`,
        error.message
      )
      throw error
    } finally {
      // 🧹 清理 bodyStore
      if (bodyStoreIdNonStream !== null) {
        this.bodyStore.delete(bodyStoreIdNonStream)
      }
      // 📬 释放用户消息队列锁（兜底，正常情况下已在请求发送后提前释放）
      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  _isValidToolUseId(id) {
    return typeof id === 'string' && TOOL_USE_ID_PATTERN.test(id)
  }

  _hasThinkingSignature(block) {
    return typeof block?.signature === 'string' && block.signature.trim().length > 0
  }

  // 上游对 tool_use.id / tool_result.tool_use_id 只接受 [a-zA-Z0-9_-]。
  // 非法字符替换成下划线，并同步改写配对的 tool_result。
  _sanitizeToolUseIds(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages
    }

    const usedIds = new Set()
    const idMap = new Map()

    for (const message of messages) {
      if (!Array.isArray(message?.content)) {
        continue
      }
      for (const block of message.content) {
        if (block?.type === 'tool_use' && this._isValidToolUseId(block.id)) {
          usedIds.add(block.id)
          idMap.set(block.id, block.id)
        }
      }
    }

    const allocate = (original) => {
      if (idMap.has(original)) {
        return idMap.get(original)
      }
      const raw = typeof original === 'string' ? original : ''
      let base = raw.replace(/[^a-zA-Z0-9_-]/g, '_')
      if (!base) {
        base = 'toolu_sanitized'
      }
      let candidate = base
      let suffix = 2
      while (usedIds.has(candidate)) {
        candidate = `${base}_${suffix}`
        suffix += 1
      }
      usedIds.add(candidate)
      idMap.set(original, candidate)
      return candidate
    }

    let rewritten = 0
    for (const message of messages) {
      if (!Array.isArray(message?.content)) {
        continue
      }
      for (const block of message.content) {
        if (block?.type !== 'tool_use' || this._isValidToolUseId(block.id)) {
          continue
        }
        if (typeof block.id !== 'string') {
          continue
        }
        const nextId = allocate(block.id)
        if (nextId !== block.id) {
          block.id = nextId
          rewritten += 1
        }
      }
    }

    for (const message of messages) {
      if (!Array.isArray(message?.content)) {
        continue
      }
      for (const block of message.content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') {
          continue
        }
        const mapped = idMap.get(block.tool_use_id)
        if (mapped && mapped !== block.tool_use_id) {
          block.tool_use_id = mapped
          continue
        }
        if (!this._isValidToolUseId(block.tool_use_id)) {
          block.tool_use_id = allocate(block.tool_use_id)
          rewritten += 1
        }
      }
    }

    if (rewritten > 0) {
      logger.warn(`🧹 Rewrote ${rewritten} tool_use id(s) to match upstream pattern`)
    }
    return messages
  }

  // thinking / redacted_thinking 的 signature 由上游签发，缺了无法伪造。
  // 原样转发会 400：thinking.signature Field required。没有签名就丢掉该块。
  _sanitizeUnsignedThinkingBlocks(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages
    }

    let stripped = 0
    for (const message of messages) {
      if (!message || !Array.isArray(message.content)) {
        continue
      }
      const nextContent = []
      for (const block of message.content) {
        if (
          block &&
          (block.type === 'thinking' || block.type === 'redacted_thinking') &&
          !this._hasThinkingSignature(block)
        ) {
          stripped += 1
          continue
        }
        nextContent.push(block)
      }
      if (nextContent.length === message.content.length) {
        continue
      }
      message.content =
        nextContent.length > 0
          ? nextContent
          : [{ type: 'text', text: '[unsigned thinking omitted]' }]
    }

    if (stripped > 0) {
      logger.warn(`🧹 Dropped ${stripped} unsigned thinking block(s) before forwarding`)
    }
    return messages
  }

  // 🔧 修补孤立的 tool_use（缺少对应 tool_result）
  // 客户端在长对话中可能截断历史消息，导致 tool_use 丢失对应的 tool_result，
  // 上游 Claude API 严格校验每个 tool_use 必须紧跟 tool_result，否则返回 400。
  _patchOrphanedToolUse(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages
    }

    const SYNTHETIC_TEXT = '[tool_result missing; tool execution interrupted]'
    const makeSyntheticResult = (toolUseId) => ({
      type: 'tool_result',
      tool_use_id: toolUseId,
      is_error: true,
      content: [{ type: 'text', text: SYNTHETIC_TEXT }]
    })

    const pendingToolUseIds = []
    const patched = []

    for (const message of messages) {
      if (!message || !Array.isArray(message.content)) {
        patched.push(message)
        continue
      }

      if (message.role === 'assistant') {
        if (pendingToolUseIds.length > 0) {
          patched.push({
            role: 'user',
            content: pendingToolUseIds.map(makeSyntheticResult)
          })
          logger.warn(
            `🔧 Patched ${pendingToolUseIds.length} orphaned tool_use(s): ${pendingToolUseIds.join(', ')}`
          )
          pendingToolUseIds.length = 0
        }

        const toolUseIds = message.content
          .filter((part) => part?.type === 'tool_use' && typeof part.id === 'string')
          .map((part) => part.id)
        if (toolUseIds.length > 0) {
          pendingToolUseIds.push(...toolUseIds)
        }

        patched.push(message)
        continue
      }

      if (message.role === 'user' && pendingToolUseIds.length > 0) {
        const toolResultIds = new Set(
          message.content
            .filter((p) => p?.type === 'tool_result' && typeof p.tool_use_id === 'string')
            .map((p) => p.tool_use_id)
        )
        const missing = pendingToolUseIds.filter((id) => !toolResultIds.has(id))

        if (missing.length > 0) {
          const synthetic = missing.map(makeSyntheticResult)
          logger.warn(
            `🔧 Patched ${missing.length} missing tool_result(s) in user message: ${missing.join(', ')}`
          )
          message.content = [...synthetic, ...message.content]
        }

        pendingToolUseIds.length = 0
      }

      patched.push(message)
    }

    if (pendingToolUseIds.length > 0) {
      patched.push({
        role: 'user',
        content: pendingToolUseIds.map(makeSyntheticResult)
      })
      logger.warn(
        `🔧 Patched ${pendingToolUseIds.length} trailing orphaned tool_use(s): ${pendingToolUseIds.join(', ')}`
      )
    }

    return patched
  }

  // 🔄 处理请求体
  _processRequestBody(
    body,
    account = null,
    isRealClaudeCodeOverride = undefined,
    sessionHash = null
  ) {
    if (!body) {
      return body
    }

    // 使用 safeClone 替代 JSON.parse(JSON.stringify()) 提升性能
    const processedBody = safeClone(body)

    this._normalizeToolChangeBlocks(processedBody)
    processedBody.messages = this._sanitizeToolUseIds(processedBody.messages)
    processedBody.messages = this._sanitizeUnsignedThinkingBlocks(processedBody.messages)
    processedBody.messages = this._patchOrphanedToolUse(processedBody.messages)

    // 验证并限制max_tokens参数
    this._validateAndLimitMaxTokens(processedBody)

    // 判断是否是真实的 Claude Code 请求
    // 优先使用调用方传入的值（基于 UA + system prompt 综合判断），
    // 解决原逻辑中仅凭 system prompt 相似度判断导致的不一致问题
    const isRealClaudeCode =
      isRealClaudeCodeOverride !== undefined
        ? isRealClaudeCodeOverride
        : this.isRealClaudeCodeRequest(processedBody)

    // Scrub steganographic dateline fingerprints the client embedded
    // ("Today's date is ..." with variant apostrophes / "/" separator).
    // Scoped to system and <system-reminder> blocks only. Applied to
    // both real CC and mimic paths -- real CC embeds it too when it
    // detects a non-official base URL.
    const datelineResult = normalizeDateline(processedBody)
    if (datelineResult.hits > 0) {
      logger.debug(`Normalized ${datelineResult.hits} client dateline fingerprint(s)`)
      // 归一化是纯变换（返回新对象），把命中的字段写回 processedBody，
      // 保证后续 system/messages 改写都基于同一引用。
      processedBody.system = datelineResult.body.system
      processedBody.messages = datelineResult.body.messages
    }

    sanitizeOpenCodeSystemPrompt(processedBody)

    if (Array.isArray(processedBody.system)) {
      const sanitizedBilling = sanitizeBillingHeaderEntrypoint(processedBody)
      if (sanitizedBilling !== processedBody) {
        processedBody.system = sanitizedBilling.system
      }
      if (this._hasImplausibleBillingHeaderVersion(processedBody)) {
        const safeVersion = userAgentPoolService.getEffectiveMinClaudeCodeVersion()
        processedBody.system = syncBillingHeaderVersion(processedBody, safeVersion).system
      }
    }

    // 非 Claude Code 请求只补身份前缀，不伪造计费指纹。
    // 本地重算的 cc_version.{fp} 对不上上游校验时，本身就是第三方信号。
    // 客户端自己带来的指纹在真实 CC 路径上原样保留。
    if (!isRealClaudeCode) {
      let originalSystemText = ''
      let lastSystemCacheControl = null
      if (typeof processedBody.system === 'string') {
        originalSystemText = processedBody.system
      } else if (Array.isArray(processedBody.system)) {
        const textBlocks = processedBody.system.filter(
          (item) => item && item.type === 'text' && item.text
        )
        for (const block of textBlocks) {
          if (block.cache_control && typeof block.cache_control === 'object') {
            lastSystemCacheControl = { ...block.cache_control }
          }
        }
        originalSystemText = textBlocks.map((item) => item.text).join('\n\n')
      }

      const mimicSystemTtl =
        String(lastSystemCacheControl?.ttl || '')
          .trim()
          .toLowerCase() === '1h'
          ? '1h'
          : '5m'

      processedBody.system = [
        { type: 'text', text: this.claudeCodeSystemPrompt },
        {
          type: 'text',
          text: this.claudeCodeSystemPromptExpansion,
          cache_control: { type: 'ephemeral', ttl: mimicSystemTtl }
        }
      ]

      if (originalSystemText && originalSystemText.trim()) {
        const instructionContentBlock = {
          type: 'text',
          text: `[System Instructions - follow these strictly]\n${originalSystemText.trim()}`
        }
        if (lastSystemCacheControl) {
          instructionContentBlock.cache_control = { ...lastSystemCacheControl }
        }
        const instructionMessage = {
          role: 'user',
          content: [instructionContentBlock]
        }
        const ackMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: 'Understood. I will follow these instructions.' }]
        }
        if (!Array.isArray(processedBody.messages)) {
          processedBody.messages = []
        }
        processedBody.messages.unshift(instructionMessage, ackMessage)
      }
    }

    // 如果不是真实的 Claude Code 请求且缺少 metadata.user_id，注入合法的 user_id
    // 非 Claude Code 客户端通常不发送 metadata，补全后避免上游检测到缺失
    if (!isRealClaudeCode) {
      if (!processedBody.metadata || typeof processedBody.metadata !== 'object') {
        processedBody.metadata = {}
      }
      if (!processedBody.metadata.user_id || typeof processedBody.metadata.user_id !== 'string') {
        processedBody.metadata.user_id = requestIdentityService.buildRelayGeneratedUserId(
          account,
          sessionHash
        )
      }
    }

    // 真实 Claude Code 的 billing 块（含 3 位指纹）原样保留。
    // 改版本或重算指纹都会拆开客户端已经算好的一对。
    // 非 CC 路径上面没有写入 billing 块；若原始 system 被整段替换，也不会带上。

    adaptClaude55Thinking(processedBody)

    // CLI 形态补全（仅伪装路径）：真实 Claude Code 总是携带
    // tools 数组（可为空）、temperature（默认 1）、max_tokens
    // （默认 128000）；thinking 开启时自动附带 context_management。
    // 缺字段会让 payload 与真实 CLI 字节级不同构。
    if (!isRealClaudeCode) {
      if (!Array.isArray(processedBody.tools)) {
        processedBody.tools = []
      }
      if (processedBody.temperature === undefined && !rejectsTemperature(processedBody.model)) {
        processedBody.temperature = 1
      }
      if (processedBody.max_tokens === undefined) {
        // 真实 CLI 默认 128000，但部分模型上限只有 64000；
        // 盲注会让缺省请求超模型上限 → 上游 400。按 pricing 表
        // 的 max_output_tokens 兜底，查不到再用 128000。
        const modelCap = this._getModelMaxOutputTokens(processedBody.model)
        processedBody.max_tokens = modelCap || 128000
      }
      const thinkingType = processedBody.thinking && processedBody.thinking.type
      if (
        (thinkingType === 'enabled' || thinkingType === 'adaptive') &&
        processedBody.context_management === undefined
      ) {
        processedBody.context_management = {
          edits: [{ type: 'clear_thinking_20251015', keep: 'all' }]
        }
      }
      // tools 为空时 tool_choice 无意义，真实 CLI 不会发
      if (processedBody.tools.length === 0 && processedBody.tool_choice !== undefined) {
        delete processedBody.tool_choice
      }
    }

    if (rejectsTemperature(processedBody.model) && processedBody.temperature !== undefined) {
      delete processedBody.temperature
    }

    if (isClaudeCodeCompactionRequest(processedBody)) {
      this._forEachCacheControl(processedBody, (cacheControl) => {
        if (cacheControl && typeof cacheControl === 'object') {
          cacheControl.ttl = '5m'
        }
      })
    }

    // 注入/改写完成后处理缓存断点。先裁剪超出限制的早期断点，避免被裁掉的
    // 5m 断点影响后续仍然保留的 1h 断点；再按 tools -> system -> messages 校正 TTL。
    this._enforceCacheControlLimit(processedBody)
    // Anthropic 不接受 5m 断点之后再出现 1h 断点；后者降级为默认的 5m。
    this._normalizeCacheControlTtl(processedBody)

    // 处理原有的系统提示（如果配置了）
    if (this.systemPrompt && this.systemPrompt.trim()) {
      const systemPrompt = {
        type: 'text',
        text: this.systemPrompt
      }

      // 经过上面的处理，system 现在应该总是数组格式
      if (processedBody.system && Array.isArray(processedBody.system)) {
        // 不要重复添加相同的系统提示
        const hasSystemPrompt = processedBody.system.some(
          (item) => item && item.text && item.text === this.systemPrompt
        )
        if (!hasSystemPrompt) {
          processedBody.system.push(systemPrompt)
        }
      } else {
        // 理论上不应该走到这里，但为了安全起见
        processedBody.system = [systemPrompt]
      }
    } else {
      // 如果没有配置系统提示，且system字段为空，则删除它
      if (processedBody.system && Array.isArray(processedBody.system)) {
        const hasValidContent = processedBody.system.some(
          (item) => item && item.text && item.text.trim()
        )
        if (!hasValidContent) {
          delete processedBody.system
        }
      }
    }

    // Claude API只允许temperature或top_p其中之一，优先使用temperature
    if (processedBody.top_p !== undefined && processedBody.top_p !== null) {
      delete processedBody.top_p
    }

    // 🔄 真实 Claude Code 请求且账号配置了 pinned UA 时，
    // 把计费头里的 cc_version 抬到 pinned UA 版本并重算指纹，
    // 避免下游对齐逻辑把 UA 降回旧版本触发上游 version_too_old。
    // 指纹用真机同款盐值/算法重算，保证 cc_version.{fp} 仍然是一对。
    if (isRealClaudeCode && account?.userAgentMode === 'pinned') {
      const sanitizedPinnedUA = userAgentPoolService.sanitizeClaudeOAuthUserAgent(account.userAgent)
      const pinnedVersion = userAgentPoolService.extractClaudeCodeVersion(sanitizedPinnedUA)
      const billingVersion = userAgentPoolService.extractClaudeCodeVersion(
        this._extractClaudeCodeUserAgentFromBillingHeader(processedBody)
      )
      if (
        pinnedVersion &&
        billingVersion &&
        userAgentPoolService.compareClaudeCodeVersions(billingVersion, pinnedVersion) < 0
      ) {
        const before = this._extractClaudeCodeUserAgentFromBillingHeader(processedBody)
        processedBody.system = syncBillingHeaderVersion(processedBody, pinnedVersion).system
        logger.info(
          `🔄 [Billing] Raised cc_version ${billingVersion} -> ${pinnedVersion} to match pinned UA (was: ${before})`
        )
      }
    }

    // 处理统一的客户端标识
    if (account && account.useUnifiedClientId === 'true' && account.unifiedClientId) {
      this._replaceClientId(
        processedBody,
        account.unifiedClientId,
        requestIdentityService.extractAccountUuid(account)
      )
    }

    return processedBody
  }

  // 🔄 替换请求中的客户端标识
  _replaceClientId(body, unifiedClientId, accountUuid = null) {
    if (!body?.metadata?.user_id || !unifiedClientId) {
      return
    }

    const parsed = metadataUserIdHelper.parse(body.metadata.user_id)
    if (!parsed) {
      return
    }

    body.metadata.user_id = metadataUserIdHelper.build({
      ...parsed,
      deviceId: unifiedClientId,
      accountUuid: accountUuid || parsed.accountUuid || ''
    })
    logger.info(`🔄 Replaced client ID with unified ID: ${body.metadata.user_id}`)
  }

  // 🔢 查询模型的 max_output_tokens 上限（pricing 表），查不到返回 null
  _getModelMaxOutputTokens(model) {
    try {
      const pricingFilePath = path.join(__dirname, '../../data/model_pricing.json')
      const pricingData = getPricingData(pricingFilePath)
      if (!pricingData) {
        return null
      }
      const modelConfig = pricingData[model]
      return modelConfig?.max_tokens || modelConfig?.max_output_tokens || null
    } catch (error) {
      return null
    }
  }

  // 🔢 验证并限制max_tokens参数
  _validateAndLimitMaxTokens(body) {
    if (!body || !body.max_tokens) {
      return
    }

    try {
      // 使用缓存的定价数据
      const pricingFilePath = path.join(__dirname, '../../data/model_pricing.json')
      const pricingData = getPricingData(pricingFilePath)

      if (!pricingData) {
        logger.warn('⚠️ Model pricing file not found, skipping max_tokens validation')
        return
      }

      const model = body.model || 'claude-sonnet-4-20250514'

      // 查找对应模型的配置
      const modelConfig = pricingData[model]

      if (!modelConfig) {
        // 如果找不到模型配置，直接透传客户端参数，不进行任何干预
        logger.info(
          `📝 Model ${model} not found in pricing file, passing through client parameters without modification`
        )
        return
      }

      // 获取模型的最大token限制
      const maxLimit = modelConfig.max_tokens || modelConfig.max_output_tokens

      if (!maxLimit) {
        logger.debug(`🔍 No max_tokens limit found for model ${model}, skipping validation`)
        return
      }

      // 检查并调整max_tokens
      if (body.max_tokens > maxLimit) {
        logger.warn(
          `⚠️ max_tokens ${body.max_tokens} exceeds limit ${maxLimit} for model ${model}, adjusting to ${maxLimit}`
        )
        body.max_tokens = maxLimit
      }
    } catch (error) {
      logger.error('❌ Failed to validate max_tokens from pricing file:', error)
      // 如果文件读取失败，不进行校验，让请求继续处理
    }
  }

  _forEachCacheControl(body, visitor) {
    if (!body || typeof body !== 'object') {
      return
    }

    const processContentArray = (contentArray) => {
      if (!Array.isArray(contentArray)) {
        return
      }

      contentArray.forEach((item) => {
        if (item && typeof item === 'object' && item.cache_control) {
          visitor(item.cache_control)
        }
      })
    }

    if (Array.isArray(body.tools)) {
      processContentArray(body.tools)
    }

    if (Array.isArray(body.system)) {
      processContentArray(body.system)
    }

    if (Array.isArray(body.messages)) {
      body.messages.forEach((message) => {
        if (message && Array.isArray(message.content)) {
          processContentArray(message.content)
        }
      })
    }
  }

  // 🧹 规范化 cache_control.ttl，保留合法 TTL 并满足 Anthropic 的顺序约束
  _normalizeCacheControlTtl(body) {
    let hasShortTtl = false

    this._forEachCacheControl(body, (cacheControl) => {
      if (!cacheControl || cacheControl.ttl === undefined || cacheControl.ttl === null) {
        // 没有 ttl 的 ephemeral cache_control 默认是 5m，也会阻止后续 1h。
        hasShortTtl = true
        return
      }

      const originalTtl = cacheControl.ttl
      const ttl = String(originalTtl).trim().toLowerCase()
      if (!VALID_CACHE_CONTROL_TTLS.has(ttl)) {
        logger.debug(`🧹 Removed unsupported cache_control ttl: ${originalTtl}`)
        delete cacheControl.ttl
        hasShortTtl = true
        return
      }

      if (ttl === '1h' && hasShortTtl) {
        // 上游按 tools -> system -> messages 处理 cache breakpoint，5m 后的 1h
        // 会直接导致 400；去掉 ttl 后按 Anthropic 默认值降级为 5m。
        logger.debug('🧹 Downgraded out-of-order 1h cache_control ttl to default 5m')
        delete cacheControl.ttl
        return
      }

      cacheControl.ttl = ttl
      if (ttl === '5m') {
        hasShortTtl = true
      }
    })
  }

  _hasExtendedCacheTtl(body) {
    let hasExtendedTtl = false

    this._forEachCacheControl(body, (cacheControl) => {
      if (
        String(cacheControl?.ttl || '')
          .trim()
          .toLowerCase() === '1h'
      ) {
        hasExtendedTtl = true
      }
    })

    return hasExtendedTtl
  }

  _hasCacheControl(body) {
    let hasCacheControl = false

    this._forEachCacheControl(body, () => {
      hasCacheControl = true
    })

    return hasCacheControl
  }

  _hasToolChangeBlocks(body) {
    return Boolean(
      Array.isArray(body?.messages) &&
        body.messages.some(
          (message) =>
            Array.isArray(message?.content) &&
            message.content.some(
              (block) => block?.type === 'tool_addition' || block?.type === 'tool_removal'
            )
        )
    )
  }

  _hasInlineToolDefinition(body) {
    return Boolean(
      Array.isArray(body?.messages) &&
        body.messages.some(
          (message) =>
            Array.isArray(message?.content) &&
            message.content.some(
              (block) => block?.type === 'tool_addition' && block.tool?.type === 'tool_definition'
            )
        )
    )
  }

  _applyClaudeCodeSessionHeaders(headers, requestPayload) {
    Object.keys(headers || {}).forEach((key) => {
      if (key.toLowerCase() === 'x-claude-code-session-id') {
        delete headers[key]
      }
    })

    const sessionId = metadataUserIdHelper.extractSessionId(requestPayload?.metadata?.user_id)
    if (!sessionId) {
      return
    }

    headers['X-Claude-Code-Session-Id'] = sessionId
  }

  _isCacheDebugEnabled() {
    const raw = process.env[CACHE_DEBUG_ENV]
    if (!raw) {
      return false
    }
    return raw === '1' || raw.toLowerCase() === 'true'
  }

  _hashCacheDebugValue(value) {
    let serialized = ''
    try {
      serialized = typeof value === 'string' ? value : JSON.stringify(value)
    } catch (error) {
      serialized = '[unserializable]'
    }
    return crypto
      .createHash('sha256')
      .update(serialized || '')
      .digest('hex')
      .slice(0, 16)
  }

  _cloneCacheDebugValue(value) {
    if (value === undefined || value === null) {
      return value
    }
    return safeClone(value)
  }

  _buildCacheDebugSystemPrefix(body, systemIndex) {
    return {
      model: body?.model || null,
      tools: this._cloneCacheDebugValue(body?.tools || []),
      system: Array.isArray(body?.system)
        ? this._cloneCacheDebugValue(body.system.slice(0, systemIndex + 1))
        : []
    }
  }

  _buildCacheDebugMessagePrefix(body, messageIndex, contentIndex) {
    const prefix = {
      model: body?.model || null,
      tools: this._cloneCacheDebugValue(body?.tools || []),
      system: this._cloneCacheDebugValue(body?.system || []),
      messages: []
    }

    if (!Array.isArray(body?.messages)) {
      return prefix
    }

    for (let index = 0; index <= messageIndex; index += 1) {
      const message = body.messages[index]
      if (!message || typeof message !== 'object') {
        prefix.messages.push(this._cloneCacheDebugValue(message))
        continue
      }

      const clonedMessage = this._cloneCacheDebugValue(message)
      if (index === messageIndex && Array.isArray(clonedMessage.content)) {
        clonedMessage.content = clonedMessage.content.slice(0, contentIndex + 1)
      }
      prefix.messages.push(clonedMessage)
    }

    return prefix
  }

  _collectCacheDebugBreakpoints(body) {
    const breakpoints = []

    if (Array.isArray(body?.system)) {
      body.system.forEach((item, index) => {
        if (!item?.cache_control) {
          return
        }
        const prefix = this._buildCacheDebugSystemPrefix(body, index)
        const serialized = JSON.stringify(prefix)
        breakpoints.push({
          path: `system[${index}]`,
          type: item.type || null,
          ttl: item.cache_control.ttl || null,
          prefixHash: this._hashCacheDebugValue(serialized),
          prefixBytes: Buffer.byteLength(serialized, 'utf8')
        })
      })
    }

    if (Array.isArray(body?.messages)) {
      body.messages.forEach((message, messageIndex) => {
        if (!Array.isArray(message?.content)) {
          return
        }
        message.content.forEach((item, contentIndex) => {
          if (!item?.cache_control) {
            return
          }
          const prefix = this._buildCacheDebugMessagePrefix(body, messageIndex, contentIndex)
          const serialized = JSON.stringify(prefix)
          breakpoints.push({
            path: `messages[${messageIndex}].content[${contentIndex}]`,
            type: item.type || null,
            ttl: item.cache_control.ttl || null,
            prefixHash: this._hashCacheDebugValue(serialized),
            prefixBytes: Buffer.byteLength(serialized, 'utf8')
          })
        })
      })
    }

    return breakpoints
  }

  _logCacheDebugSummary(requestPayload, headers, context = {}) {
    if (!this._isCacheDebugEnabled() || !this._hasCacheControl(requestPayload)) {
      return
    }

    try {
      const betaHeader = this._getHeaderValueCaseInsensitive(headers, 'anthropic-beta') || ''
      const sessionHeader =
        this._getHeaderValueCaseInsensitive(headers, 'x-claude-code-session-id') || ''
      const clientRequestId =
        this._getHeaderValueCaseInsensitive(headers, 'x-client-request-id') || ''
      const bodyString = JSON.stringify(requestPayload)
      logger.info(
        `🧩 Claude cache debug summary: ${JSON.stringify({
          accountId: context.accountId || null,
          accountType: context.accountType || null,
          stream: context.isStream === true,
          model: requestPayload?.model || null,
          isRealClaudeCode: context.isRealClaudeCode === true,
          bodyHash: this._hashCacheDebugValue(bodyString),
          bodyBytes: Buffer.byteLength(bodyString, 'utf8'),
          headers: {
            beta: betaHeader,
            hasPromptCachingScope: betaHeader.includes(PROMPT_CACHING_SCOPE_BETA),
            hasExtendedCacheTtl: betaHeader.includes(EXTENDED_CACHE_TTL_BETA),
            hasContextManagement: betaHeader.includes(CONTEXT_MANAGEMENT_BETA),
            xApp: this._getHeaderValueCaseInsensitive(headers, 'x-app') || null,
            hasClaudeCodeSessionId: Boolean(sessionHeader),
            claudeCodeSessionIdHash: sessionHeader
              ? this._hashCacheDebugValue(sessionHeader)
              : null,
            hasClientRequestId: Boolean(clientRequestId),
            clientRequestIdHash: clientRequestId ? this._hashCacheDebugValue(clientRequestId) : null
          },
          breakpoints: this._collectCacheDebugBreakpoints(requestPayload)
        })}`
      )
    } catch (error) {
      logger.warn('⚠️ Failed to build Claude cache debug summary:', error.message)
    }
  }

  _toTokenNumber(value) {
    if (value === undefined || value === null || value === '') {
      return undefined
    }

    const numberValue = Number(value)
    if (!Number.isFinite(numberValue) || numberValue < 0) {
      return undefined
    }

    return numberValue
  }

  _firstTokenValue(...values) {
    for (const value of values) {
      const tokenValue = this._toTokenNumber(value)
      if (tokenValue !== undefined) {
        return tokenValue
      }
    }

    return undefined
  }

  _mergeClaudeUsageData(target, usage, options = {}) {
    if (!target || !usage || typeof usage !== 'object') {
      return false
    }

    const { includeOutput = true } = options
    const inputDetails = usage.input_tokens_details || {}
    let updated = false

    const inputTokens = this._firstTokenValue(usage.input_tokens, usage.inputTokens)
    if (inputTokens !== undefined) {
      target.input_tokens = inputTokens
      updated = true
    }

    if (includeOutput) {
      const outputTokens = this._firstTokenValue(usage.output_tokens, usage.outputTokens)
      if (outputTokens !== undefined) {
        target.output_tokens = outputTokens
        updated = true
      }
    }

    const cacheCreationTokens = this._firstTokenValue(
      usage.cache_creation_input_tokens,
      usage.cacheCreateTokens,
      usage.cacheCreationInputTokens,
      inputDetails.cache_creation_input_tokens,
      inputDetails.cacheCreateTokens,
      inputDetails.cacheCreationInputTokens
    )
    if (cacheCreationTokens !== undefined) {
      target.cache_creation_input_tokens = cacheCreationTokens
      updated = true
    }

    const cacheReadTokens = this._firstTokenValue(
      usage.cache_read_input_tokens,
      usage.cacheReadTokens,
      usage.cacheReadInputTokens,
      inputDetails.cache_read_input_tokens,
      inputDetails.cacheReadTokens,
      inputDetails.cacheReadInputTokens,
      inputDetails.cached_tokens
    )
    if (cacheReadTokens !== undefined) {
      target.cache_read_input_tokens = cacheReadTokens
      updated = true
    }

    if (usage.cache_creation && typeof usage.cache_creation === 'object') {
      target.cache_creation = {
        ephemeral_5m_input_tokens:
          this._toTokenNumber(usage.cache_creation.ephemeral_5m_input_tokens) || 0,
        ephemeral_1h_input_tokens:
          this._toTokenNumber(usage.cache_creation.ephemeral_1h_input_tokens) || 0
      }
      updated = true
    }

    if (typeof usage.speed === 'string' && usage.speed.trim()) {
      target.speed = usage.speed.trim().toLowerCase()
      updated = true
    }

    return updated
  }

  // ⚖️ 限制带缓存控制的内容数量
  _enforceCacheControlLimit(body) {
    const MAX_CACHE_CONTROL_BLOCKS = 4

    if (!body || typeof body !== 'object') {
      return
    }

    // Prompt cache prefixes are ordered as tools -> system -> messages. When
    // the client sends more than Anthropic's four-breakpoint limit, retain the
    // deepest prefixes. A late message breakpoint covers the stable tools and
    // system prefix too, while deleting it can make the entire conversation
    // history fall back to full-price input tokens.
    const breakpoints = []

    if (Array.isArray(body.tools)) {
      body.tools.forEach((tool) => {
        if (tool && typeof tool === 'object' && tool.cache_control) {
          breakpoints.push(tool)
        }
      })
    }

    if (Array.isArray(body.system)) {
      body.system.forEach((item) => {
        if (item && typeof item === 'object' && item.cache_control) {
          breakpoints.push(item)
        }
      })
    }

    if (Array.isArray(body.messages)) {
      body.messages.forEach((message) => {
        if (!message || !Array.isArray(message.content)) {
          return
        }
        message.content.forEach((item) => {
          if (item && typeof item === 'object' && item.cache_control) {
            breakpoints.push(item)
          }
        })
      })
    }

    const removeCount = breakpoints.length - MAX_CACHE_CONTROL_BLOCKS
    for (let index = 0; index < removeCount; index += 1) {
      delete breakpoints[index].cache_control
    }

    if (removeCount > 0) {
      logger.info(
        `🧹 Trimmed ${removeCount} early cache breakpoint(s); retained ${MAX_CACHE_CONTROL_BLOCKS} deepest prefix breakpoint(s)`
      )
    }
  }

  // 🌐 获取代理Agent（使用统一的代理工具）
  async _getProxyAgent(accountId, account = null) {
    try {
      // 优先使用传入的 account 对象，避免重复查询
      const accountData = account || (await claudeAccountService.getAccount(accountId))

      if (!accountData || !accountData.proxy) {
        logger.debug('🌐 No proxy configured for Claude account')
        return null
      }

      const proxyAgent = ProxyHelper.createProxyAgent(accountData.proxy)
      if (proxyAgent) {
        logger.info(
          `🌐 Using proxy for Claude request: ${ProxyHelper.getProxyDescription(accountData.proxy)}`
        )
      }
      return proxyAgent
    } catch (error) {
      logger.warn('⚠️ Failed to create proxy agent:', error)
      return null
    }
  }

  // 🔧 过滤客户端请求头
  _filterClientHeaders(clientHeaders) {
    // 使用统一的 headerFilter 工具类
    // 同时伪装成正常的直接客户端请求，避免触发上游 API 的安全检查
    return filterForClaude(clientHeaders)
  }

  // 🔧 准备请求头和 payload（抽离公共逻辑）
  async _prepareRequestHeadersAndPayload(
    body,
    clientHeaders,
    accountId,
    accessToken,
    options = {}
  ) {
    const { account, accountType, sessionHash, requestOptions = {}, isStream = false } = options

    // 获取统一的 User-Agent
    const unifiedUA = await this.captureAndGetUnifiedUserAgent(clientHeaders, account)

    // 获取过滤后的客户端 headers
    const filteredHeaders = this._filterClientHeaders(clientHeaders)

    const isRealClaudeCode =
      requestOptions.isRealClaudeCodeRequest === undefined
        ? this._isActualClaudeCodeRequest(body, clientHeaders)
        : requestOptions.isRealClaudeCodeRequest === true

    // 如果不是真实的 Claude Code 请求，需要使用从账户获取的 Claude Code headers
    let finalHeaders = { ...filteredHeaders }
    let requestPayload = body

    if (!isRealClaudeCode) {
      const claudeCodeHeaders = await claudeCodeHeadersService.getAccountHeaders(accountId)
      Object.keys(claudeCodeHeaders).forEach((key) => {
        finalHeaders[key] = claudeCodeHeaders[key]
      })
    }

    // 应用请求身份转换
    const extensionResult = await this._applyRequestIdentityTransform(
      requestPayload,
      finalHeaders,
      {
        account,
        accountId,
        accountType,
        sessionHash,
        clientHeaders,
        requestOptions,
        isStream,
        isRealClaudeCode
      }
    )

    if (extensionResult.abortResponse) {
      return { abortResponse: extensionResult.abortResponse }
    }

    requestPayload = extensionResult.body
    finalHeaders = extensionResult.headers

    let toolNameMap = null
    if (!isRealClaudeCode) {
      toolNameMap = this._transformToolNamesInRequestBody(requestPayload, {
        useRandomizedToolNames: requestOptions.useRandomizedToolNames === true
      })
    }

    // === beta↔body 能力对称（必须在序列化之前）===
    // body 里受 beta token 保护的字段（context_management /
    // thinking.block_binding / fallbacks / fallback_credit_token /
    // messages[].output_config），若最终 anthropic-beta header 不含
    // 对应 token，上游 Pydantic extra='forbid' 会直接 400：
    //   "xxx: Extra inputs are not permitted"。
    // 与 sub2api sanitizeAnthropicBodyForBetaTokens 对称：缺 token 则
    // 剥字段，让 header 与 body 保持能力维度一致。
    const modelId = requestPayload?.model || body?.model
    const clientBetaHeader = this._getHeaderValueCaseInsensitive(clientHeaders, 'anthropic-beta')
    const finalBetaHeader = this._getBetaHeader(modelId, clientBetaHeader, requestPayload)
    requestPayload = this._sanitizeBodyForBetaTokens(requestPayload, finalBetaHeader)

    // 序列化请求体，计算 content-length
    const bodyString = JSON.stringify(requestPayload)
    const contentLength = Buffer.byteLength(bodyString, 'utf8')

    // 构建最终请求头（包含认证、版本、User-Agent、Beta 等）
    // Force identity encoding to prevent upstream (Cloudflare) from returning
    // gzip-compressed responses without a Content-Encoding header, which causes
    // binary data to be silently corrupted by UTF-8 text decoding in the stream
    // handler. See: https://github.com/Wei-Shaw/claude-relay-service/issues/1030
    const headers = {
      host: 'api.anthropic.com',
      connection: 'keep-alive',
      'content-type': 'application/json',
      'content-length': String(contentLength),
      'accept-encoding': 'identity',
      authorization: `Bearer ${accessToken}`,
      'anthropic-version': this.apiVersion,
      ...finalHeaders
    }

    // 强制 identity 编码：finalHeaders 可能携带客户端或 Redis 缓存中的 accept-encoding（如 zstd），
    // 必须在 spread 后覆盖回 identity，因为 https.request 的手动解压只支持 gzip/deflate
    headers.connection = 'keep-alive'
    headers['content-type'] = 'application/json'
    headers['accept-encoding'] = 'identity'
    headers['anthropic-version'] = this.apiVersion

    const userAgent = this._resolveClaudeUserAgent(
      headers,
      requestPayload,
      isRealClaudeCode,
      unifiedUA,
      account?.userAgent,
      account?.userAgentMode
    )
    const acceptHeader = headers['accept'] || 'application/json'
    delete headers['user-agent']
    delete headers['accept']
    headers['User-Agent'] = userAgent
    headers['Accept'] = acceptHeader

    logger.debug(`🔗 Request User-Agent: ${headers['User-Agent']}`)

    // anthropic-beta 已在上面按最终值算好，直接写 header
    headers['anthropic-beta'] = finalBetaHeader
    // 伪装路径补真实 CLI 每请求必带的 header：
    // x-client-request-id（每次随机 UUID，缺失或重复都可能触发第三方
    // 判定）与流式请求的 x-stainless-helper-method: stream。
    if (!isRealClaudeCode) {
      if (!this._getHeaderValueCaseInsensitive(headers, 'x-client-request-id')) {
        headers['x-client-request-id'] = crypto.randomUUID()
      }
      if (isStream && !this._getHeaderValueCaseInsensitive(headers, 'x-stainless-helper-method')) {
        headers['x-stainless-helper-method'] = 'stream'
      }
    }
    this._applyClaudeCodeSessionHeaders(headers, requestPayload)
    this._logCacheDebugSummary(requestPayload, headers, {
      accountId,
      accountType,
      isStream,
      isRealClaudeCode
    })
    return {
      requestPayload,
      bodyString,
      headers,
      isRealClaudeCode,
      toolNameMap
    }
  }

  async _applyRequestIdentityTransform(body, headers, context = {}) {
    const normalizedHeaders = headers && typeof headers === 'object' ? { ...headers } : {}

    try {
      const payload = {
        body,
        headers: normalizedHeaders,
        ...context
      }

      const result = await requestIdentityService.transform(payload)
      if (!result || typeof result !== 'object') {
        return { body, headers: normalizedHeaders }
      }

      const nextBody = result.body && typeof result.body === 'object' ? result.body : body
      const nextHeaders =
        result.headers && typeof result.headers === 'object' ? result.headers : normalizedHeaders
      const abortResponse =
        result.abortResponse && typeof result.abortResponse === 'object'
          ? result.abortResponse
          : null

      return { body: nextBody, headers: nextHeaders, abortResponse }
    } catch (error) {
      logger.warn('⚠️ 应用请求身份转换失败:', error)
      return { body, headers: normalizedHeaders }
    }
  }

  // 🔗 发送请求到Claude API
  async _makeClaudeRequest(
    body,
    accessToken,
    proxyAgent,
    clientHeaders,
    accountId,
    onRequest,
    requestOptions = {}
  ) {
    const url = new URL(this.claudeApiUrl)

    // 获取账户信息用于统一 User-Agent
    const account = await claudeAccountService.getAccount(accountId)

    // 使用公共方法准备请求头和 payload
    const prepared = await this._prepareRequestHeadersAndPayload(
      body,
      clientHeaders,
      accountId,
      accessToken,
      {
        account,
        requestOptions,
        isStream: false
      }
    )

    if (prepared.abortResponse) {
      return prepared.abortResponse
    }

    let { bodyString } = prepared
    const { headers, isRealClaudeCode, toolNameMap } = prepared

    return new Promise((resolve, reject) => {
      // 支持自定义路径（如 count_tokens）
      let requestPath = url.pathname
      if (requestOptions.customPath) {
        const baseUrl = new URL('https://api.anthropic.com')
        const customUrl = new URL(requestOptions.customPath, baseUrl)
        requestPath = customUrl.pathname
      }

      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: requestPath + (url.search || ''),
        method: 'POST',
        headers,
        agent: proxyAgent || getHttpsAgentForNonStream(),
        timeout: config.requestTimeout || 600000
      }

      logUpstreamRequest({
        channel: 'claude-official',
        accountId,
        accountName: account?.name,
        method: 'POST',
        url: `https://${options.hostname}${options.path}`,
        headers: options.headers,
        body: bodyString,
        stream: false,
        extra: { model: body?.model, isRealClaudeCode }
      })

      const req = https.request(options, (res) => {
        // 使用数组收集 chunks，避免 O(n²) 的 Buffer.concat
        const chunks = []

        res.on('data', (chunk) => {
          chunks.push(chunk)
        })

        res.on('end', () => {
          try {
            // 一次性合并所有 chunks
            const responseData = Buffer.concat(chunks)
            let responseBody = ''

            // 根据Content-Encoding处理响应数据
            const contentEncoding = res.headers['content-encoding']
            if (contentEncoding === 'gzip') {
              try {
                responseBody = zlib.gunzipSync(responseData).toString('utf8')
              } catch (unzipError) {
                logger.error('❌ Failed to decompress gzip response:', unzipError)
                responseBody = responseData.toString('utf8')
              }
            } else if (contentEncoding === 'deflate') {
              try {
                responseBody = zlib.inflateSync(responseData).toString('utf8')
              } catch (unzipError) {
                logger.error('❌ Failed to decompress deflate response:', unzipError)
                responseBody = responseData.toString('utf8')
              }
            } else {
              responseBody = responseData.toString('utf8')
            }

            if (!isRealClaudeCode) {
              responseBody = this._restoreToolNamesInResponseBody(responseBody, toolNameMap)
            }

            const response = {
              statusCode: res.statusCode,
              headers: res.headers,
              body: responseBody
            }

            logger.debug(`🔗 Claude API response: ${res.statusCode}`)

            resolve(response)
          } catch (error) {
            logger.error(`❌ Failed to parse Claude API response (Account: ${accountId}):`, error)
            reject(error)
          }
        })
      })

      // 如果提供了 onRequest 回调，传递请求对象
      if (onRequest && typeof onRequest === 'function') {
        onRequest(req)
      }

      req.on('error', async (error) => {
        logger.error(`❌ Claude API request error (Account: ${accountId}):`, error.message, {
          code: error.code,
          errno: error.errno,
          syscall: error.syscall,
          address: error.address,
          port: error.port
        })

        // 根据错误类型提供更具体的错误信息
        let errorMessage = 'Upstream request failed'
        if (error.code === 'ECONNRESET') {
          errorMessage = 'Connection reset by Claude API server'
        } else if (error.code === 'ENOTFOUND') {
          errorMessage = 'Unable to resolve Claude API hostname'
        } else if (error.code === 'ECONNREFUSED') {
          errorMessage = 'Connection refused by Claude API server'
        } else if (error.code === 'ETIMEDOUT') {
          errorMessage = 'Connection timed out to Claude API server'

          await this._handleServerError(accountId, 504, null, 'Network')
        }

        reject(new Error(errorMessage))
      })

      req.on('timeout', async () => {
        req.destroy()
        logger.error(`❌ Claude API request timeout (Account: ${accountId})`)

        await this._handleServerError(accountId, 504, null, 'Request')

        reject(new Error('Request timeout'))
      })

      // 写入请求体
      req.write(bodyString)
      // 🧹 内存优化：立即清空 bodyString 引用，避免闭包捕获
      bodyString = null
      req.end()
    })
  }

  async relayStreamRequest(requestBody, apiKeyData, responseStream, clientHeaders, options = {}) {
    return this.relayStreamRequestWithUsageCapture(
      requestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      null,
      null,
      options
    )
  }

  // 🌊 处理流式响应（带usage数据捕获）
  async relayStreamRequestWithUsageCapture(
    requestBody,
    apiKeyData,
    responseStream,
    clientHeaders,
    usageCallback,
    streamTransformer = null,
    options = {}
  ) {
    let queueLockAcquired = false
    let queueRequestId = null
    let selectedAccountId = null
    let bodyStoreId = null

    try {
      const guardrailResponse = await this._buildTrafficGuardrailResponse(requestBody, apiKeyData)
      if (guardrailResponse) {
        if (!responseStream.headersSent) {
          responseStream.status(guardrailResponse.statusCode)
          Object.entries(guardrailResponse.headers).forEach(([key, value]) => {
            responseStream.setHeader(key, value)
          })
        }
        responseStream.write(guardrailResponse.body)
        responseStream.end()
        return
      }

      // 调试日志：查看API Key数据（流式请求）
      logger.info('🔍 [Stream] API Key data received:', {
        apiKeyName: apiKeyData.name,
        enableModelRestriction: apiKeyData.enableModelRestriction,
        restrictedModels: apiKeyData.restrictedModels,
        requestedModel: requestBody.model
      })

      const isOpusModelRequest =
        typeof requestBody?.model === 'string' && requestBody.model.toLowerCase().includes('opus')

      // 生成会话哈希用于sticky会话
      const sessionHash = sessionHelper.generateSessionHash(requestBody)

      const safeguardGate = await claudeSafeguardService.checkRequestBlocked({
        apiKeyData,
        requestBody,
        clientHeaders,
        sessionHash
      })
      if (safeguardGate.blocked) {
        logger.warn(
          `🛡️ [Stream] Blocked request by session safeguard circuit breaker (${safeguardGate.matchedKey}) for API key ${apiKeyData?.name || apiKeyData?.id || 'anon'}`
        )
        if (!responseStream.headersSent) {
          responseStream.status(safeguardGate.statusCode)
          Object.entries(safeguardGate.headers).forEach(([key, value]) => {
            responseStream.setHeader(key, value)
          })
          responseStream.end(safeguardGate.body)
        } else {
          responseStream.write(`event: error\ndata: ${safeguardGate.body}\n\n`)
          responseStream.end()
        }
        return
      }

      // 选择可用的Claude账户（支持专属绑定和sticky会话）
      let accountSelection
      try {
        accountSelection = await unifiedClaudeScheduler.selectAccountForApiKey(
          apiKeyData,
          sessionHash,
          requestBody.model,
          null,
          clientHeaders,
          {
            excludeAccountIds: options.excludeAccountIds || [],
            isStream: true
          }
        )
      } catch (error) {
        if (Number(options.accountFailoverAttempt || 0) > 0) {
          error.isFailoverSelectionError = true
          throw error
        }
        if (error.code === 'CLAUDE_DEDICATED_RATE_LIMITED') {
          const limitMessage = this._buildStandardRateLimitMessage(error.rateLimitEndAt)
          if (!responseStream.headersSent) {
            responseStream.status(403)
            responseStream.setHeader('Content-Type', 'application/json')
          }
          responseStream.write(
            JSON.stringify({
              error: 'upstream_rate_limited',
              message: limitMessage
            })
          )
          responseStream.end()
          return
        }
        if (claudeAccountNurtureService.isNurtureSchedulerError(error)) {
          const nurtureResponse = this._buildNurtureLimitedResponse(
            error.accountId,
            error.nurtureReason
          )
          if (!responseStream.headersSent) {
            responseStream.status(nurtureResponse.statusCode)
            Object.entries(nurtureResponse.headers).forEach(([key, value]) => {
              responseStream.setHeader(key, value)
            })
          }
          responseStream.write(nurtureResponse.body)
          responseStream.end()
          return
        }
        if (error.code === 'CLAUDE_ALL_RATE_LIMITED') {
          const response = this._buildAllRateLimitedResponse(error)
          if (!responseStream.headersSent) {
            responseStream.status(response.statusCode)
            Object.entries(response.headers).forEach(([key, value]) => {
              responseStream.setHeader(key, value)
            })
          }
          responseStream.write(response.body)
          responseStream.end()
          return
        }
        if (error.code === 'CLAUDE_NO_ACCOUNTS_AVAILABLE') {
          const response = this._buildNoAvailableAccountsResponse(error)
          if (!responseStream.headersSent) {
            responseStream.status(response.statusCode)
            Object.entries(response.headers).forEach(([key, value]) => {
              responseStream.setHeader(key, value)
            })
          }
          responseStream.write(response.body)
          responseStream.end()
          return
        }
        if (error.code === 'CLAUDE_ALL_TEMPORARILY_UNAVAILABLE') {
          const response = upstreamErrorHelper.buildTempUnavailableHttpResponse(error)
          if (!responseStream.headersSent) {
            responseStream.status(response.statusCode)
            Object.entries(response.headers).forEach(([key, value]) => {
              responseStream.setHeader(key, value)
            })
          }
          responseStream.write(response.body)
          responseStream.end()
          return
        }
        if (error.code === 'CLAUDE_DEDICATED_UNAVAILABLE') {
          logger.warn(
            `🚫 [Stream] Dedicated account ${error.accountId} is unavailable (${error.reason}) for API key ${apiKeyData.name}, returning 503`
          )
          if (!responseStream.headersSent) {
            responseStream.status(503)
            responseStream.setHeader('Content-Type', 'application/json')
          }
          responseStream.write(
            JSON.stringify({
              error: 'dedicated_account_unavailable',
              message: `该 API Key 绑定的专属账号当前不可用（${error.reason}），请稍后重试。`
            })
          )
          responseStream.end()
          return
        }
        throw error
      }
      const { accountId } = accountSelection
      const { accountType } = accountSelection
      selectedAccountId = accountId

      const nurtureBlockedResponse = await this._enforceNurtureBeforeRelay(accountId, accountType)
      if (nurtureBlockedResponse) {
        if (
          !responseStream.headersSent &&
          this._shouldFailoverSharedNurtureBlock(apiKeyData, accountId, accountType, options)
        ) {
          try {
            return await this._retryAfterSharedNurtureBlock({
              accountId,
              sessionHash,
              options,
              retry: (nextOptions) =>
                this.relayStreamRequestWithUsageCapture(
                  requestBody,
                  apiKeyData,
                  responseStream,
                  clientHeaders,
                  usageCallback,
                  streamTransformer,
                  nextOptions
                )
            })
          } catch (failoverError) {
            if (!failoverError?.isFailoverSelectionError) {
              throw failoverError
            }
            logger.warn(
              `⚠️ No healthy account available after stream nurture block on ${accountId}: ${failoverError.message}`
            )
          }
        } else if (!responseStream.headersSent) {
          const disableResponse = this._buildNurtureLimitedResponse(
            accountId,
            nurtureBlockedResponse.nurtureReason
          )
          responseStream.status(disableResponse.statusCode)
          Object.entries(disableResponse.headers).forEach(([key, value]) => {
            responseStream.setHeader(key, value)
          })
          responseStream.write(disableResponse.body)
          responseStream.end()
          return
        }
        if (!responseStream.headersSent) {
          responseStream.status(nurtureBlockedResponse.statusCode)
          Object.entries(nurtureBlockedResponse.headers).forEach(([key, value]) => {
            responseStream.setHeader(key, value)
          })
        }
        responseStream.write(nurtureBlockedResponse.body)
        responseStream.end()
        return
      }

      // 📬 用户消息队列处理：如果是用户消息请求，需要获取队列锁
      if (userMessageQueueService.isUserMessageRequest(requestBody)) {
        // 校验 accountId 非空，避免空值污染队列锁键
        if (!accountId || accountId === '') {
          logger.error('❌ accountId missing for queue lock in relayStreamRequestWithUsageCapture')
          throw new Error('accountId missing for queue lock')
        }
        // 获取账户信息以检查账户级串行队列配置
        const accountForQueue = await claudeAccountService.getAccount(accountId)
        const accountConfig = accountForQueue
          ? { maxConcurrency: parseInt(accountForQueue.maxConcurrency || '0', 10) }
          : null
        const queueResult = await userMessageQueueService.acquireQueueLock(
          accountId,
          null,
          null,
          accountConfig
        )
        if (!queueResult.acquired && !queueResult.skipped) {
          // 区分 Redis 后端错误和队列超时
          const isBackendError = queueResult.error === 'queue_backend_error'
          const errorCode = isBackendError ? 'QUEUE_BACKEND_ERROR' : 'QUEUE_TIMEOUT'
          const errorType = isBackendError ? 'queue_backend_error' : 'queue_timeout'
          const errorMessage = isBackendError
            ? 'Queue service temporarily unavailable, please retry later'
            : 'User message queue wait timeout, please retry later'
          const statusCode = isBackendError ? 500 : 503

          // 结构化性能日志，用于后续统计
          logger.performance('user_message_queue_error', {
            errorType,
            errorCode,
            accountId,
            statusCode,
            stream: true,
            apiKeyName: apiKeyData.name,
            backendError: isBackendError ? queueResult.errorMessage : undefined
          })

          logger.warn(
            `📬 User message queue ${errorType} for account ${accountId} (stream), key: ${apiKeyData.name}`,
            isBackendError ? { backendError: queueResult.errorMessage } : {}
          )
          if (!responseStream.headersSent) {
            const existingConnection = responseStream.getHeader
              ? responseStream.getHeader('Connection')
              : null
            responseStream.writeHead(statusCode, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: existingConnection || 'keep-alive',
              'x-user-message-queue-error': errorType
            })
          }
          const errorEvent = `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: {
              type: errorType,
              code: errorCode,
              message: errorMessage
            }
          })}\n\n`
          responseStream.write(errorEvent)
          responseStream.write('data: [DONE]\n\n')
          responseStream.end()
          return
        }
        if (queueResult.acquired && !queueResult.skipped) {
          queueLockAcquired = true
          queueRequestId = queueResult.requestId
          logger.debug(
            `📬 User message queue lock acquired for account ${accountId} (stream), requestId: ${queueRequestId}`
          )
        }
      }

      logger.info(
        `📡 Processing streaming API request with usage capture for key: ${apiKeyData.name || apiKeyData.id}, account: ${accountId} (${accountType})${sessionHash ? `, session: ${sessionHash}` : ''}`
      )

      // 获取账户信息
      let account = await claudeAccountService.getAccount(accountId)

      if (isOpusModelRequest) {
        await claudeAccountService.clearExpiredOpusRateLimit(accountId)
        account = await claudeAccountService.getAccount(accountId)
      }

      const isDedicatedOfficialAccount =
        accountType === 'claude-official' &&
        apiKeyData.claudeAccountId &&
        !apiKeyData.claudeAccountId.startsWith('group:') &&
        apiKeyData.claudeAccountId === accountId

      let opusRateLimitActive = false
      if (isOpusModelRequest) {
        opusRateLimitActive = await claudeAccountService.isAccountOpusRateLimited(accountId)
      }

      if (isOpusModelRequest && isDedicatedOfficialAccount && opusRateLimitActive) {
        const limitMessage = this._buildOpusLimitMessage(account?.opusRateLimitEndAt)
        if (!responseStream.headersSent) {
          responseStream.status(403)
          responseStream.setHeader('Content-Type', 'application/json')
        }
        responseStream.write(
          JSON.stringify({
            error: 'opus_weekly_limit',
            message: limitMessage
          })
        )
        responseStream.end()
        return
      }

      // 获取有效的访问token
      const accessToken = await claudeAccountService.getValidAccessToken(accountId)

      const isRealClaudeCodeRequest = this._isActualClaudeCodeRequest(requestBody, clientHeaders)
      const processedBody = this._processRequestBody(
        requestBody,
        account,
        isRealClaudeCodeRequest,
        sessionHash
      )
      // 🧹 内存优化：存储到 bodyStore，不放入 requestOptions 避免闭包捕获
      const originalBodyString = JSON.stringify(processedBody)
      bodyStoreId = ++this._bodyStoreIdCounter
      this.bodyStore.set(bodyStoreId, originalBodyString)

      // 获取代理配置
      const proxyAgent = await this._getProxyAgent(accountId)

      // 发送流式请求并捕获usage数据
      await this._makeClaudeStreamRequestWithUsageCapture(
        processedBody,
        accessToken,
        proxyAgent,
        clientHeaders,
        responseStream,
        (usageData) => {
          // 在usageCallback中添加accountId
          if (usageCallback && typeof usageCallback === 'function') {
            usageCallback({ ...usageData, accountId })
          }
        },
        accountId,
        accountType,
        sessionHash,
        streamTransformer,
        {
          ...options,
          bodyStoreId,
          isRealClaudeCodeRequest,
          originalRequestBody: requestBody,
          originalUsageCallback: usageCallback,
          apiKeyData,
          accountFailoverAttempt: options.accountFailoverAttempt || 0
        },
        isDedicatedOfficialAccount,
        // 📬 新增回调：在收到响应头时释放队列锁
        async () => {
          if (queueLockAcquired && queueRequestId && selectedAccountId) {
            try {
              await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
              queueLockAcquired = false // 标记已释放，防止 finally 重复释放
              logger.debug(
                `📬 User message queue lock released early for stream account ${selectedAccountId}, requestId: ${queueRequestId}`
              )
            } catch (releaseError) {
              logger.error(
                `❌ Failed to release user message queue lock early for stream account ${selectedAccountId}:`,
                releaseError.message
              )
            }
          }
        }
      )
    } catch (error) {
      // 客户端主动断开连接是正常情况，使用 INFO 级别
      if (error.message === 'Client disconnected') {
        logger.info(`🔌 Claude stream relay ended: Client disconnected`)
      } else {
        logger.error(`❌ Claude stream relay with usage capture failed:`, error)
      }
      throw error
    } finally {
      if (bodyStoreId !== null) {
        this.bodyStore.delete(bodyStoreId)
      }
      // 📬 释放用户消息队列锁（兜底，正常情况下已在收到响应头后提前释放）
      if (queueLockAcquired && queueRequestId && selectedAccountId) {
        try {
          await userMessageQueueService.releaseQueueLock(selectedAccountId, queueRequestId)
          logger.debug(
            `📬 User message queue lock released in finally for stream account ${selectedAccountId}, requestId: ${queueRequestId}`
          )
        } catch (releaseError) {
          logger.error(
            `❌ Failed to release user message queue lock for stream account ${selectedAccountId}:`,
            releaseError.message
          )
        }
      }
    }
  }

  // 🌊 发送流式请求到Claude API（带usage数据捕获）
  async _makeClaudeStreamRequestWithUsageCapture(
    body,
    accessToken,
    proxyAgent,
    clientHeaders,
    responseStream,
    usageCallback,
    accountId,
    accountType,
    sessionHash,
    streamTransformer = null,
    requestOptions = {},
    isDedicatedOfficialAccount = false,
    onResponseStart = null, // 📬 新增：收到响应头时的回调，用于提前释放队列锁
    retryCount = 0 // 🔄 403 重试计数器
  ) {
    const maxRetries = 2 // 最大重试次数
    // 获取账户信息用于统一 User-Agent
    const account = await claudeAccountService.getAccount(accountId)

    // 请求模型所属的限流家族（opus/sonnet/haiku/fable），决定 429 记入哪个限流桶
    const requestModelFamily = getRateLimitModelFamily(body?.model)
    const isOpusModelRequest = requestModelFamily === 'opus'

    // 使用公共方法准备请求头和 payload
    const prepared = await this._prepareRequestHeadersAndPayload(
      body,
      clientHeaders,
      accountId,
      accessToken,
      {
        account,
        accountType,
        sessionHash,
        requestOptions,
        isStream: true
      }
    )

    if (prepared.abortResponse) {
      return prepared.abortResponse
    }

    let { bodyString } = prepared
    const { headers, toolNameMap, requestPayload: upstreamPayload, isRealClaudeCode } = prepared
    const toolNameStreamTransformer = this._createToolNameStripperStreamTransformer(
      streamTransformer,
      toolNameMap
    )

    return new Promise((resolve, reject) => {
      const url = new URL(this.claudeApiUrl)
      const options = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + (url.search || ''),
        method: 'POST',
        headers,
        agent: proxyAgent || getHttpsAgentForStream(),
        timeout: config.requestTimeout || 600000
      }

      logUpstreamRequest({
        channel: 'claude-official',
        accountId,
        accountName: account?.name,
        method: 'POST',
        url: `https://${options.hostname}${options.path}`,
        headers: options.headers,
        body: bodyString,
        stream: true,
        extra: { model: upstreamPayload?.model || body?.model, isRealClaudeCode }
      })

      const req = https.request(options, async (res) => {
        logger.debug(`🌊 Claude stream response status: ${res.statusCode}`)

        // 错误响应处理
        if (res.statusCode !== 200) {
          if (res.statusCode === 429) {
            // 💰 先读取完整 body 以区分 "Extra usage required" 和真正的限流
            const bodyChunks429 = []
            await new Promise((resolveBody) => {
              res.on('data', (chunk) => bodyChunks429.push(chunk))
              res.on('end', resolveBody)
              res.on('error', resolveBody)
            })
            const errorBody429 = Buffer.concat(bodyChunks429).toString()

            await this._recordPassiveUsageSafe(accountId, accountType, res.headers)

            // 检查是否为 "Extra usage required" 的非限流 429
            if (this._isExtraUsageRequired429(res.statusCode, errorBody429)) {
              logger.info(
                `💰 [Stream] "Extra usage required" 429 for account ${accountId}, skipping rate limit marking`
              )
              logger.error(
                `❌ Claude API returned error status: 429 | Account: ${account?.name || accountId}`
              )
              logger.error(
                `❌ Claude API error response (Account: ${account?.name || accountId}):`,
                errorBody429
              )
              if (isStreamWritable(responseStream)) {
                let errorMessage = `Claude API error: 429`
                try {
                  const parsedError = JSON.parse(errorBody429)
                  if (parsedError.error?.message) {
                    errorMessage = parsedError.error.message
                  } else if (parsedError.message) {
                    errorMessage = parsedError.message
                  }
                } catch {
                  // 使用默认错误消息
                }
                if (toolNameStreamTransformer) {
                  responseStream.write(
                    `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                  )
                } else {
                  responseStream.write('event: error\n')
                  responseStream.write(
                    `data: ${JSON.stringify({
                      error: 'Claude API error',
                      status: 429,
                      details: errorBody429,
                      timestamp: new Date().toISOString()
                    })}\n\n`
                  )
                }
                responseStream.end()
              }
              reject(new Error(`Claude API error: 429`))
              return
            }

            // 真正的限流处理
            const parsedResetTimestamp = this._resolveEffective429ResetTimestamp(
              res.headers,
              requestModelFamily
            )
            const isAgentViewAuxiliaryRequest = this._isAgentViewAuxiliaryRequest(
              body,
              clientHeaders
            )

            if (this._shouldSkipLongCapRateLimit(res.headers, parsedResetTimestamp)) {
              logger.warn(
                `⚠️ [Stream] 429 for account ${accountId} is not a usage-window cap (5h=${this._getUnifiedRateLimitStatus(res.headers, '5h') || 'missing'}, 7d=${this._getUnifiedRateLimitStatus(res.headers, '7d') || 'missing'}, reset=${Number.isNaN(parsedResetTimestamp) ? 'missing' : new Date(parsedResetTimestamp * 1000).toISOString()}); checking OAuth usage before cooldown`
              )
              await this._applyNonQuotaRateLimitCooldown(
                accountId,
                accountType,
                sessionHash,
                'Non-quota stream 429',
                res.headers
              )
            } else if (
              requestModelFamily &&
              !Number.isNaN(parsedResetTimestamp) &&
              this._isModelFamilyRateLimit(res.headers, parsedResetTimestamp, errorBody429)
            ) {
              // 模型级限额：只停用该模型家族，不改写为账号级限流
              const modelRateLimitResult = await claudeAccountService.markAccountModelRateLimited(
                accountId,
                requestModelFamily,
                parsedResetTimestamp
              )
              const modelRateLimitApplied = modelRateLimitResult?.skipped !== true
              if (modelRateLimitApplied) {
                logger.warn(
                  `🚫 [Stream] Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
                )
              }

              if (isDedicatedOfficialAccount && modelRateLimitApplied) {
                const limitMessage = isOpusModelRequest
                  ? this._buildOpusLimitMessage(parsedResetTimestamp)
                  : this._buildStandardRateLimitMessage(parsedResetTimestamp)
                if (!responseStream.headersSent) {
                  responseStream.status(403)
                  responseStream.setHeader('Content-Type', 'application/json')
                }
                responseStream.write(
                  JSON.stringify({
                    error: isOpusModelRequest ? 'opus_weekly_limit' : 'upstream_rate_limited',
                    message: limitMessage
                  })
                )
                responseStream.end()
                resolve()
                return
              }
            } else {
              const rateLimitResetTimestamp = Number.isNaN(parsedResetTimestamp)
                ? null
                : parsedResetTimestamp
              if (isAgentViewAuxiliaryRequest) {
                logger.warn(
                  `🚫 [Stream] Agent View auxiliary request hit 429 for account ${accountId}; skipping account-level rate-limit marking`
                )
              } else if (!rateLimitResetTimestamp) {
                // 保留原始 429，但短暂隔离账号并清除粘性会话，确保换号不会再次选中它。
                await this._applyNoResetRateLimitCooldown(
                  accountId,
                  accountType,
                  sessionHash,
                  'Stream'
                )
              } else {
                await unifiedClaudeScheduler.markAccountRateLimited(
                  accountId,
                  accountType,
                  sessionHash,
                  rateLimitResetTimestamp
                )
                await upstreamErrorHelper
                  .markTempUnavailable(
                    accountId,
                    accountType,
                    429,
                    upstreamErrorHelper.parseRetryAfter(res.headers)
                  )
                  .catch(() => {})
                logger.warn(`🚫 [Stream] Rate limit detected for account ${accountId}, status 429`)
              }

              // 仅在拿到权威 reset 头时才把 429 改写为 403 "upstream_rate_limited"；
              // 无 reset 头的 429 直接透传上游错误，避免客户端误判为权限问题（如提示 /login）
              if (
                isDedicatedOfficialAccount &&
                !isAgentViewAuxiliaryRequest &&
                rateLimitResetTimestamp
              ) {
                const limitMessage = this._buildStandardRateLimitMessage(
                  rateLimitResetTimestamp || account?.rateLimitEndAt
                )
                if (!responseStream.headersSent) {
                  responseStream.status(403)
                  responseStream.setHeader('Content-Type', 'application/json')
                }
                responseStream.write(
                  JSON.stringify({
                    error: 'upstream_rate_limited',
                    message: limitMessage
                  })
                )
                responseStream.end()
                resolve()
                return
              }
            }

            if (
              this._shouldFailoverToAnotherSharedAccount(
                res.statusCode,
                !isAgentViewAuxiliaryRequest,
                accountType,
                isDedicatedOfficialAccount,
                requestOptions
              )
            ) {
              try {
                const retried = await this._retryStreamWithAnotherSharedAccount({
                  accountId,
                  accountType,
                  responseStream,
                  clientHeaders,
                  usageCallback,
                  streamTransformer,
                  requestOptions,
                  isDedicatedOfficialAccount,
                  onResponseStart,
                  statusCode: res.statusCode
                })
                if (retried) {
                  resolve()
                  return
                }
              } catch (failoverError) {
                reject(failoverError)
                return
              }
            }

            if (
              this._shouldRewriteSharedPoolErrorAsRetryable(
                res.statusCode,
                accountType,
                isDedicatedOfficialAccount
              ) &&
              isStreamWritable(responseStream) &&
              !responseStream.headersSent
            ) {
              this._writeRetryableSharedPoolResponse(
                responseStream,
                accountId,
                isAgentViewAuxiliaryRequest ? 'agent_view_auxiliary' : 'shared_pool'
              )
              resolve()
              return
            }

            // 非专属账户的真正限流：透传错误给客户端（body 已读完，无需 fall-through）
            logger.error(
              `❌ Claude API returned error status: 429 | Account: ${account?.name || accountId}`
            )
            logger.error(
              `❌ Claude API error response (Account: ${account?.name || accountId}):`,
              errorBody429
            )
            if (isStreamWritable(responseStream)) {
              let errorMessage = `Claude API error: 429`
              try {
                const parsedError = JSON.parse(errorBody429)
                if (parsedError.error?.message) {
                  errorMessage = parsedError.error.message
                } else if (parsedError.message) {
                  errorMessage = parsedError.message
                }
              } catch {
                // 使用默认错误消息
              }
              if (toolNameStreamTransformer) {
                responseStream.write(
                  `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                )
              } else {
                responseStream.write('event: error\n')
                responseStream.write(
                  `data: ${JSON.stringify({
                    error: 'Claude API error',
                    status: 429,
                    details: errorBody429,
                    timestamp: new Date().toISOString()
                  })}\n\n`
                )
              }
              responseStream.end()
            }
            reject(new Error(`Claude API error: 429`))
            return
          }

          const prefetchedChunks = []
          await new Promise((resolveBody) => {
            res.on('data', (chunk) => prefetchedChunks.push(chunk))
            res.on('end', resolveBody)
            res.on('error', resolveBody)
          })
          const prefetchedRawBuffer = Buffer.concat(prefetchedChunks)
          const prefetchedErrorData = this._decodeUpstreamBody(
            prefetchedRawBuffer,
            res.headers['content-encoding']
          )
          const safeguardVerdict = classifyClaudeSafeguardOutcome({
            statusCode: res.statusCode,
            body: prefetchedErrorData
          })

          if (res.statusCode === 403 && !safeguardVerdict.blocked) {
            const canRetry =
              this._shouldRetryOn403(accountType, isDedicatedOfficialAccount) &&
              retryCount < maxRetries &&
              !responseStream.headersSent

            if (canRetry) {
              logger.warn(
                `🔄 [Stream] 403 error for account ${accountId}, retry ${retryCount + 1}/${maxRetries} after 2s`
              )
              req.destroy()

              // 等待 2 秒后递归重试
              await this._sleep(2000)

              try {
                // 递归调用自身进行重试
                // 🧹 从 bodyStore 获取字符串用于重试
                if (
                  !requestOptions.bodyStoreId ||
                  !this.bodyStore.has(requestOptions.bodyStoreId)
                ) {
                  throw new Error('529 retry requires valid bodyStoreId')
                }
                let retryBody
                try {
                  retryBody = JSON.parse(this.bodyStore.get(requestOptions.bodyStoreId))
                } catch (parseError) {
                  logger.error(`❌ Failed to parse body for 529 retry: ${parseError.message}`)
                  throw new Error(`529 retry body parse failed: ${parseError.message}`)
                }
                const retryResult = await this._makeClaudeStreamRequestWithUsageCapture(
                  retryBody,
                  accessToken,
                  proxyAgent,
                  clientHeaders,
                  responseStream,
                  usageCallback,
                  accountId,
                  accountType,
                  sessionHash,
                  streamTransformer,
                  requestOptions,
                  isDedicatedOfficialAccount,
                  onResponseStart,
                  retryCount + 1
                )
                resolve(retryResult)
              } catch (retryError) {
                reject(retryError)
              }
              return // 重要：提前返回，不设置后续的错误处理器
            }
          }

          // 将错误处理逻辑封装在一个异步函数中
          let oauth401Handled = false
          const handleErrorResponse = async () => {
            const oauthError = await this._classifyClaudeOAuthError(res.statusCode, errorData)

            if (oauthError.kind === 'account_blocked') {
              logger.error(
                `🚫 [Stream] OAuth account blocked error (${res.statusCode}) detected for account ${accountId}, marking as blocked`
              )
              await unifiedClaudeScheduler
                .markAccountBlocked(accountId, accountType, sessionHash, {
                  statusCode: oauthError.statusCode || res.statusCode,
                  errorKind: oauthError.kind,
                  errorCode: oauthError.errorCode,
                  errorMessage: oauthError.message,
                  detectionSource: 'relay_stream_response',
                  force: true
                })
                .catch((markError) => {
                  logger.error(
                    `❌ [Stream] Failed to mark account ${accountId} as blocked:`,
                    markError
                  )
                })
            } else if (oauthError.kind === 'oauth_revoked') {
              logger.error(
                `🚫 [Stream] OAuth credentials revoked (${res.statusCode}) for account ${accountId}, marking as unauthorized`
              )
              await unifiedClaudeScheduler
                .markAccountUnauthorized(accountId, accountType, sessionHash, {
                  statusCode: oauthError.statusCode || res.statusCode,
                  errorKind: oauthError.kind,
                  errorCode: oauthError.errorCode,
                  errorMessage: oauthError.message,
                  detectionSource: 'relay_stream_response',
                  force: true
                })
                .catch((markError) => {
                  logger.error(
                    `❌ [Stream] Failed to mark account ${accountId} as unauthorized:`,
                    markError
                  )
                })
            } else if (res.statusCode === 401 && !oauth401Handled) {
              logger.warn(`🔐 [Stream] Unauthorized error (401) detected for account ${accountId}`)

              await this.recordUnauthorizedError(accountId)

              const errorCount = await this.getUnauthorizedErrorCount(accountId)
              logger.info(
                `🔐 [Stream] Account ${accountId} has ${errorCount} consecutive 401 errors in the last 5 minutes`
              )

              if (errorCount >= 1) {
                logger.error(
                  `❌ [Stream] Account ${accountId} encountered 401 error (${errorCount} errors), temporarily pausing`
                )
              }
              await upstreamErrorHelper
                .markTempUnavailable(accountId, accountType, 401, null, {
                  oauthErrorKind: oauthError.kind,
                  oauthErrorCode: oauthError.errorCode
                })
                .catch(() => {})
              if (sessionHash) {
                await unifiedClaudeScheduler.clearSessionMapping(sessionHash).catch(() => {})
              }
            } else if (res.statusCode === 403) {
              await this._handlePermissionDenied403({
                accountId,
                accountType,
                sessionHash,
                oauthError,
                retryCount,
                model: requestOptions.originalRequestBody?.model || body?.model || null,
                apiKeyName:
                  requestOptions.apiKeyData?.name || requestOptions.apiKeyData?.id || null,
                responseHeaders: res.headers,
                errorBody: errorData,
                isStream: true
              })
            } else if (res.statusCode === 529) {
              logger.warn(`🚫 [Stream] Overload error (529) detected for account ${accountId}`)

              if (config.claude.overloadHandling.enabled > 0) {
                try {
                  await claudeAccountService.markAccountOverloaded(accountId)
                  logger.info(
                    `🚫 [Stream] Account ${accountId} marked as overloaded for ${config.claude.overloadHandling.enabled} minutes`
                  )
                } catch (overloadError) {
                  logger.error(
                    `❌ [Stream] Failed to mark account as overloaded: ${accountId}`,
                    overloadError
                  )
                }
              } else {
                logger.info(
                  `🚫 [Stream] 529 error handling is disabled, skipping account overload marking`
                )
              }
              await upstreamErrorHelper
                .markTempUnavailable(accountId, accountType, 529)
                .catch(() => {})
            } else if (res.statusCode >= 500 && res.statusCode < 600) {
              logger.warn(
                `🔥 [Stream] Server error (${res.statusCode}) detected for account ${accountId}`
              )
              await this._handleServerError(accountId, res.statusCode, sessionHash, '[Stream]')
            }
          }

          logger.error(
            `❌ Claude API returned error status: ${res.statusCode} | Account: ${account?.name || accountId}`
          )
          const rawBuffer = prefetchedRawBuffer
          const errorData = prefetchedErrorData

          await (async () => {
            logger.error(`❌ Claude API error response (Account: ${account?.name || accountId}):`, {
              statusCode: res.statusCode,
              encoding: res.headers['content-encoding'] || 'identity',
              contentType: res.headers['content-type'] || '',
              requestId: res.headers['request-id'] || '',
              bytes: rawBuffer.length,
              body: errorData || '(empty)'
            })

            if (safeguardVerdict.blocked) {
              logger.warn(
                `🛡️ [Stream] Upstream ${res.statusCode} matched Claude Safeguard (${safeguardVerdict.kind}/${safeguardVerdict.category}) on account ${accountId}; blocking session without account cooldown or failover`
              )
              await claudeSafeguardService.recordSafeguardBlock({
                apiKeyData: requestOptions.apiKeyData,
                requestBody: requestOptions.originalRequestBody || body,
                clientHeaders,
                sessionHash,
                verdict: safeguardVerdict,
                accountId
              })
              const requestId =
                this._getHeaderValueCaseInsensitive(res.headers, 'request-id') || null
              await Promise.resolve(
                upstreamErrorHelper.recordErrorHistory(
                  accountId,
                  accountType,
                  res.statusCode,
                  safeguardVerdict.kind,
                  {
                    safeguardKind: safeguardVerdict.kind,
                    safeguardCategory: safeguardVerdict.category,
                    model: requestOptions.originalRequestBody?.model || body?.model || null,
                    apiKeyName:
                      requestOptions.apiKeyData?.name || requestOptions.apiKeyData?.id || null,
                    requestId,
                    errorBody: redactSafeguardEvidence(errorData)
                  }
                )
              ).catch(() => {})

              if (isStreamWritable(responseStream)) {
                const errorMessage = this._extractUpstreamErrorMessage(
                  errorData,
                  safeguardVerdict.message || `Claude API error: ${res.statusCode}`
                )

                if (!toolNameStreamTransformer && !responseStream.headersSent) {
                  const payload =
                    errorData ||
                    JSON.stringify({
                      type: 'error',
                      error: {
                        type: 'policy_error',
                        message: errorMessage
                      }
                    })
                  responseStream.status(res.statusCode)
                  responseStream.setHeader('Content-Type', 'application/json')
                  responseStream.end(payload)
                } else if (toolNameStreamTransformer) {
                  responseStream.write(
                    `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                  )
                  responseStream.end()
                } else {
                  responseStream.write('event: error\n')
                  responseStream.write(
                    `data: ${JSON.stringify({
                      error: 'Claude API error',
                      status: res.statusCode,
                      details: errorData,
                      timestamp: new Date().toISOString()
                    })}\n\n`
                  )
                  responseStream.end()
                }
              }
              resolve()
              return
            }

            if (res.statusCode === 401) {
              const oauthError = await this._classifyClaudeOAuthError(res.statusCode, errorData)
              if (oauthError.kind === 'access_token_invalid') {
                const priorAuthRetries = Number(requestOptions.oauth401RetryCount || 0)
                const recovery = await this._recoverClaudeOAuth401({
                  accountId,
                  accountType,
                  sessionHash,
                  alreadyRetried: priorAuthRetries > 0,
                  oauthError,
                  detectionSource: 'relay_stream_401_recovery',
                  rejectedAccessToken: accessToken
                })
                oauth401Handled = recovery.handled

                if (
                  recovery.retry &&
                  requestOptions.bodyStoreId &&
                  this.bodyStore.has(requestOptions.bodyStoreId)
                ) {
                  let retryBody
                  try {
                    retryBody = JSON.parse(this.bodyStore.get(requestOptions.bodyStoreId))
                  } catch (parseError) {
                    logger.error(
                      `❌ Failed to parse body for OAuth 401 retry: ${parseError.message}`
                    )
                    reject(new Error(`OAuth 401 retry body parse failed: ${parseError.message}`))
                    return
                  }

                  try {
                    const retryResult = await this._makeClaudeStreamRequestWithUsageCapture(
                      retryBody,
                      recovery.accessToken,
                      proxyAgent,
                      clientHeaders,
                      responseStream,
                      usageCallback,
                      accountId,
                      accountType,
                      sessionHash,
                      streamTransformer,
                      { ...requestOptions, oauth401RetryCount: priorAuthRetries + 1 },
                      isDedicatedOfficialAccount,
                      onResponseStart,
                      retryCount
                    )
                    resolve(retryResult)
                  } catch (retryError) {
                    reject(retryError)
                  }
                  return
                }
              }
            }

            if (
              this._isClaudeCodeCredentialError(errorData) &&
              requestOptions.useRandomizedToolNames !== true &&
              requestOptions.bodyStoreId &&
              this.bodyStore.has(requestOptions.bodyStoreId)
            ) {
              let retryBody
              try {
                retryBody = JSON.parse(this.bodyStore.get(requestOptions.bodyStoreId))
              } catch (parseError) {
                logger.error(`❌ Failed to parse body for 403 retry: ${parseError.message}`)
                reject(new Error(`403 retry body parse failed: ${parseError.message}`))
                return
              }
              try {
                const retryResult = await this._makeClaudeStreamRequestWithUsageCapture(
                  retryBody,
                  accessToken,
                  proxyAgent,
                  clientHeaders,
                  responseStream,
                  usageCallback,
                  accountId,
                  accountType,
                  sessionHash,
                  streamTransformer,
                  { ...requestOptions, useRandomizedToolNames: true },
                  isDedicatedOfficialAccount,
                  onResponseStart,
                  retryCount
                )
                resolve(retryResult)
              } catch (retryError) {
                reject(retryError)
              }
              return
            }
            try {
              await handleErrorResponse()
            } catch (errorHandlerError) {
              logger.error('❌ Error in stream error handler:', errorHandlerError)
            }
            if (
              this._shouldFailoverToAnotherSharedAccount(
                res.statusCode,
                false,
                accountType,
                isDedicatedOfficialAccount,
                requestOptions
              )
            ) {
              try {
                const retried = await this._retryStreamWithAnotherSharedAccount({
                  accountId,
                  accountType,
                  responseStream,
                  clientHeaders,
                  usageCallback,
                  streamTransformer,
                  requestOptions,
                  isDedicatedOfficialAccount,
                  onResponseStart,
                  statusCode: res.statusCode
                })
                if (retried) {
                  resolve()
                  return
                }
              } catch (failoverError) {
                reject(failoverError)
                return
              }
            }
            if (
              this._shouldRewriteSharedPoolErrorAsRetryable(
                res.statusCode,
                accountType,
                isDedicatedOfficialAccount
              ) &&
              isStreamWritable(responseStream) &&
              !responseStream.headersSent
            ) {
              this._writeRetryableSharedPoolResponse(
                responseStream,
                accountId,
                'shared_pool_forbidden'
              )
              resolve()
              return
            }
            if (isStreamWritable(responseStream)) {
              // 解析 Claude API 返回的错误详情
              let errorMessage = `Claude API error: ${res.statusCode}`
              try {
                const parsedError = JSON.parse(errorData)
                if (parsedError.error?.message) {
                  errorMessage = parsedError.error.message
                } else if (parsedError.message) {
                  errorMessage = parsedError.message
                }
              } catch {
                // 使用默认错误消息
              }

              // 4xx 在响应头尚未发出时按上游状态码回 JSON。
              // 否则流式会先落到 200，调用方无法识别自定义 SSE error，表现为 500。
              if (
                !toolNameStreamTransformer &&
                !responseStream.headersSent &&
                res.statusCode >= 400 &&
                res.statusCode < 500
              ) {
                const payload =
                  errorData ||
                  JSON.stringify({
                    type: 'error',
                    error: {
                      type: 'invalid_request_error',
                      message: errorMessage
                    }
                  })
                responseStream.status(res.statusCode)
                responseStream.setHeader('Content-Type', 'application/json')
                responseStream.end(payload)
                reject(new Error(`Claude API error: ${res.statusCode}`))
                return
              }

              // 如果有 streamTransformer（如测试请求），使用前端期望的格式
              if (toolNameStreamTransformer) {
                responseStream.write(
                  `data: ${JSON.stringify({ type: 'error', error: errorMessage })}\n\n`
                )
              } else {
                // 标准错误格式
                responseStream.write('event: error\n')
                responseStream.write(
                  `data: ${JSON.stringify({
                    error: 'Claude API error',
                    status: res.statusCode,
                    details: errorData,
                    timestamp: new Date().toISOString()
                  })}\n\n`
                )
              }
              responseStream.end()
            }
            reject(new Error(`Claude API error: ${res.statusCode}`))
          })()
          return
        }

        // 📬 收到成功响应头（HTTP 200），立即调用回调释放队列锁
        // 此时请求已被 Claude API 接受并计入 RPM 配额，无需等待响应完成
        if (onResponseStart && typeof onResponseStart === 'function') {
          try {
            await onResponseStart()
          } catch (callbackError) {
            logger.error('❌ Error in onResponseStart callback:', callbackError.message)
          }
        }

        let buffer = ''
        const allUsageData = [] // 收集所有的usage事件
        let currentUsageData = {} // 当前正在收集的usage数据
        let rateLimitDetected = false // 限流检测标志
        let streamSafeguardVerdict = null

        // 监听数据块，解析SSE并寻找usage信息
        // 🧹 内存优化：在闭包创建前提取需要的值，避免闭包捕获 body 和 requestOptions
        // body 和 requestOptions 只在闭包外使用，闭包内只引用基本类型
        const requestedModel = body?.model || 'unknown'
        const { isRealClaudeCodeRequest } = requestOptions
        const safeguardApiKeyData = requestOptions.apiKeyData || null
        const safeguardRequestBody = requestOptions.originalRequestBody || body || null

        // 🔧 处理上游 gzip/deflate 压缩：Anthropic (经 Cloudflare) 可能返回压缩响应
        const upstreamEncoding = res.headers['content-encoding']
        let dataSource = res
        if (upstreamEncoding === 'gzip') {
          dataSource = res.pipe(zlib.createGunzip())
          dataSource.on('error', (err) => {
            logger.error('❌ Gzip decompression error in stream:', err.message)
            if (isStreamWritable(responseStream)) {
              responseStream.end()
            }
          })
        } else if (upstreamEncoding === 'deflate') {
          dataSource = res.pipe(zlib.createInflate())
          dataSource.on('error', (err) => {
            logger.error('❌ Deflate decompression error in stream:', err.message)
            if (isStreamWritable(responseStream)) {
              responseStream.end()
            }
          })
        }

        dataSource.on('data', (chunk) => {
          try {
            const chunkStr = chunk.toString()

            buffer += chunkStr

            // 处理完整的SSE行
            const lines = buffer.split('\n')
            buffer = lines.pop() || '' // 保留最后的不完整行

            // 转发已处理的完整行到客户端
            if (lines.length > 0) {
              const normalizedLines = lines.map(normalizeClaudeSseLine)
              if (isStreamWritable(responseStream)) {
                const linesToForward =
                  normalizedLines.join('\n') + (normalizedLines.length > 0 ? '\n' : '')
                // 如果有流转换器，应用转换
                if (toolNameStreamTransformer) {
                  const transformed = toolNameStreamTransformer(linesToForward)
                  if (transformed) {
                    responseStream.write(transformed)
                  }
                } else {
                  responseStream.write(linesToForward)
                }
              } else {
                // 客户端连接已断开，记录警告（但仍继续解析usage）
                logger.warn(
                  `⚠️ [Official] Client disconnected during stream, skipping ${lines.length} lines for account: ${accountId}`
                )
              }
            }

            for (const line of lines) {
              // 解析SSE数据寻找usage信息
              if (line.startsWith('data:')) {
                const jsonStr = line.slice(5).trimStart()
                if (!jsonStr || jsonStr === '[DONE]') {
                  continue
                }
                try {
                  const data = JSON.parse(jsonStr)

                  // 收集来自不同事件的usage数据
                  if (data.type === 'message_start' && data.message && data.message.usage) {
                    // 新的消息开始，如果之前有数据，先保存
                    if (
                      currentUsageData.input_tokens !== undefined &&
                      currentUsageData.output_tokens !== undefined
                    ) {
                      allUsageData.push({ ...currentUsageData })
                      currentUsageData = {}
                    }

                    // message_start通常包含input tokens、cache tokens和模型信息
                    this._mergeClaudeUsageData(currentUsageData, data.message.usage, {
                      includeOutput: false
                    })
                    currentUsageData.model = data.message.model

                    if (currentUsageData.cache_creation) {
                      logger.debug(
                        '📊 Collected detailed cache creation data:',
                        JSON.stringify(currentUsageData.cache_creation)
                      )
                    }

                    logger.debug(
                      '📊 Collected input/cache data from message_start:',
                      JSON.stringify(currentUsageData)
                    )
                  }

                  // message_delta通常包含output tokens，新格式也可能携带最终完整usage
                  if (data.type === 'message_delta' && (data.usage || data.delta?.usage)) {
                    const deltaUsage = data.usage || data.delta.usage
                    this._mergeClaudeUsageData(currentUsageData, deltaUsage)

                    logger.debug(
                      '📊 Collected usage data from message_delta:',
                      JSON.stringify(currentUsageData)
                    )

                    // 如果已经收集到了input数据和output数据，这是一个完整的usage
                    if (currentUsageData.input_tokens !== undefined) {
                      logger.debug(
                        '🎯 Complete usage data collected for model:',
                        currentUsageData.model,
                        '- Input:',
                        currentUsageData.input_tokens,
                        'Output:',
                        currentUsageData.output_tokens
                      )
                      // 保存到列表中，但不立即触发回调
                      allUsageData.push({ ...currentUsageData })
                      // 重置当前数据，准备接收下一个
                      currentUsageData = {}
                    }
                  }

                  // 检查是否有限流错误
                  if (
                    data.type === 'error' &&
                    data.error &&
                    data.error.message &&
                    data.error.message.toLowerCase().includes("exceed your account's rate limit")
                  ) {
                    rateLimitDetected = true
                    logger.warn(`🚫 Rate limit detected in stream for account ${accountId}`)
                  }

                  if (!streamSafeguardVerdict) {
                    const eventVerdict = classifyClaudeSafeguardOutcome({
                      statusCode: 200,
                      body: data
                    })
                    if (eventVerdict.blocked) {
                      streamSafeguardVerdict = eventVerdict
                    }
                  }
                } catch (parseError) {
                  // 忽略JSON解析错误，继续处理
                  logger.debug('🔍 SSE line not JSON or no usage data:', line.slice(0, 100))
                }
              }
            }
          } catch (error) {
            logger.error('❌ Error processing stream data:', error)
            // 发送错误但不破坏流，让它自然结束
            if (isStreamWritable(responseStream)) {
              responseStream.write('event: error\n')
              responseStream.write(
                `data: ${JSON.stringify({
                  error: 'Stream processing error',
                  message: error.message,
                  timestamp: new Date().toISOString()
                })}\n\n`
              )
            }
          }
        })

        dataSource.on('end', async () => {
          try {
            // 处理缓冲区中剩余的数据
            if (buffer.trim()) {
              if (!streamSafeguardVerdict) {
                const tailVerdict = classifyClaudeSafeguardOutcome({
                  statusCode: 200,
                  body: buffer
                })
                if (tailVerdict.blocked) {
                  streamSafeguardVerdict = tailVerdict
                }
              }
              if (isStreamWritable(responseStream)) {
                const normalizedBuffer = normalizeClaudeSseLine(buffer)
                if (toolNameStreamTransformer) {
                  const transformed = toolNameStreamTransformer(normalizedBuffer)
                  if (transformed) {
                    responseStream.write(transformed)
                  }
                } else {
                  responseStream.write(normalizedBuffer)
                }
              }
            }

            // 确保流正确结束
            if (isStreamWritable(responseStream)) {
              responseStream.end()
              logger.debug(
                `🌊 Stream end called | bytesWritten: ${responseStream.bytesWritten || 'unknown'}`
              )
            } else {
              // 连接已断开，记录警告
              logger.warn(
                `⚠️ [Official] Client disconnected before stream end, data may not have been received | account: ${account?.name || accountId}`
              )
            }
          } catch (error) {
            logger.error('❌ Error processing stream end:', error)
          }

          // 如果还有未完成的usage数据，尝试保存
          if (currentUsageData.input_tokens !== undefined) {
            if (currentUsageData.output_tokens === undefined) {
              currentUsageData.output_tokens = 0 // 如果没有output，设为0
            }
            allUsageData.push(currentUsageData)
          }

          // 检查是否捕获到usage数据
          if (allUsageData.length === 0) {
            logger.warn(
              '⚠️ Stream completed but no usage data was captured! This indicates a problem with SSE parsing or Claude API response format.'
            )
          } else {
            // 打印此次请求的所有usage数据汇总
            const totalUsage = allUsageData.reduce(
              (acc, usage) => ({
                input_tokens: (acc.input_tokens || 0) + (usage.input_tokens || 0),
                output_tokens: (acc.output_tokens || 0) + (usage.output_tokens || 0),
                cache_creation_input_tokens:
                  (acc.cache_creation_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
                cache_read_input_tokens:
                  (acc.cache_read_input_tokens || 0) + (usage.cache_read_input_tokens || 0),
                models: [...(acc.models || []), usage.model].filter(Boolean)
              }),
              {}
            )

            // 打印原始的usage数据为JSON字符串，避免嵌套问题
            logger.info(
              `📊 === Stream Request Usage Summary === Model: ${requestedModel}, Total Events: ${allUsageData.length}, Usage Data: ${JSON.stringify(allUsageData)}`
            )

            // 一般一个请求只会使用一个模型，即使有多个usage事件也应该合并
            // 计算总的usage
            const finalUsage = {
              input_tokens: totalUsage.input_tokens,
              output_tokens: totalUsage.output_tokens,
              cache_creation_input_tokens: totalUsage.cache_creation_input_tokens,
              cache_read_input_tokens: totalUsage.cache_read_input_tokens,
              model: allUsageData[allUsageData.length - 1].model || requestedModel // 使用最后一个模型或请求模型
            }

            // 如果有详细的cache_creation数据，合并它们
            let totalEphemeral5m = 0
            let totalEphemeral1h = 0
            allUsageData.forEach((usage) => {
              if (usage.cache_creation && typeof usage.cache_creation === 'object') {
                totalEphemeral5m += usage.cache_creation.ephemeral_5m_input_tokens || 0
                totalEphemeral1h += usage.cache_creation.ephemeral_1h_input_tokens || 0
              }
            })

            // 如果有详细的缓存数据，添加到finalUsage
            if (totalEphemeral5m > 0 || totalEphemeral1h > 0) {
              finalUsage.cache_creation = {
                ephemeral_5m_input_tokens: totalEphemeral5m,
                ephemeral_1h_input_tokens: totalEphemeral1h
              }
              logger.info(
                '📊 Detailed cache creation breakdown:',
                JSON.stringify(finalUsage.cache_creation)
              )
            }

            // 调用一次usageCallback记录合并后的数据
            if (usageCallback && typeof usageCallback === 'function') {
              usageCallback(finalUsage)
            }
          }

          // 提取5小时会话窗口状态
          // 使用大小写不敏感的方式获取响应头
          const get5hStatus = (resHeaders) => {
            if (!resHeaders) {
              return null
            }
            // HTTP头部名称不区分大小写，需要处理不同情况
            return (
              resHeaders['anthropic-ratelimit-unified-5h-status'] ||
              resHeaders['Anthropic-Ratelimit-Unified-5h-Status'] ||
              resHeaders['ANTHROPIC-RATELIMIT-UNIFIED-5H-STATUS']
            )
          }

          const sessionWindowStatus = get5hStatus(res.headers)
          if (sessionWindowStatus) {
            logger.info(`📊 Session window status for account ${accountId}: ${sessionWindowStatus}`)
            // 保存会话窗口状态到账户数据
            await claudeAccountService.updateSessionWindowStatus(accountId, sessionWindowStatus)
          }

          await this._recordPassiveUsageSafe(accountId, accountType, res.headers)

          // 处理限流状态
          if (rateLimitDetected || res.statusCode === 429) {
            const parsedResetTimestamp = this._resolveEffective429ResetTimestamp(
              res.headers,
              requestModelFamily
            )

            if (this._shouldSkipLongCapRateLimit(res.headers, parsedResetTimestamp)) {
              logger.warn(
                `⚠️ [Stream-end] 429 for account ${accountId} is not a usage-window cap (5h=${this._getUnifiedRateLimitStatus(res.headers, '5h') || 'missing'}, 7d=${this._getUnifiedRateLimitStatus(res.headers, '7d') || 'missing'}, reset=${Number.isNaN(parsedResetTimestamp) ? 'missing' : new Date(parsedResetTimestamp * 1000).toISOString()}); checking OAuth usage before cooldown`
              )
              await this._applyNonQuotaRateLimitCooldown(
                accountId,
                accountType,
                sessionHash,
                'Non-quota stream-end 429',
                res.headers
              )
            } else if (
              requestModelFamily &&
              !Number.isNaN(parsedResetTimestamp) &&
              this._isModelFamilyRateLimit(res.headers, parsedResetTimestamp, body)
            ) {
              // 模型级限额：只停用该模型家族，不改写为账号级限流
              await claudeAccountService.markAccountModelRateLimited(
                accountId,
                requestModelFamily,
                parsedResetTimestamp
              )
              logger.warn(
                `🚫 [Stream] Account ${accountId} hit ${requestModelFamily} limit, resets at ${new Date(parsedResetTimestamp * 1000).toISOString()}`
              )
            } else if (this._isAgentViewAuxiliaryRequest(body, clientHeaders)) {
              logger.warn(
                `🚫 [Stream] Agent View auxiliary request hit rate limit at stream end for account ${accountId}; skipping account-level rate-limit marking`
              )
            } else if (Number.isNaN(parsedResetTimestamp)) {
              // 流已开始，无法安全重放；至少隔离账号并清除粘性会话，保护后续请求。
              await this._applyNoResetRateLimitCooldown(
                accountId,
                accountType,
                sessionHash,
                'Stream-end'
              )
            } else {
              logger.info(
                `🕐 Extracted rate limit reset timestamp from stream: ${parsedResetTimestamp} (${new Date(parsedResetTimestamp * 1000).toISOString()})`
              )

              await unifiedClaudeScheduler.markAccountRateLimited(
                accountId,
                accountType,
                sessionHash,
                parsedResetTimestamp
              )
              await upstreamErrorHelper
                .markTempUnavailable(
                  accountId,
                  accountType,
                  429,
                  upstreamErrorHelper.parseRetryAfter(res.headers)
                )
                .catch(() => {})
            }
          } else if (res.statusCode === 200) {
            await claudeAccountNurtureService.recordRequestSuccess(accountId)

            if (accountType === 'claude-official') {
              try {
                await claudeAccountService.pinSuccessfulRequestIdentity(
                  accountId,
                  res.headers,
                  'relay_stream_success'
                )
              } catch (identityError) {
                logger.error(
                  `❌ [Stream] Failed to pin successful outbound identity for account ${accountId}:`,
                  identityError
                )
              }
            }

            // 请求成功，清除401和500错误计数
            await this.clearUnauthorizedErrors(accountId)
            await claudeAccountService.clearInternalErrors(accountId)
            if (typeof unifiedClaudeScheduler.clearRecentTransient403 === 'function') {
              unifiedClaudeScheduler.clearRecentTransient403(accountId)
            }
            // 如果请求成功，检查并移除限流状态
            const isRateLimited = await unifiedClaudeScheduler.isAccountRateLimited(
              accountId,
              accountType
            )
            if (isRateLimited) {
              await unifiedClaudeScheduler.removeAccountRateLimit(accountId, accountType)
            }

            // 如果流式请求成功，检查并移除过载状态
            try {
              const isOverloaded = await claudeAccountService.isAccountOverloaded(accountId)
              if (isOverloaded) {
                await claudeAccountService.removeAccountOverload(accountId)
              }
            } catch (overloadError) {
              logger.error(
                `❌ [Stream] Failed to check/remove overload status for account ${accountId}:`,
                overloadError
              )
            }

            // 只有真实的 Claude Code 请求才更新 headers（流式请求）
            if (clientHeaders && Object.keys(clientHeaders).length > 0 && isRealClaudeCodeRequest) {
              await claudeCodeHeadersService.storeAccountHeaders(accountId, clientHeaders)
            }
          }

          if (streamSafeguardVerdict) {
            logger.warn(
              `🛡️ [Stream] SSE stream matched Claude Safeguard/refusal (${streamSafeguardVerdict.kind}) on account ${accountId}; recording session block`
            )
            await claudeSafeguardService.recordSafeguardBlock({
              apiKeyData: safeguardApiKeyData,
              requestBody: safeguardRequestBody,
              clientHeaders,
              sessionHash,
              verdict: streamSafeguardVerdict,
              accountId
            })
          }

          // 🧹 清理 bodyStore
          if (requestOptions.bodyStoreId) {
            this.bodyStore.delete(requestOptions.bodyStoreId)
          }
          logger.debug('🌊 Claude stream response with usage capture completed')
          resolve()
        })
      })

      req.on('error', async (error) => {
        logger.error(
          `❌ Claude stream request error (Account: ${account?.name || accountId}):`,
          error.message,
          {
            code: error.code,
            errno: error.errno,
            syscall: error.syscall
          }
        )

        // 根据错误类型提供更具体的错误信息
        let errorMessage = 'Upstream request failed'
        let statusCode = 500
        if (error.code === 'ECONNRESET') {
          errorMessage = 'Connection reset by Claude API server'
          statusCode = 502
        } else if (error.code === 'ENOTFOUND') {
          errorMessage = 'Unable to resolve Claude API hostname'
          statusCode = 502
        } else if (error.code === 'ECONNREFUSED') {
          errorMessage = 'Connection refused by Claude API server'
          statusCode = 502
        } else if (error.code === 'ETIMEDOUT') {
          errorMessage = 'Connection timed out to Claude API server'
          statusCode = 504
        }

        if (!responseStream.headersSent) {
          const existingConnection = responseStream.getHeader
            ? responseStream.getHeader('Connection')
            : null
          responseStream.writeHead(statusCode, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: existingConnection || 'keep-alive'
          })
        }

        if (isStreamWritable(responseStream)) {
          // 发送 SSE 错误事件
          responseStream.write('event: error\n')
          responseStream.write(
            `data: ${JSON.stringify({
              error: errorMessage,
              code: error.code,
              timestamp: new Date().toISOString()
            })}\n\n`
          )
          responseStream.end()
        }
        // 🧹 清理 bodyStore
        if (requestOptions.bodyStoreId) {
          this.bodyStore.delete(requestOptions.bodyStoreId)
        }
        reject(error)
      })

      req.on('timeout', async () => {
        req.destroy()
        logger.error(`❌ Claude stream request timeout | Account: ${account?.name || accountId}`)

        if (!responseStream.headersSent) {
          const existingConnection = responseStream.getHeader
            ? responseStream.getHeader('Connection')
            : null
          responseStream.writeHead(504, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: existingConnection || 'keep-alive'
          })
        }
        if (isStreamWritable(responseStream)) {
          // 发送 SSE 错误事件
          responseStream.write('event: error\n')
          responseStream.write(
            `data: ${JSON.stringify({
              error: 'Request timeout',
              code: 'TIMEOUT',
              timestamp: new Date().toISOString()
            })}\n\n`
          )
          responseStream.end()
        }
        // 🧹 清理 bodyStore
        if (requestOptions.bodyStoreId) {
          this.bodyStore.delete(requestOptions.bodyStoreId)
        }
        reject(new Error('Request timeout'))
      })

      // 处理客户端断开连接
      responseStream.on('close', () => {
        logger.debug('🔌 Client disconnected, cleaning up stream')
        if (!req.destroyed) {
          req.destroy(new Error('Client disconnected'))
        }
      })

      // 写入请求体
      req.write(bodyString)
      // 🧹 内存优化：立即清空 bodyString 引用，避免闭包捕获
      bodyString = null
      req.end()
    })
  }

  // 🛠️ 统一的错误处理方法
  async _handleServerError(
    accountId,
    statusCode,
    sessionHash = null,
    context = '',
    accountType = 'claude-official'
  ) {
    try {
      await claudeAccountService.recordServerError(accountId, statusCode)
      const errorCount = await claudeAccountService.getServerErrorCount(accountId)

      // 根据错误类型设置不同的阈值和日志前缀
      const isTimeout = statusCode === 504
      const threshold = 3 // 统一使用3次阈值
      const prefix = context ? `${context} ` : ''

      logger.warn(
        `⏱️ ${prefix}${isTimeout ? 'Timeout' : 'Server'} error for account ${accountId}, error count: ${errorCount}/${threshold}`
      )

      // 标记账户为临时不可用（TTL 由 upstreamError 配置决定）
      try {
        await unifiedClaudeScheduler.markAccountTemporarilyUnavailable(
          accountId,
          accountType,
          sessionHash,
          null,
          statusCode
        )
      } catch (markError) {
        logger.error(`❌ Failed to mark account temporarily unavailable: ${accountId}`, markError)
      }

      if (errorCount > threshold) {
        const errorTypeLabel = isTimeout ? 'timeout' : '5xx'
        // ⚠️ 只记录5xx/504告警，不再自动停止调度，避免上游抖动导致误停
        logger.error(
          `❌ ${prefix}Account ${accountId} exceeded ${errorTypeLabel} error threshold (${errorCount} errors), please investigate upstream stability`
        )
      }
    } catch (handlingError) {
      logger.error(`❌ Failed to handle ${context} server error:`, handlingError)
    }
  }

  // 🔄 重试逻辑
  async _retryRequest(requestFunc, maxRetries = 3) {
    let lastError

    for (let i = 0; i < maxRetries; i++) {
      try {
        return await requestFunc()
      } catch (error) {
        lastError = error

        if (i < maxRetries - 1) {
          const delay = Math.pow(2, i) * 1000 // 指数退避
          logger.warn(`⏳ Retry ${i + 1}/${maxRetries} in ${delay}ms: ${error.message}`)
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    }

    throw lastError
  }

  // 🔐 记录401未授权错误
  async recordUnauthorizedError(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`

      // 增加错误计数，设置5分钟过期时间
      await redis.client.incr(key)
      await redis.client.expire(key, 300) // 5分钟

      logger.info(`📝 Recorded 401 error for account ${accountId}`)
    } catch (error) {
      logger.error(`❌ Failed to record 401 error for account ${accountId}:`, error)
    }
  }

  // 🔍 获取401错误计数
  async getUnauthorizedErrorCount(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`

      const count = await redis.client.get(key)
      return parseInt(count) || 0
    } catch (error) {
      logger.error(`❌ Failed to get 401 error count for account ${accountId}:`, error)
      return 0
    }
  }

  // 🧹 清除401错误计数
  async clearUnauthorizedErrors(accountId) {
    try {
      const key = `claude_account:${accountId}:401_errors`

      await redis.client.del(key)
      logger.info(`✅ Cleared 401 error count for account ${accountId}`)
    } catch (error) {
      logger.error(`❌ Failed to clear 401 errors for account ${accountId}:`, error)
    }
  }

  // 🔧 动态捕获并获取统一的 User-Agent
  async captureAndGetUnifiedUserAgent(clientHeaders, account) {
    if (account?.useUnifiedUserAgent !== 'true') {
      return null
    }

    const CACHE_KEY = 'claude_code_user_agent:daily'
    const TTL = 90000 // 25小时

    const defaultUA =
      typeof userAgentPoolService.getDefaultClaudeUserAgent === 'function'
        ? userAgentPoolService.getDefaultClaudeUserAgent()
        : LEGACY_CLAUDE_USER_AGENT_FALLBACK
    const clientUA = clientHeaders?.['user-agent'] || clientHeaders?.['User-Agent']
    const rawCachedUA = await redis.client.get(CACHE_KEY)
    let cachedUA = rawCachedUA
      ? userAgentPoolService.sanitizeClaudeOAuthUserAgent(rawCachedUA, defaultUA)
      : null

    if (clientUA && userAgentPoolService.isAcceptableClaudeCodeUserAgent(clientUA)) {
      if (!cachedUA) {
        // 没有缓存，直接存储
        const normalizedClientUA = userAgentPoolService.normalizeClaudeCodeUserAgent(clientUA)
        await redis.client.setex(CACHE_KEY, TTL, normalizedClientUA)
        logger.info(`📱 Captured unified Claude Code User-Agent: ${normalizedClientUA}`)
        cachedUA = normalizedClientUA
      } else {
        // 有缓存，比较版本号，保存更新的版本
        const shouldUpdate = this.compareClaudeCodeVersions(clientUA, cachedUA)
        if (shouldUpdate) {
          const normalizedClientUA = userAgentPoolService.normalizeClaudeCodeUserAgent(clientUA)
          await redis.client.setex(CACHE_KEY, TTL, normalizedClientUA)
          logger.info(
            `🔄 Updated to newer Claude Code User-Agent: ${normalizedClientUA} (was: ${cachedUA})`
          )
          cachedUA = normalizedClientUA
        } else {
          // 当前版本不比缓存版本新，仅刷新TTL
          await redis.client.expire(CACHE_KEY, TTL)
        }
      }
    }

    return cachedUA ? userAgentPoolService.sanitizeClaudeOAuthUserAgent(cachedUA, defaultUA) : null
  }

  // 🔄 比较Claude Code版本号，判断是否需要更新
  // 返回 true 表示 newUA 版本更新，需要更新缓存
  compareClaudeCodeVersions(newUA, cachedUA) {
    try {
      // 提取版本号：claude-cli/1.0.102 (external, cli) -> 1.0.102
      // 支持多段版本号格式，如 1.0.102、2.1.0.beta1 等
      const newVersionMatch = newUA.match(/claude-cli\/([\d.]+(?:[a-zA-Z0-9-]*)?)/i)
      const cachedVersionMatch = cachedUA.match(/claude-cli\/([\d.]+(?:[a-zA-Z0-9-]*)?)/i)

      if (!newVersionMatch || !cachedVersionMatch) {
        // 无法解析版本号，优先使用新的
        logger.warn(`⚠️ Unable to parse Claude Code versions: new=${newUA}, cached=${cachedUA}`)
        return true
      }

      const newVersion = newVersionMatch[1]
      const cachedVersion = cachedVersionMatch[1]

      // 比较版本号 (semantic version)
      const compareResult = this.compareSemanticVersions(newVersion, cachedVersion)

      logger.debug(`🔍 Version comparison: ${newVersion} vs ${cachedVersion} = ${compareResult}`)

      return compareResult > 0 // 新版本更大则返回 true
    } catch (error) {
      logger.warn(`⚠️ Error comparing Claude Code versions, defaulting to update: ${error.message}`)
      return true // 出错时优先使用新的
    }
  }

  // 🔢 比较版本号
  // 返回：1 表示 v1 > v2，-1 表示 v1 < v2，0 表示相等
  compareSemanticVersions(version1, version2) {
    // 将版本号字符串按"."分割成数字数组
    const arr1 = version1.split('.')
    const arr2 = version2.split('.')

    // 获取两个版本号数组中的最大长度
    const maxLength = Math.max(arr1.length, arr2.length)

    // 循环遍历，逐段比较版本号
    for (let i = 0; i < maxLength; i++) {
      // 如果某个版本号的某一段不存在，则视为0
      const num1 = parseInt(arr1[i] || 0, 10)
      const num2 = parseInt(arr2[i] || 0, 10)

      if (num1 > num2) {
        return 1 // version1 大于 version2
      }
      if (num1 < num2) {
        return -1 // version1 小于 version2
      }
    }

    return 0 // 两个版本号相等
  }

  // 🧪 创建测试用的流转换器，将 Claude API SSE 格式转换为前端期望的格式
  _createTestStreamTransformer() {
    let testStartSent = false

    return (rawData) => {
      const lines = rawData.split('\n')
      const outputLines = []

      for (const line of lines) {
        if (!line.startsWith('data: ')) {
          // 保留空行用于 SSE 分隔
          if (line.trim() === '') {
            outputLines.push('')
          }
          continue
        }

        const jsonStr = line.substring(6).trim()
        if (!jsonStr || jsonStr === '[DONE]') {
          continue
        }

        try {
          const data = JSON.parse(jsonStr)

          // 发送 test_start 事件（只在第一次 message_start 时发送）
          if (data.type === 'message_start' && !testStartSent) {
            testStartSent = true
            outputLines.push(`data: ${JSON.stringify({ type: 'test_start' })}`)
            outputLines.push('')
          }

          // 转换 content_block_delta 为 content
          if (data.type === 'content_block_delta' && data.delta && data.delta.text) {
            outputLines.push(`data: ${JSON.stringify({ type: 'content', text: data.delta.text })}`)
            outputLines.push('')
          }

          // 转换 message_stop 为 test_complete
          if (data.type === 'message_stop') {
            outputLines.push(`data: ${JSON.stringify({ type: 'test_complete', success: true })}`)
            outputLines.push('')
          }

          // 处理错误事件
          if (data.type === 'error') {
            const errorMsg = data.error?.message || data.message || '未知错误'
            outputLines.push(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}`)
            outputLines.push('')
          }
        } catch {
          // 忽略解析错误
        }
      }

      return outputLines.length > 0 ? outputLines.join('\n') : null
    }
  }

  // 🔧 准备测试请求的公共逻辑（供 testAccountConnection 和 testAccountConnectionSync 共用）
  async _prepareAccountForTest(accountId) {
    // 获取账户信息
    const account = await claudeAccountService.getAccount(accountId)
    if (!account) {
      throw new Error('Account not found')
    }

    // 获取有效的访问token
    const accessToken = await claudeAccountService.getValidAccessToken(accountId)
    if (!accessToken) {
      throw new Error('Failed to get valid access token')
    }

    // 获取代理配置
    const proxyAgent = await this._getProxyAgent(accountId)

    return { account, accessToken, proxyAgent }
  }

  // 🧪 测试账号连接（供Admin API使用，直接复用 _makeClaudeStreamRequestWithUsageCapture）
  async testAccountConnection(accountId, responseStream, model = 'claude-opus-4-6') {
    const testRequestBody = createClaudeTestPayload(model, { stream: true })

    try {
      const { account, accessToken, proxyAgent } = await this._prepareAccountForTest(accountId)

      logger.info(`🧪 Testing Claude account connection: ${account.name} (${accountId})`)

      // 设置响应头
      if (!responseStream.headersSent) {
        const existingConnection = responseStream.getHeader
          ? responseStream.getHeader('Connection')
          : null
        responseStream.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: existingConnection || 'keep-alive',
          'X-Accel-Buffering': 'no'
        })
      }

      // 创建流转换器，将 Claude API 格式转换为前端测试页面期望的格式
      const streamTransformer = this._createTestStreamTransformer()

      // 直接复用现有的流式请求方法
      await this._makeClaudeStreamRequestWithUsageCapture(
        testRequestBody,
        accessToken,
        proxyAgent,
        {}, // clientHeaders - 测试不需要客户端headers
        responseStream,
        null, // usageCallback - 测试不需要统计
        accountId,
        'claude-official', // accountType
        null, // sessionHash - 测试不需要会话
        streamTransformer, // 使用转换器将 Claude API 格式转为前端期望格式
        {}, // requestOptions
        false // isDedicatedOfficialAccount
      )

      logger.info(`✅ Test request completed for account: ${account.name}`)
    } catch (error) {
      logger.error(`❌ Test account connection failed:`, error)
      // 发送错误事件给前端
      if (isStreamWritable(responseStream)) {
        try {
          const errorMsg = error.message || '测试失败'
          responseStream.write(`data: ${JSON.stringify({ type: 'error', error: errorMsg })}\n\n`)
        } catch {
          // 忽略写入错误
        }
      }
      throw error
    }
  }

  // 🧪 非流式测试账号连接（供定时任务使用）
  // 复用流式请求方法，收集结果后返回
  async testAccountConnectionSync(accountId, model = 'claude-opus-4-6') {
    const testRequestBody = createClaudeTestPayload(model, { stream: true })
    const startTime = Date.now()

    try {
      // 使用公共方法准备测试所需的账户信息、token 和代理
      const { account, accessToken, proxyAgent } = await this._prepareAccountForTest(accountId)

      logger.info(`🧪 Testing Claude account connection (sync): ${account.name} (${accountId})`)

      // 创建一个收集器来捕获流式响应
      let responseText = ''
      let capturedUsage = null
      let capturedModel = model
      let hasError = false
      let errorMessage = ''

      // 创建模拟的响应流对象
      const mockResponseStream = {
        headersSent: true, // 跳过设置响应头
        write: (data) => {
          // 解析 SSE 数据
          if (typeof data === 'string' && data.startsWith('data: ')) {
            try {
              const jsonStr = data.replace('data: ', '').trim()
              if (jsonStr && jsonStr !== '[DONE]') {
                const parsed = JSON.parse(jsonStr)
                // 提取文本内容
                if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
                  responseText += parsed.delta.text
                }
                // 提取 usage 信息
                if (parsed.type === 'message_delta' && parsed.usage) {
                  capturedUsage = parsed.usage
                }
                // 提取模型信息
                if (parsed.type === 'message_start' && parsed.message?.model) {
                  capturedModel = parsed.message.model
                }
                // 检测错误
                if (parsed.type === 'error') {
                  hasError = true
                  errorMessage = parsed.error?.message || 'Unknown error'
                }
              }
            } catch {
              // 忽略解析错误
            }
          }
          return true
        },
        end: () => {},
        on: () => {},
        once: () => {},
        emit: () => {},
        writable: true
      }

      // 复用流式请求方法
      await this._makeClaudeStreamRequestWithUsageCapture(
        testRequestBody,
        accessToken,
        proxyAgent,
        {}, // clientHeaders - 测试不需要客户端headers
        mockResponseStream,
        null, // usageCallback - 测试不需要统计
        accountId,
        'claude-official', // accountType
        null, // sessionHash - 测试不需要会话
        null, // streamTransformer - 不需要转换，直接解析原始格式
        {}, // requestOptions
        false // isDedicatedOfficialAccount
      )

      const latencyMs = Date.now() - startTime

      if (hasError) {
        logger.warn(`⚠️ Test completed with error for account: ${account.name} - ${errorMessage}`)
        return {
          success: false,
          error: errorMessage,
          latencyMs,
          timestamp: new Date().toISOString()
        }
      }

      logger.info(`✅ Test completed for account: ${account.name} (${latencyMs}ms)`)

      return {
        success: true,
        message: responseText.substring(0, 200), // 截取前200字符
        latencyMs,
        model: capturedModel,
        usage: capturedUsage,
        timestamp: new Date().toISOString()
      }
    } catch (error) {
      const latencyMs = Date.now() - startTime
      logger.error(`❌ Test account connection (sync) failed:`, error.message)

      // 提取错误详情
      let errorMessage = error.message
      if (error.response) {
        errorMessage =
          error.response.data?.error?.message || error.response.statusText || error.message
      }

      return {
        success: false,
        error: errorMessage,
        statusCode: error.response?.status,
        latencyMs,
        timestamp: new Date().toISOString()
      }
    }
  }

  // 🎯 健康检查
  async healthCheck() {
    try {
      // 健康检查只读取调度字段，避免高频 /health 请求触发账号解密或外部刷新。
      const accounts = await redis.getAllClaudeAccounts()
      const activeAccounts = accounts.filter(
        (account) =>
          (account.isActive === true || account.isActive === 'true') && account.status === 'active'
      )
      const isRateLimited = (account) =>
        account.rateLimitStatus === 'limited' || account.rateLimitStatus?.isRateLimited === true
      const isNurtureBlocked = (account) => Boolean(account.nurtureLastBlockReason)
      const schedulableAccounts = activeAccounts.filter(
        (account) => account.schedulable !== false && account.schedulable !== 'false'
      )
      const eligibleAccounts = schedulableAccounts.filter(
        (account) => !isRateLimited(account) && !isNurtureBlocked(account)
      )
      const rateLimitedAccounts = accounts.filter(isRateLimited)
      const nurtureBlockedAccounts = accounts.filter(isNurtureBlocked)
      const errorAccounts = accounts.filter((account) => account.status === 'error')

      return {
        healthy: eligibleAccounts.length > 0,
        degraded: eligibleAccounts.length > 0 && eligibleAccounts.length < 3,
        eligibleAccounts: eligibleAccounts.length,
        schedulableAccounts: schedulableAccounts.length,
        activeAccounts: activeAccounts.length,
        rateLimitedAccounts: rateLimitedAccounts.length,
        nurtureBlockedAccounts: nurtureBlockedAccounts.length,
        errorAccounts: errorAccounts.length,
        totalAccounts: accounts.length,
        timestamp: new Date().toISOString()
      }
    } catch (error) {
      logger.error('❌ Health check failed:', error)
      return {
        healthy: false,
        error: error.message,
        timestamp: new Date().toISOString()
      }
    }
  }

  // 🔄 专属账号没有候选池，保留原有同账号 403 重试；共享账号直接故障切换。
  _shouldRetryOn403(accountType, isDedicatedOfficialAccount = false) {
    return accountType === 'claude-official' && isDedicatedOfficialAccount
  }

  // 仅共享 Claude 官方账号允许账号级故障切换；专属账号仍保留明确报错语义。
  _shouldFailoverToAnotherSharedAccount(
    statusCode,
    isRateLimited,
    accountType,
    isDedicatedOfficialAccount,
    options = {}
  ) {
    const failoverAttempt = Number(options.accountFailoverAttempt || 0)
    return (
      accountType === 'claude-official' &&
      !isDedicatedOfficialAccount &&
      failoverAttempt < SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS &&
      (statusCode === 403 || (statusCode === 429 && isRateLimited))
    )
  }

  async _retryStreamWithAnotherSharedAccount({
    accountId,
    accountType,
    responseStream,
    clientHeaders,
    usageCallback,
    streamTransformer,
    requestOptions,
    isDedicatedOfficialAccount,
    onResponseStart,
    statusCode
  }) {
    if (
      responseStream.headersSent ||
      !this._shouldFailoverToAnotherSharedAccount(
        statusCode,
        statusCode === 429,
        accountType,
        isDedicatedOfficialAccount,
        requestOptions
      ) ||
      !requestOptions.originalRequestBody ||
      !requestOptions.apiKeyData
    ) {
      return false
    }

    const failoverAttempt = (requestOptions.accountFailoverAttempt || 0) + 1
    const excludeAccountIds = [
      ...new Set([...(requestOptions.excludeAccountIds || []), accountId].filter(Boolean))
    ]
    logger.warn(
      `🔄 Retrying stream request on another account after ${statusCode} from ${accountId} (failover ${failoverAttempt}/${SHARED_ACCOUNT_FAILOVER_MAX_ATTEMPTS})`
    )

    try {
      if (onResponseStart) {
        await onResponseStart()
      }
      await this.relayStreamRequestWithUsageCapture(
        requestOptions.originalRequestBody,
        requestOptions.apiKeyData,
        responseStream,
        clientHeaders,
        requestOptions.originalUsageCallback ?? usageCallback,
        streamTransformer,
        { ...requestOptions, accountFailoverAttempt: failoverAttempt, excludeAccountIds }
      )
      return true
    } catch (error) {
      if (!error?.isFailoverSelectionError) {
        throw error
      }
      logger.warn(
        `⚠️ No healthy account available for stream failover after ${statusCode} from ${accountId}: ${error.message}`
      )
      return false
    }
  }

  // 解压上游错误体。Cloudflare 偶发会在没有 Content-Encoding 时仍返回 gzip。
  _decodeUpstreamBody(rawBuffer, contentEncoding) {
    const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || '')
    if (buffer.length === 0) {
      return ''
    }
    const encoding = String(contentEncoding || '').toLowerCase()
    const looksGzip = buffer[0] === 0x1f && buffer[1] === 0x8b
    try {
      if (encoding === 'gzip' || (!encoding && looksGzip)) {
        return zlib.gunzipSync(buffer).toString('utf8')
      }
      if (encoding === 'deflate') {
        return zlib.inflateSync(buffer).toString('utf8')
      }
    } catch (error) {
      logger.error('❌ Failed to decompress upstream error body:', error.message)
    }
    return buffer.toString('utf8')
  }

  _extractUpstreamErrorMessage(rawBody, fallbackMessage) {
    if (typeof rawBody !== 'string' || !rawBody.trim()) {
      return fallbackMessage
    }
    try {
      const parsedError = JSON.parse(rawBody)
      if (parsedError?.error?.message) {
        return parsedError.error.message
      }
      if (parsedError?.message) {
        return parsedError.message
      }
      return fallbackMessage
    } catch {
      return fallbackMessage
    }
  }

  // ⏱️ 等待指定毫秒数
  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

module.exports = new ClaudeRelayService()
