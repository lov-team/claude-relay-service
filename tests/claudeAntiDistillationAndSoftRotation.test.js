const mockKvStore = new Map()
const mockListStore = new Map()
const mockClaudeAccounts = []

const mockRedisClient = {
  get: jest.fn(async (key) => {
    const entry = mockKvStore.get(key)
    if (!entry) {
      return null
    }
    if (entry.expiresAtMs && entry.expiresAtMs <= Date.now()) {
      mockKvStore.delete(key)
      return null
    }
    return entry.value
  }),
  setex: jest.fn(async (key, ttlSeconds, value) => {
    mockKvStore.set(key, {
      value,
      ttlSeconds,
      expiresAtMs: Date.now() + ttlSeconds * 1000
    })
    return 'OK'
  }),
  set: jest.fn(async (key, value, mode, ttlSeconds) => {
    mockKvStore.set(key, {
      value,
      ttlSeconds: mode === 'EX' ? ttlSeconds : null,
      expiresAtMs: mode === 'EX' && ttlSeconds ? Date.now() + ttlSeconds * 1000 : null
    })
    return 'OK'
  }),
  del: jest.fn(async (key) => {
    mockKvStore.delete(key)
    mockListStore.delete(key)
    return 1
  }),
  ttl: jest.fn(async (key) => {
    const entry = mockKvStore.get(key)
    if (!entry) {
      return -2
    }
    if (!entry.expiresAtMs) {
      return -1
    }
    const rem = Math.ceil((entry.expiresAtMs - Date.now()) / 1000)
    if (rem <= 0) {
      mockKvStore.delete(key)
      return -2
    }
    return rem
  }),
  expire: jest.fn(async () => 1),
  lpush: jest.fn(async (key, value) => {
    const list = mockListStore.get(key) || []
    list.unshift(value)
    mockListStore.set(key, list)
    return list.length
  }),
  ltrim: jest.fn(async (key, start, stop) => {
    const list = mockListStore.get(key) || []
    mockListStore.set(key, list.slice(start, stop + 1))
    return 'OK'
  }),
  lrange: jest.fn(async (key, start, stop) => {
    const list = mockListStore.get(key) || []
    return list.slice(start, stop + 1)
  })
}

let mockActiveClientSafe = mockRedisClient

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  api: jest.fn()
}))

jest.mock('../src/models/redis', () => ({
  client: mockRedisClient,
  getClient: jest.fn(() => mockActiveClientSafe),
  getClientSafe: jest.fn(() => mockActiveClientSafe),
  getClaudeAccount: jest.fn(async (id) => mockClaudeAccounts.find((a) => a.id === id) || null),
  getAllClaudeAccounts: jest.fn(async () => [...mockClaudeAccounts]),
  getConsoleAccountConcurrency: jest.fn(async () => 0)
}))

jest.mock('../src/utils/upstreamErrorHelper', () => ({
  isTempUnavailable: jest.fn(async () => false),
  getTempUnavailableInfo: jest.fn(async () => null)
}))

jest.mock('../src/services/account/claudeAccountService', () => ({
  isAccountRateLimited: jest.fn(async () => false),
  isAccountModelRateLimited: jest.fn(async () => false),
  clearExpiredModelRateLimit: jest.fn(async () => undefined),
  getAccountModelRateLimitInfo: jest.fn(async () => null),
  isAccountOpusRateLimited: jest.fn(async () => false),
  clearExpiredOpusRateLimit: jest.fn(async () => undefined),
  isAccountOverloaded: jest.fn(async () => false),
  getAccountRateLimitInfo: jest.fn(async () => null)
}))

jest.mock('../src/services/account/claudeConsoleAccountService', () => ({
  getAccount: jest.fn(async () => null),
  getAllAccounts: jest.fn(async () => [])
}))

jest.mock('../src/services/account/bedrockAccountService', () => ({
  getAccount: jest.fn(async () => ({ success: false })),
  getAllAccounts: jest.fn(async () => ({ success: true, data: [] }))
}))

