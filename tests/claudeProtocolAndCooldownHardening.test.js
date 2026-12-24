const mockAccountStore = new Map()
const mockRedisClient = {
  ttl: jest.fn(),
  setex: jest.fn(async () => 'OK'),
  del: jest.fn(async () => 1),
  get: jest.fn(async () => null),
  hgetall: jest.fn(async () => ({})),
  hdel: jest.fn(async () => 1),
  pipeline: jest.fn(() => ({
    lpush: jest.fn().mockReturnThis(),
    ltrim: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([])
  }))
}

let mockActiveClientSafe = mockRedisClient

jest.mock('../src/models/redis', () => ({
  client: mockRedisClient,
  getClient: jest.fn(() => mockActiveClientSafe),
  getClientSafe: jest.fn(() => mockActiveClientSafe),
  getClaudeAccount: jest.fn(async (id) => mockAccountStore.get(id) || {}),
  setClaudeAccount: jest.fn(async (id, data) => {
    mockAccountStore.set(id, { ...data })
  }),
  deleteSessionAccountMapping: jest.fn(async () => 1)
}))

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn(),
  api: jest.fn(),
  authDetail: jest.fn()
}))

jest.mock('../src/utils/webhookNotifier', () => ({
  sendAccountAnomalyNotification: jest.fn(async () => undefined)
}))

const {
  normalizeClaudeModelId,
  rejectsTemperature,
  isClaude55SignedThinkingModel,
  shouldStripFineGrainedToolStreamingBeta
} = require('../src/utils/claudeRequestCompat')
const openaiToClaude = require('../src/services/openaiToClaude')
const metadataUserIdHelper = require('../src/utils/metadataUserIdHelper')
const sessionHelper = require('../src/utils/sessionHelper')
const upstreamErrorHelper = require('../src/utils/upstreamErrorHelper')

let claudeRelayService
let claudeAccountService

beforeAll(() => {
  const realSetInterval = global.setInterval
  global.setInterval = (fn, ms, ...args) => {
    const timer = realSetInterval(fn, ms, ...args)
    timer?.unref?.()
    return timer
  }
  claudeAccountService = require('../src/services/account/claudeAccountService')
  claudeRelayService = require('../src/services/relay/claudeRelayService')
  global.setInterval = realSetInterval
})