jest.mock('../src/services/account/ccrAccountService', () => ({
  getAccount: jest.fn(async () => null),
  getAllAccounts: jest.fn(async () => [])
}))

jest.mock('../src/services/accountGroupService', () => ({
  getGroup: jest.fn(),
  getGroupMembers: jest.fn()
}))

jest.mock('../src/services/account/claudeAccountNurtureService', () => ({
  evaluate: jest.fn(async () => ({ blocked: false, reason: null })),
  recordBlocked: jest.fn(async () => undefined),
  isNurtureSchedulerError: jest.fn(() => false),
  createAllNurtureLimitedError: jest.fn(),
  createDedicatedNurtureLimitedError: jest.fn()
}))

const mockNurtureConfig = {
  enabled: true,
  antiDistillation: {
    enabled: true,
    windowSize: 20,
    zeroCacheThreshold: 18,
    pauseMinutes: 15
  },
  switchAtUsagePercent: null
}

jest.mock('../src/services/accountNurtureConfigService', () => ({
  getConfig: jest.fn(async () => mockNurtureConfig)
}))

const claudeAntiDistillationService = require('../src/services/claudeAntiDistillationService')
const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const accountGroupService = require('../src/services/accountGroupService')
const {
  DEFAULT_ANTI_DISTILLATION_CONFIG,
  normalizeAccountNurtureConfig
} = require('../src/utils/accountNurtureDefaults')

const makeAccount = (id, overrides = {}) => ({
  id,
  name: `Account-${id}`,
  isActive: 'true',
  status: 'active',
  accountType: 'shared',
  schedulable: 'true',
  priority: '50',
  lastUsedAt: '2026-07-01T00:00:00.000Z',
  ...overrides
})