describe('Claude 5.6 protocol compatibility, OpenAI hardening, and monotonic cooldowns', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockActiveClientSafe = mockRedisClient
    mockRedisClient.ttl.mockResolvedValue(-2)
    mockRedisClient.hgetall.mockResolvedValue({})
    mockAccountStore.clear()
  })

  describe('Claude 5.6 model compatibility and 20260801 toolset beta stripping', () => {
    test('normalizes 5.6 dot aliases, strips temperature on opus-5-6, and adapts thinking on opus/sonnet 5.6', () => {
      expect(normalizeClaudeModelId('claude-opus-5.6')).toBe('claude-opus-5-6')
      expect(normalizeClaudeModelId('claude-sonnet-5.6')).toBe('claude-sonnet-5-6')
      expect(rejectsTemperature('claude-opus-5.6')).toBe(true)
      expect(rejectsTemperature('claude-opus-5-6-20260801')).toBe(true)
      expect(rejectsTemperature('claude-sonnet-5.6')).toBe(false)
      expect(isClaude55SignedThinkingModel('claude-opus-5.6')).toBe(true)
      expect(isClaude55SignedThinkingModel('claude-sonnet-5.6')).toBe(true)

      const opusProcessed = claudeRelayService._processRequestBody(
        {
          model: 'claude-opus-5.6',
          temperature: 0.7,
          thinking: { type: 'enabled', budget_tokens: 4096 },
          messages: [{ role: 'user', content: 'hello' }]
        },
        null,
        true
      )
      expect(opusProcessed.temperature).toBeUndefined()
      expect(opusProcessed.thinking).toEqual({ type: 'adaptive' })

      const sonnetProcessed = claudeRelayService._processRequestBody(
        {
          model: 'claude-sonnet-5-6',
          temperature: 0.4,
          thinking: { type: 'enabled', budget_tokens: 2048 },
          messages: [{ role: 'user', content: 'hello' }]
        },
        null,
        true
      )
      expect(sonnetProcessed.temperature).toBe(0.4)
      expect(sonnetProcessed.thinking).toEqual({ type: 'adaptive' })
    })

    test('strips fine-grained-tool-streaming-2025-05-14 when 5.5/5.6 models use 20260801 computer or browser toolsets', () => {
      const computerPayload = {
        model: 'claude-opus-5-6',
        tools: [{ type: 'computer_toolset_20260801', name: 'computer' }]
      }
      const browserPayload = {
        model: 'claude-sonnet-5.6',
        tools: [{ type: 'browser_toolset_20260801', name: 'browser' }]
      }

      expect(shouldStripFineGrainedToolStreamingBeta('claude-opus-5-6', computerPayload)).toBe(true)
      expect(shouldStripFineGrainedToolStreamingBeta('claude-sonnet-5.6', browserPayload)).toBe(
        true
      )
      expect(
        shouldStripFineGrainedToolStreamingBeta('claude-sonnet-5-5', {
          tools: [{ type: 'computer_toolset_20260801' }]
        })
      ).toBe(true)
      expect(
        shouldStripFineGrainedToolStreamingBeta('claude-haiku-5-5', {
          tools: [{ type: 'browser_toolset_20260801' }]
        })
      ).toBe(true)
      expect(
        shouldStripFineGrainedToolStreamingBeta('claude-opus-4-7', {
          tools: [{ type: 'computer_toolset_20260801' }]
        })
      ).toBe(false)

      const betaHeader = claudeRelayService._getBetaHeader(
        'claude-opus-5-6',
        'oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14,computer-use-2025-01-24',
        computerPayload
      )
      expect(betaHeader).not.toContain('fine-grained-tool-streaming-2025-05-14')
      expect(betaHeader).toContain('computer-use-2025-01-24')

      const normalBetaHeader = claudeRelayService._getBetaHeader('claude-opus-5-6', null, {
        model: 'claude-opus-5-6',
        tools: [{ name: 'bash', input_schema: { type: 'object' } }]
      })
      expect(normalBetaHeader).toContain('fine-grained-tool-streaming-2025-05-14')
    })

    test('preserves the last system cache_control breakpoint (including 1h TTL) on non-CC system-to-messages migration', () => {
      const body = {
        model: 'claude-sonnet-4-5',
        system: [
          {
            type: 'text',
            text: 'First system block',
            cache_control: { type: 'ephemeral', ttl: '5m' }
          },
          {
            type: 'text',
            text: 'Large long-lived instruction block',
            cache_control: { type: 'ephemeral', ttl: '1h' }
          }
        ],
        messages: [{ role: 'user', content: 'Summarize this.' }]
      }

      const processed = claudeRelayService._processRequestBody(body, null, false)

      expect(processed.messages[0].role).toBe('user')
      expect(processed.messages[0].content[0].text).toContain('First system block')
      expect(processed.messages[0].content[0].text).toContain('Large long-lived instruction block')
      expect(processed.messages[0].content[0].cache_control).toEqual({
        type: 'ephemeral',
        ttl: '1h'
      })
      expect(claudeRelayService._getBetaHeader('claude-sonnet-4-5', null, processed)).toContain(
        'extended-cache-ttl-2025-04-11'
      )
    })
  })

  describe('OpenAI-to-Claude reasoning stripping and deterministic session metadata', () => {
    test('drops reasoning/reasoning_content and strips leading <thinking> prefix on assistant turns without producing empty content', () => {
      const converted = openaiToClaude.convertRequest({
        model: 'claude-sonnet-4-5',
        messages: [
          {
            role: 'user',
            content: '<thinking>user literal text</thinking>Explain closures.'
          },
          {
            role: 'assistant',
            reasoning_content: 'internal chain of thought',
            reasoning: 'duplicate chain of thought',
            content: '<thinking>\nhidden thought\n</thinking>\n\nClosures capture lexical scope.'
          },
          {
            role: 'user',
            content: 'And async?'
          },
          {
            role: 'assistant',
            reasoning_content: 'only reasoning returned',
            content: '<thinking>pure thinking block</thinking>'
          }
        ]
      })

      expect(converted.messages).toEqual([
        {
          role: 'user',
          content: '<thinking>user literal text</thinking>Explain closures.'
        },
        {
          role: 'assistant',
          content: 'Closures capture lexical scope.'
        },
        {
          role: 'user',
          content: 'And async?'
        },
        {
          role: 'assistant',
          content: '...'
        }
      ])
      expect(JSON.stringify(converted)).not.toContain('internal chain of thought')
      expect(JSON.stringify(converted)).not.toContain('hidden thought')
    })

    test('derives deterministic metadata.user_id from session headers or openaiRequest.user', () => {
      const reqA1 = openaiToClaude.convertRequest(
        {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }]
        },
        { clientHeaders: { 'X-Session-Id': 'sess-alpha' } }
      )
      const reqA2 = openaiToClaude.convertRequest(
        {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'follow-up' }]
        },
        { clientHeaders: { 'x-session-id': 'sess-alpha' } }
      )
      const reqB = openaiToClaude.convertRequest({
        model: 'claude-sonnet-4-5',
        user: 'user-bravo',
        messages: [{ role: 'user', content: 'hi' }]
      })

      expect(reqA1.metadata?.user_id).toBeTruthy()
      expect(reqA1.metadata.user_id).toBe(reqA2.metadata.user_id)
      expect(reqA1.metadata.user_id).not.toBe(reqB.metadata?.user_id)

      const parsedA = metadataUserIdHelper.parse(reqA1.metadata.user_id)
      expect(parsedA).toBeTruthy()
      expect(parsedA.deviceId).toMatch(/^[0-9a-f]{64}$/)
      expect(parsedA.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )

      expect(sessionHelper.generateSessionHash(reqA1)).toBe(parsedA.sessionId)
      expect(sessionHelper.generateSessionHash(reqA1)).not.toBe(
        sessionHelper.generateSessionHash(reqB)
      )
    })
  })

  describe('Monotonic cooldown protection', () => {
    test('markAccountRateLimited never shortens a longer future rateLimitEndAt or sessionWindowEnd', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      const sevenDayResetSec = nowSec + 5 * 24 * 3600
      const shortResetSec = nowSec + 1800

      mockAccountStore.set('acc-mono', {
        id: 'acc-mono',
        name: 'Monotonic Account',
        status: 'active',
        schedulable: 'true'
      })

      await claudeAccountService.markAccountRateLimited('acc-mono', null, sevenDayResetSec)
      const afterLong = mockAccountStore.get('acc-mono')
      const longEndAt = afterLong.rateLimitEndAt
      const longWindowEnd = afterLong.sessionWindowEnd

      await claudeAccountService.markAccountRateLimited('acc-mono', null, shortResetSec)
      const afterShort = mockAccountStore.get('acc-mono')

      expect(afterShort.rateLimitEndAt).toBe(longEndAt)
      expect(afterShort.sessionWindowEnd).toBe(longWindowEnd)
    })

    test('markAccountModelRateLimited never shortens a longer future model rateLimitEndAt', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      const weeklySec = nowSec + 4 * 24 * 3600
      const shortSec = nowSec + 900

      mockAccountStore.set('acc-model-mono', {
        id: 'acc-model-mono',
        name: 'Model Monotonic Account',
        status: 'active',
        schedulable: 'true'
      })

      await claudeAccountService.markAccountModelRateLimited('acc-model-mono', 'opus', weeklySec)
      const longModelEnd = mockAccountStore.get('acc-model-mono').opusRateLimitEndAt

      await claudeAccountService.markAccountModelRateLimited('acc-model-mono', 'opus', shortSec)
      expect(mockAccountStore.get('acc-model-mono').opusRateLimitEndAt).toBe(longModelEnd)
    })

    test('markTempUnavailable preserves an existing longer Redis TTL and stays mock-safe when client.ttl is absent', async () => {
      mockRedisClient.ttl.mockResolvedValueOnce(1200)

      const skipped = await upstreamErrorHelper.markTempUnavailable(
        'acc-ttl',
        'claude-official',
        503
      )
      expect(skipped).toEqual({
        success: true,
        skipped: true,
        reason: 'existing_longer_cooldown',
        existingTtl: 1200
      })
      expect(mockRedisClient.setex).not.toHaveBeenCalled()

      // Partial mock without .ttl must fail-open cleanly
      const partialSetex = jest.fn(async () => 'OK')
      mockActiveClientSafe = { setex: partialSetex }
      const applied = await upstreamErrorHelper.markTempUnavailable(
        'acc-ttl',
        'claude-official',
        503
      )
      expect(applied.success).toBe(true)
      expect(partialSetex).toHaveBeenCalledTimes(1)
    })
  })
})