describe('Claude account anti-distillation protection and headroom-aware soft rotation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockKvStore.clear()
    mockListStore.clear()
    mockClaudeAccounts.length = 0
    mockActiveClientSafe = mockRedisClient
    mockNurtureConfig.antiDistillation = { ...DEFAULT_ANTI_DISTILLATION_CONFIG }
    mockNurtureConfig.switchAtUsagePercent = null
    if (typeof unifiedClaudeScheduler.recentTransient403Until?.clear === 'function') {
      unifiedClaudeScheduler.recentTransient403Until.clear()
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('claudeAntiDistillationService and config normalization', () => {
    test('normalizes antiDistillation and switchAtUsagePercent in accountNurtureDefaults', () => {
      const normalized = normalizeAccountNurtureConfig({
        antiDistillation: {
          enabled: 'true',
          windowSize: 10,
          zeroCacheThreshold: 9,
          pauseMinutes: 20
        },
        switchAtUsagePercent: 75
      })

      expect(normalized.antiDistillation).toEqual({
        enabled: true,
        windowSize: 10,
        zeroCacheThreshold: 9,
        pauseMinutes: 20
      })
      expect(normalized.switchAtUsagePercent).toBe(75)
    })

    test('enforces streamOnly and anti-distillation pause ONLY when isStream === false && !isCountTokens', async () => {
      const streamOnlyAcct = makeAccount('acct-stream-only', { streamOnly: 'true' })

      // Backward compatibility: isStream undefined or true must always remain eligible
      await expect(
        claudeAntiDistillationService.checkAccountEligibility({
          account: streamOnlyAcct,
          apiKeyId: 'key-1',
          model: 'claude-sonnet-4-5'
        })
      ).resolves.toEqual({ eligible: true })

      await expect(
        claudeAntiDistillationService.checkAccountEligibility({
          account: streamOnlyAcct,
          apiKeyId: 'key-1',
          model: 'claude-sonnet-4-5',
          isStream: true
        })
      ).resolves.toEqual({ eligible: true })

      // count_tokens non-stream must also remain eligible
      await expect(
        claudeAntiDistillationService.checkAccountEligibility({
          account: streamOnlyAcct,
          apiKeyId: 'key-1',
          model: 'claude-sonnet-4-5',
          isStream: false,
          isCountTokens: true
        })
      ).resolves.toEqual({ eligible: true })

      // Non-stream messages request is blocked on streamOnly account
      await expect(
        claudeAntiDistillationService.checkAccountEligibility({
          account: streamOnlyAcct,
          apiKeyId: 'key-1',
          model: 'claude-sonnet-4-5',
          isStream: false,
          isCountTokens: false
        })
      ).resolves.toEqual({
        eligible: false,
        reason: 'stream_only',
        recoverableUntilMs: null
      })
    })

    test('pauses non-stream routing for 15m after 18/20 zero-cache responses without extending an active pause', async () => {
      const acct = makeAccount('acct-distill')
      const apiKeyData = { id: 'key-distill' }

      // 2 cache-hit samples + 17 zero-cache samples = 19 total (< 20 windowSize) -> not paused
      for (let i = 0; i < 2; i += 1) {
        const res = await claudeAntiDistillationService.observeNonStreamUsage({
          apiKeyData,
          account: acct,
          accountId: acct.id,
          accountType: 'claude-official',
          model: 'claude-opus-4-6',
          isStream: false,
          isCountTokens: false,
          usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 30 }
        })
        expect(res.paused).toBe(false)
      }

      for (let i = 0; i < 17; i += 1) {
        const res = await claudeAntiDistillationService.observeNonStreamUsage({
          apiKeyData,
          account: acct,
          accountId: acct.id,
          accountType: 'claude-official',
          model: 'claude-opus-4-6',
          isStream: false,
          isCountTokens: false,
          usage: { input_tokens: 400, cache_read_input_tokens: 0, output_tokens: 50 }
        })
        expect(res.paused).toBe(false)
      }

      // 20th sample is zero-cache -> 18/20 zero-cache -> triggers 15m (900s) pause!
      const triggerRes = await claudeAntiDistillationService.observeNonStreamUsage({
        apiKeyData,
        account: acct,
        accountId: acct.id,
        accountType: 'claude-official',
        model: 'claude-opus-4-6',
        isStream: false,
        isCountTokens: false,
        usage: { input_tokens: 400, cache_read_input_tokens: 0, output_tokens: 50 }
      })
      expect(triggerRes).toMatchObject({
        observed: true,
        paused: true,
        newlyPaused: true,
        zeroCacheCount: 18,
        sampleCount: 20,
        pauseSeconds: 900
      })

      const setexCallsAfterTrigger = mockRedisClient.setex.mock.calls.length

      // Another zero-cache sample while pause is active must NOT overwrite/extend pauseKey
      const repeatRes = await claudeAntiDistillationService.observeNonStreamUsage({
        apiKeyData,
        account: acct,
        accountId: acct.id,
        accountType: 'claude-official',
        model: 'claude-opus-4-6',
        isStream: false,
        isCountTokens: false,
        usage: { input_tokens: 400, cache_read_input_tokens: 0, output_tokens: 50 }
      })
      expect(repeatRes).toMatchObject({
        observed: true,
        paused: true,
        newlyPaused: false
      })
      expect(mockRedisClient.setex.mock.calls.length).toBe(setexCallsAfterTrigger)

      // Account is now ineligible for non-stream on that apiKey + model, but STILL eligible for stream!
      const nonStreamElig = await claudeAntiDistillationService.checkAccountEligibility({
        account: acct,
        apiKeyId: 'key-distill',
        model: 'claude-opus-4-6',
        isStream: false
      })
      expect(nonStreamElig.eligible).toBe(false)
      expect(nonStreamElig.reason).toBe('anti_distillation_paused')
      expect(nonStreamElig.recoverableUntilMs).toBeGreaterThan(Date.now())

      const streamElig = await claudeAntiDistillationService.checkAccountEligibility({
        account: acct,
        apiKeyId: 'key-distill',
        model: 'claude-opus-4-6',
        isStream: true
      })
      expect(streamElig).toEqual({ eligible: true })
    })
  })

  describe('UnifiedClaudeScheduler anti-distillation integration', () => {
    test('skips streamOnly and anti-distillation-paused accounts for non-stream, breaks sticky session, and throws retryable 429 CLAUDE_ALL_RATE_LIMITED when entire pool is paused', async () => {
      const pausedAcct = makeAccount('acct-paused', {
        lastUsedAt: '2026-07-01T00:00:01.000Z'
      })
      const streamOnlyAcct = makeAccount('acct-stream', {
        streamOnly: 'true',
        lastUsedAt: '2026-07-01T00:00:02.000Z'
      })
      const healthyAcct = makeAccount('acct-healthy', {
        lastUsedAt: '2026-07-01T00:00:03.000Z'
      })
      mockClaudeAccounts.push(pausedAcct, streamOnlyAcct, healthyAcct)

      const pauseKey = claudeAntiDistillationService.buildPauseKey(
        'key-sched',
        'acct-paused',
        'claude-sonnet-4-5'
      )
      await mockRedisClient.setex(
        pauseKey,
        600,
        JSON.stringify({
          reason: 'anti_distillation_zero_cache_burst',
          expiresAt: new Date(Date.now() + 600 * 1000).toISOString()
        })
      )

      // Seed sticky session pointing to paused account; non-stream request must evict it and rotate to healthyAcct
      await mockRedisClient.setex(
        'unified_claude_session_mapping:sess-1',
        3600,
        JSON.stringify({ accountId: 'acct-paused', accountType: 'claude-official' })
      )

      const selected = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-sched', name: 'Key Sched' },
        'sess-1',
        'claude-sonnet-4-5',
        null,
        '',
        { isStream: false }
      )
      expect(selected).toEqual({
        accountId: 'acct-healthy',
        accountType: 'claude-official'
      })

      // Stream request CAN still use acct-paused or acct-stream
      const streamSelected = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-sched', name: 'Key Sched' },
        null,
        'claude-sonnet-4-5',
        null,
        '',
        { isStream: true }
      )
      expect(streamSelected.accountId).toBe('acct-paused')

      // Now pause healthyAcct too -> full-pool non-stream pause returns retryable 429 CLAUDE_ALL_RATE_LIMITED (never 403/500!)
      const healthyPauseKey = claudeAntiDistillationService.buildPauseKey(
        'key-sched',
        'acct-healthy',
        'claude-sonnet-4-5'
      )
      await mockRedisClient.setex(
        healthyPauseKey,
        120,
        JSON.stringify({
          reason: 'anti_distillation_zero_cache_burst',
          expiresAt: new Date(Date.now() + 120 * 1000).toISOString()
        })
      )

      await expect(
        unifiedClaudeScheduler.selectAccountForApiKey(
          { id: 'key-sched', name: 'Key Sched' },
          null,
          'claude-sonnet-4-5',
          null,
          '',
          { isStream: false }
        )
      ).rejects.toMatchObject({
        code: 'CLAUDE_ALL_RATE_LIMITED',
        statusCode: 429
      })
    })

    test('enforces anti-distillation pause in group scheduling and returns retryable 429 when all group members are paused', async () => {
      const memberA = makeAccount('grp-a')
      mockClaudeAccounts.push(memberA)
      accountGroupService.getGroup.mockResolvedValue({
        id: 'g1',
        name: 'Group 1',
        platform: 'claude'
      })
      accountGroupService.getGroupMembers.mockResolvedValue(['grp-a'])

      const pauseKey = claudeAntiDistillationService.buildPauseKey(
        'key-grp',
        'grp-a',
        'claude-sonnet-4-5'
      )
      await mockRedisClient.setex(
        pauseKey,
        300,
        JSON.stringify({
          expiresAt: new Date(Date.now() + 300 * 1000).toISOString()
        })
      )

      await expect(
        unifiedClaudeScheduler.selectAccountForApiKey(
          { id: 'key-grp', name: 'Group Key', claudeAccountId: 'group:g1' },
          null,
          'claude-sonnet-4-5',
          null,
          '',
          { isStream: false }
        )
      ).rejects.toMatchObject({
        code: 'CLAUDE_ALL_RATE_LIMITED',
        statusCode: 429
      })
    })
  })

  describe('Headroom-aware soft rotation (switchAtUsagePercent and >=5pp tie-break)', () => {
    test('filters out candidates at or above switchAtUsagePercent while falling back if all candidates exceed threshold', async () => {
      const hotAccount = makeAccount('acct-hot', {
        priority: '10', // higher priority (lower number), but over switchAtUsagePercent!
        switchAtUsagePercent: '70',
        claudeUsage: JSON.stringify({
          fiveHour: { utilization: 74 },
          sevenDay: { utilization: 40 }
        })
      })
      const coolAccount = makeAccount('acct-cool', {
        priority: '50',
        switchAtUsagePercent: '70',
        claudeUsage: {
          fiveHour: { utilization: 32 },
          sevenDay: { utilization: 48 }
        }
      })
      mockClaudeAccounts.push(hotAccount, coolAccount)

      const firstChoice = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-soft', name: 'Soft Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(firstChoice.accountId).toBe('acct-cool')

      // If ALL candidates exceed switchAtUsagePercent, keep all candidates as fallback
      mockClaudeAccounts.length = 0
      mockClaudeAccounts.push(
        makeAccount('acct-over-1', {
          priority: '50',
          switchAtUsagePercent: 60,
          lastUsedAt: '2026-07-01T00:05:00.000Z',
          claudeUsage: { fiveHour: { utilization: 82 }, sevenDay: { utilization: 50 } }
        }),
        makeAccount('acct-over-2', {
          priority: '50',
          switchAtUsagePercent: 60,
          lastUsedAt: '2026-07-01T00:10:00.000Z',
          claudeUsage: { fiveHour: { utilization: 68 }, sevenDay: { utilization: 65 } }
        })
      )

      const fallbackChoice = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-soft', name: 'Soft Key' },
        null,
        'claude-sonnet-4-5'
      )
      // Both exceed 60%, so fallback keeps both and >=5pp headroom tie-break picks 68% over 82%!
      expect(fallbackChoice.accountId).toBe('acct-over-2')
    })

    test('for equal priority, prefers >=5pp lower utilization and preserves lastUsedAt LRU when diff is <5pp', async () => {
      // Case 1: utilization differs by 3pp (< 5pp) -> older lastUsedAt wins
      mockClaudeAccounts.push(
        makeAccount('acct-older-lru', {
          priority: '50',
          lastUsedAt: '2026-07-01T01:00:00.000Z',
          claudeUsage: { fiveHour: { utilization: 44 }, sevenDay: { utilization: 20 } }
        }),
        makeAccount('acct-newer-lru', {
          priority: '50',
          lastUsedAt: '2026-07-01T02:00:00.000Z',
          claudeUsage: { fiveHour: { utilization: 41 }, sevenDay: { utilization: 20 } }
        })
      )

      const lruWinner = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-tie', name: 'Tie Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(lruWinner.accountId).toBe('acct-older-lru')

      // Case 2: utilization differs by 15pp (>= 5pp) -> lower utilization wins despite newer lastUsedAt
      mockClaudeAccounts.length = 0
      mockClaudeAccounts.push(
        makeAccount('acct-busy-older', {
          priority: '50',
          lastUsedAt: '2026-07-01T01:00:00.000Z',
          claudeUsage: { fiveHour: { utilization: 25 }, sevenDay: { utilization: 60 } }
        }),
        makeAccount('acct-idle-newer', {
          priority: '50',
          lastUsedAt: '2026-07-01T02:00:00.000Z',
          claudeUsage: { fiveHour: { utilization: 20 }, sevenDay: { utilization: 35 } }
        })
      )

      const headroomWinner = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-tie', name: 'Tie Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(headroomWinner.accountId).toBe('acct-idle-newer')
    })
  })

  describe('Transient non-ban 403 soft deprioritization (15s window)', () => {
    test('exports 15s constant and moves 3 higher-ranked transient-403 accounts behind a 4th healthy account when numericCount < 2 in global and group pools', async () => {
      expect(unifiedClaudeScheduler.TRANSIENT_403_SOFT_DEPRIORITIZE_MS).toBe(15 * 1000)

      mockClaudeAccounts.push(
        makeAccount('acct-p10', { priority: '10' }),
        makeAccount('acct-p20', { priority: '20' }),
        makeAccount('acct-p30', { priority: '30' }),
        makeAccount('acct-p50', { priority: '50' })
      )

      const baseline = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-pool', name: 'Pool Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(baseline.accountId).toBe('acct-p10')

      unifiedClaudeScheduler.markRecentTransient403('acct-p10')
      unifiedClaudeScheduler.markRecentTransient403('acct-p20')
      unifiedClaudeScheduler.markRecentTransient403('acct-p30')

      const globalHealthyFirst = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-pool', name: 'Pool Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(globalHealthyFirst.accountId).toBe('acct-p50')

      accountGroupService.getGroup.mockResolvedValue({
        id: 'g-403',
        name: 'Group 403',
        platform: 'claude'
      })
      accountGroupService.getGroupMembers.mockResolvedValue([
        'acct-p10',
        'acct-p20',
        'acct-p30',
        'acct-p50'
      ])

      const groupHealthyFirst = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-grp', name: 'Group Key', claudeAccountId: 'group:g-403' },
        null,
        'claude-sonnet-4-5'
      )
      expect(groupHealthyFirst.accountId).toBe('acct-p50')

      unifiedClaudeScheduler.markRecentTransient403('acct-p50')
      const allMarkedFallback = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-pool', name: 'Pool Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(allMarkedFallback.accountId).toBe('acct-p10')
    })

    test('deprioritizes transient-403 account during headroom tie-breaking and restores front priority after 15s expiry or clearRecentTransient403', async () => {
      const baseNowMs = Date.parse('2026-07-02T00:00:00.000Z')
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNowMs)

      mockClaudeAccounts.push(
        makeAccount('acct-cool', {
          priority: '50',
          lastUsedAt: '2026-07-01T02:00:00.000Z',
          claudeUsage: {
            updatedAt: '2026-07-01T23:55:00.000Z',
            fiveHour: { utilization: 15 },
            sevenDay: { utilization: 20 }
          }
        }),
        makeAccount('acct-warm', {
          priority: '50',
          lastUsedAt: '2026-07-01T01:00:00.000Z',
          claudeUsage: {
            updatedAt: '2026-07-01T23:55:00.000Z',
            fiveHour: { utilization: 45 },
            sevenDay: { utilization: 30 }
          }
        })
      )

      const beforeMark = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-headroom', name: 'Headroom Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(beforeMark.accountId).toBe('acct-cool')

      unifiedClaudeScheduler.markRecentTransient403('acct-cool')

      nowSpy.mockReturnValue(baseNowMs + 14 * 1000 + 999)
      expect(unifiedClaudeScheduler.hasRecentTransient403('acct-cool')).toBe(true)
      const duringWindow = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-headroom', name: 'Headroom Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(duringWindow.accountId).toBe('acct-warm')

      nowSpy.mockReturnValue(baseNowMs + 15 * 1000)
      expect(unifiedClaudeScheduler.hasRecentTransient403('acct-cool')).toBe(false)
      const afterExpiry = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-headroom', name: 'Headroom Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(afterExpiry.accountId).toBe('acct-cool')

      unifiedClaudeScheduler.markRecentTransient403('acct-cool')
      nowSpy.mockReturnValue(baseNowMs + 16 * 1000)
      const remarked = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-headroom', name: 'Headroom Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(remarked.accountId).toBe('acct-warm')

      unifiedClaudeScheduler.clearRecentTransient403('acct-cool')
      expect(unifiedClaudeScheduler.hasRecentTransient403('acct-cool')).toBe(false)
      const afterClear = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-403-headroom', name: 'Headroom Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(afterClear.accountId).toBe('acct-cool')
    })

    test('keeps sole eligible account selectable in 1-account global and group pools and ignores invalid mark/clear inputs', async () => {
      mockClaudeAccounts.push(makeAccount('acct-sole', { priority: '50' }))

      unifiedClaudeScheduler.markRecentTransient403('acct-sole')
      expect(unifiedClaudeScheduler.hasRecentTransient403('acct-sole')).toBe(true)

      const globalSole = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-sole', name: 'Sole Key' },
        null,
        'claude-sonnet-4-5'
      )
      expect(globalSole).toEqual({
        accountId: 'acct-sole',
        accountType: 'claude-official'
      })

      accountGroupService.getGroup.mockResolvedValue({
        id: 'g-sole',
        name: 'Sole Group',
        platform: 'claude'
      })
      accountGroupService.getGroupMembers.mockResolvedValue(['acct-sole'])

      const groupSole = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-sole-grp', name: 'Sole Group Key', claudeAccountId: 'group:g-sole' },
        null,
        'claude-sonnet-4-5'
      )
      expect(groupSole).toEqual({
        accountId: 'acct-sole',
        accountType: 'claude-official'
      })

      unifiedClaudeScheduler.markRecentTransient403('')
      unifiedClaudeScheduler.markRecentTransient403(null)
      unifiedClaudeScheduler.markRecentTransient403('acct-bad-ttl', 0)
      unifiedClaudeScheduler.markRecentTransient403('acct-bad-ttl', -1000)
      expect(unifiedClaudeScheduler.hasRecentTransient403('acct-bad-ttl')).toBe(false)
      expect(() => unifiedClaudeScheduler.clearRecentTransient403(null)).not.toThrow()
    })

    test('deprioritizes transient-403 accounts before soft platform matching and switchAtUsagePercent filtering in global and group pools', async () => {
      mockNurtureConfig.switchAtUsagePercent = 80
      mockClaudeAccounts.push(
        makeAccount('acct-mac-low-403', {
          priority: '50',
          userAgentPlatform: 'mac',
          claudeUsage: {
            updatedAt: new Date().toISOString(),
            fiveHour: { utilization: 20 },
            sevenDay: { utilization: 20 }
          }
        }),
        makeAccount('acct-linux-high-healthy', {
          priority: '50',
          userAgentPlatform: 'linux',
          claudeUsage: {
            updatedAt: new Date().toISOString(),
            fiveHour: { utilization: 85 },
            sevenDay: { utilization: 30 }
          }
        })
      )

      const macHeaders = {
        'user-agent': 'claude-cli/2.1.76 (external, cli)',
        'x-stainless-os': 'MacOS'
      }

      const initialPick = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-soft-filter', name: 'Soft Filter Key' },
        null,
        'claude-sonnet-4-5',
        null,
        macHeaders
      )
      expect(initialPick.accountId).toBe('acct-mac-low-403')

      unifiedClaudeScheduler.markRecentTransient403('acct-mac-low-403')

      const globalFallback = await unifiedClaudeScheduler.selectAccountForApiKey(
        { id: 'key-soft-filter', name: 'Soft Filter Key' },
        null,
        'claude-sonnet-4-5',
        null,
        macHeaders
      )
      expect(globalFallback.accountId).toBe('acct-linux-high-healthy')

      accountGroupService.getGroup.mockResolvedValue({
        id: 'g-soft-filter',
        name: 'Soft Filter Group',
        platform: 'claude'
      })
      accountGroupService.getGroupMembers.mockResolvedValue([
        'acct-mac-low-403',
        'acct-linux-high-healthy'
      ])

      const groupFallback = await unifiedClaudeScheduler.selectAccountForApiKey(
        {
          id: 'key-soft-filter-grp',
          name: 'Soft Filter Group Key',
          claudeAccountId: 'group:g-soft-filter'
        },
        null,
        'claude-sonnet-4-5',
        null,
        macHeaders
      )
      expect(groupFallback.accountId).toBe('acct-linux-high-healthy')
    })
  })
})
