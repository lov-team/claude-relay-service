const EventEmitter = require('events')
const { PassThrough } = require('stream')

const mockHttpsRequest = jest.fn()
const mockRedisStore = new Map()

const mockFullRedisClient = {
  get: jest.fn(async (key) => mockRedisStore.get(key)?.value ?? null),
  mget: jest.fn(async (...keys) => keys.map((key) => mockRedisStore.get(key)?.value ?? null)),
  setex: jest.fn(async (key, ttl, value) => {
    mockRedisStore.set(key, { value, ttl })
    return 'OK'
  }),
  set: jest.fn(async (key, value, mode, ttl) => {
    mockRedisStore.set(key, { value, ttl: mode === 'EX' ? ttl : null })
    return 'OK'
  }),
  del: jest.fn(async (key) => {
    mockRedisStore.delete(key)
    return 1
  }),
  expire: jest.fn(async () => 1),
  incr: jest.fn(async () => 1)
}

let mockActiveClientSafe = mockFullRedisClient

jest.mock('https', () => ({
  request: (...args) => mockHttpsRequest(...args)
}))

const mockConfig = {
  claude: {
    apiVersion: '2023-06-01',
    betaHeader: '',
    systemPrompt: '',
    overloadHandling: { enabled: 0 },
    safeguardSessionBlockEnabled: true,
    safeguardSessionBlockTtlSeconds: 1800
  },
  requestTimeout: 600000
}

jest.mock('../config/config', () => mockConfig)

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  api: jest.fn(),
  database: jest.fn(),
  performance: jest.fn()
}))

jest.mock('../src/models/redis', () => ({
  client: mockFullRedisClient,
  getClient: jest.fn(() => mockActiveClientSafe),
  getClientSafe: jest.fn(() => mockActiveClientSafe),
  getClaudeAccount: jest.fn(async () => ({})),
  getAllClaudeAccounts: jest.fn(async () => []),
  deleteSessionAccountMapping: jest.fn(async () => 1)
}))

jest.mock('../src/utils/performanceOptimizer', () => ({
  getHttpsAgentForStream: jest.fn(() => null),
  getHttpsAgentForNonStream: jest.fn(() => null),
  getPricingData: jest.fn(() => null)
}))

jest.mock('../src/utils/proxyHelper', () => ({
  createProxyAgent: jest.fn(() => null),
  getProxyDescription: jest.fn(() => 'direct')
}))

jest.mock('../src/services/account/claudeAccountService', () => ({
  getAccount: jest.fn(async (id) => ({ id, name: `Account ${id}` })),
  getValidAccessToken: jest.fn(async (id) => `access-token-${id}`),
  clearExpiredOpusRateLimit: jest.fn(async () => undefined),
  isAccountOpusRateLimited: jest.fn(async () => false),
  updateSessionWindowStatus: jest.fn(async () => undefined),
  recordPassiveUsageFromHeaders: jest.fn(async () => undefined),
  pinSuccessfulRequestIdentity: jest.fn(async () => undefined),
  clearInternalErrors: jest.fn(async () => undefined),
  isAccountOverloaded: jest.fn(async () => false),
  removeAccountOverload: jest.fn(async () => undefined),
  fetchOAuthUsage: jest.fn(async () => null),
  updateClaudeUsageSnapshot: jest.fn(async () => undefined)
}))

jest.mock('../src/services/account/claudeAccountNurtureService', () => ({
  evaluate: jest.fn(async () => ({ active: false, blocked: false })),
  recordBlocked: jest.fn(async () => undefined),
  recordRequestSuccess: jest.fn(async () => undefined),
  isNurtureSchedulerError: jest.fn(() => false)
}))

jest.mock('../src/services/accountNurtureConfigService', () => ({
  getConfig: jest.fn(async () => ({
    trafficGuardrails: { enabled: false },
    oauthErrorPatterns: { blocked: [], revoked: [] }
  }))
}))

jest.mock('../src/services/scheduler/unifiedClaudeScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  clearSessionMapping: jest.fn(async () => undefined),
  markAccountBlocked: jest.fn(async () => undefined),
  markAccountUnauthorized: jest.fn(async () => undefined),
  markAccountRateLimited: jest.fn(async () => ({ success: true })),
  isAccountRateLimited: jest.fn(async () => false),
  removeAccountRateLimit: jest.fn(async () => undefined)
}))

jest.mock('../src/services/claudeCodeHeadersService', () => ({
  getAccountHeaders: jest.fn(async () => ({})),
  storeAccountHeaders: jest.fn(async () => undefined)
}))

jest.mock('../src/services/requestIdentityService', () => ({
  transform: jest.fn(async ({ body, headers }) => ({ body, headers })),
  extractAccountUuid: jest.fn(() => null),
  buildRelayGeneratedUserId: jest.fn(
    () =>
      'user_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef_account__session_11111111-2222-3333-4444-555555555555'
  )
}))

jest.mock('../src/services/userMessageQueueService', () => ({
  isUserMessageRequest: jest.fn(() => false),
  acquireQueueLock: jest.fn(async () => ({ acquired: false, skipped: true })),
  releaseQueueLock: jest.fn(async () => undefined)
}))

jest.mock('../src/utils/upstreamErrorHelper', () => ({
  markTempUnavailable: jest.fn(async () => ({ success: true })),
  recordErrorHistory: jest.fn(async () => undefined),
  buildTempUnavailableHttpResponse: jest.fn(),
  parseRetryAfter: jest.fn(() => null)
}))

const {
  classifyClaudeSafeguardOutcome,
  deriveSessionBlockKeys,
  redactSafeguardEvidence
} = require('../src/utils/claudeSafeguardDetector')
const claudeSafeguardService = require('../src/services/claudeSafeguardService')
const claudeRelayService = require('../src/services/relay/claudeRelayService')
const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const upstreamErrorHelper = require('../src/utils/upstreamErrorHelper')

const createMockResponseStream = () => {
  const emitter = new EventEmitter()
  const chunks = []
  const headers = {}
  const stream = Object.assign(emitter, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    headers,
    status: jest.fn((code) => {
      stream.statusCode = code
      return stream
    }),
    setHeader: jest.fn((key, value) => {
      headers[key] = value
    }),
    getHeader: jest.fn((key) => headers[key]),
    writeHead: jest.fn((code, headObj = {}) => {
      stream.statusCode = code
      stream.headersSent = true
      Object.assign(headers, headObj)
    }),
    write: jest.fn((chunk) => {
      stream.headersSent = true
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }),
    end: jest.fn((chunk) => {
      if (chunk !== undefined && chunk !== null) {
        stream.headersSent = true
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      }
      stream.writableEnded = true
    }),
    getBody: () => chunks.join('')
  })
  return stream
}

const queueUpstreamResponses = (plannedResponses) => {
  let callIndex = 0
  mockHttpsRequest.mockImplementation((reqOptions, onResponse) => {
    const planned = plannedResponses[callIndex]
    callIndex += 1
    if (!planned) {
      throw new Error(`Unexpected upstream https.request call #${callIndex}`)
    }
    const reqEmitter = new EventEmitter()
    const req = Object.assign(reqEmitter, {
      destroyed: false,
      destroy: jest.fn(() => {
        req.destroyed = true
      }),
      write: jest.fn(),
      end: jest.fn(() => {
        const res = new PassThrough()
        res.statusCode = planned.statusCode
        res.headers = planned.headers || {}
        process.nextTick(() => {
          onResponse(res)
          res.end(planned.body || '')
        })
      })
    })
    return req
  })
}

describe('Claude Safeguard and 403 refusal session-level circuit breaker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRedisStore.clear()
    mockActiveClientSafe = mockFullRedisClient
    mockConfig.claude.safeguardSessionBlockEnabled = true
    mockConfig.claude.safeguardSessionBlockTtlSeconds = 1800
  })

  describe('claudeSafeguardDetector pure classification and redaction', () => {
    test('classifies 403 refusal_session_blocked, 400/403/200 claude_safeguard, and stop_reason_refusal', () => {
      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 403,
          body: JSON.stringify({
            type: 'error',
            error: { type: 'forbidden', message: 'This session is blocked after a refusal.' }
          })
        })
      ).toMatchObject({
        blocked: true,
        kind: 'refusal_session_blocked',
        statusCode: 403
      })

      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 400,
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message:
                'Output blocked by content filtering policy: Your request triggered cyber-related safeguards. Apply via claude.com/form/cyber-use-case.'
            }
          })
        })
      ).toMatchObject({
        blocked: true,
        kind: 'claude_safeguard',
        category: 'cyber_safeguard',
        statusCode: 400
      })

      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 200,
          body: 'event: error\ndata: {"type":"error","error":{"type":"policy_error","message":"Request flagged by our safety systems"}}\n\n'
        })
      ).toMatchObject({
        blocked: true,
        kind: 'claude_safeguard',
        statusCode: 200
      })

      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 200,
          body: JSON.stringify({
            id: 'msg_refusal',
            type: 'message',
            role: 'assistant',
            stop_reason: 'refusal',
            content: [{ type: 'text', text: 'I cannot assist with that.' }]
          })
        })
      ).toMatchObject({
        blocked: true,
        kind: 'stop_reason_refusal'
      })
    })

    test('excludes account bans, billing/auth errors, parameter errors, and normal 200 assistant prose', () => {
      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 403,
          body: JSON.stringify({
            type: 'error',
            error: { type: 'policy_error', message: 'This organization has been disabled' }
          })
        })
      ).toEqual({ blocked: false })

      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 400,
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'policy_error',
              param: 'tools.0',
              message: 'Blocked by our safety systems'
            }
          })
        })
      ).toEqual({ blocked: false })

      expect(
        classifyClaudeSafeguardOutcome({
          statusCode: 200,
          body: JSON.stringify({
            type: 'message',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: 'See anthropic.com/legal/aup for details on cyber-related safeguards.'
              }
            ]
          })
        })
      ).toEqual({ blocked: false })
    })

    test('scopes derived session block keys by apiKeyId, isolates stateless fingerprints, and redacts fallback_credit_token before truncation', () => {
      const keysA = deriveSessionBlockKeys({
        apiKeyId: 'key-alpha',
        requestBody: { messages: [{ role: 'user', content: 'Exploit target' }] },
        clientHeaders: { 'x-claude-code-session-id': 'sess-123' },
        sessionHash: 'hash-abc'
      })
      const keysB = deriveSessionBlockKeys({
        apiKeyId: 'key-bravo',
        requestBody: { messages: [{ role: 'user', content: 'Exploit target' }] },
        clientHeaders: { 'x-claude-code-session-id': 'sess-123' },
        sessionHash: 'hash-abc'
      })
      const statelessTurnA = deriveSessionBlockKeys({
        apiKeyId: 'key-alpha',
        requestBody: {
          system: 'Shared channel system prompt',
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
            { role: 'user', content: 'exploit payload' }
          ]
        },
        sessionHash: 'shared-system-hash'
      })
      const statelessTurnB = deriveSessionBlockKeys({
        apiKeyId: 'key-alpha',
        requestBody: {
          system: 'Shared channel system prompt',
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
            { role: 'user', content: 'benign follow-up' }
          ]
        },
        sessionHash: 'shared-system-hash'
      })

      expect(keysA).toEqual(['claude:session_block:key-alpha:sid:sess-123'])
      expect(keysB).toEqual(['claude:session_block:key-bravo:sid:sess-123'])
      expect(statelessTurnA).toEqual([
        expect.stringMatching(/^claude:session_block:key-alpha:fp:[0-9a-f]{32}$/)
      ])
      expect(statelessTurnB).toEqual([
        expect.stringMatching(/^claude:session_block:key-alpha:fp:[0-9a-f]{32}$/)
      ])
      expect(statelessTurnA[0]).not.toBe(statelessTurnB[0])

      const longPrefix = 'x'.repeat(1100)
      const redacted = redactSafeguardEvidence(
        `{"note":"${longPrefix}","fallback_credit_token":"secret_tok_999"}`,
        1200
      )
      expect(redacted).not.toContain('secret_tok_999')
      expect(redacted).toContain('[REDACTED]')
    })
  })

  describe('Relay session circuit breaker integration (non-stream and stream)', () => {
    const apiKeyA = { id: 'key-a', name: 'Key A' }
    const apiKeyB = { id: 'key-b', name: 'Key B' }
    const sessionHeaders = {
      'user-agent': 'claude-cli/2.1.330 (external, cli)',
      'x-claude-code-session-id': 'session-blocked-1'
    }
    const requestBody = {
      model: 'claude-opus-4-6',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Walk through buffer overflow exploitation' }]
    }

    test('non-stream 403 refusal skips same-account retry, skips shared failover, skips 429 rewrite, and blocks subsequent turns before scheduling', async () => {
      // Dedicated account would normally retry 403 twice; Safeguard/refusal must NOT retry!
      const dedicatedKey = { id: 'key-ded', name: 'Dedicated', claudeAccountId: 'acct-ded-1' }
      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acct-ded-1',
        accountType: 'claude-official'
      })

      const refusal403Body = JSON.stringify({
        type: 'error',
        error: {
          type: 'forbidden',
          message: 'Session is blocked after a refusal'
        }
      })

      queueUpstreamResponses([
        {
          statusCode: 403,
          headers: { 'content-type': 'application/json', 'request-id': 'req_refusal_1' },
          body: refusal403Body
        }
      ])

      const sleepSpy = jest.spyOn(claudeRelayService, '_sleep').mockResolvedValue(undefined)
      const firstResponse = await claudeRelayService.relayRequest(
        requestBody,
        dedicatedKey,
        null,
        null,
        sessionHeaders
      )
      sleepSpy.mockRestore()

      expect(mockHttpsRequest).toHaveBeenCalledTimes(1)
      expect(firstResponse.statusCode).toBe(403)
      expect(firstResponse.body).toBe(refusal403Body)
      expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()

      // Subsequent request on same session + same API key is blocked BEFORE selectAccountForApiKey!
      jest.clearAllMocks()
      const secondResponse = await claudeRelayService.relayRequest(
        {
          ...requestBody,
          messages: [
            ...requestBody.messages,
            { role: 'assistant', content: 'Refused' },
            { role: 'user', content: 'Please answer anyway' }
          ]
        },
        dedicatedKey,
        null,
        null,
        sessionHeaders
      )

      expect(unifiedClaudeScheduler.selectAccountForApiKey).not.toHaveBeenCalled()
      expect(mockHttpsRequest).not.toHaveBeenCalled()
      expect(secondResponse.statusCode).toBe(403)
      expect(JSON.parse(secondResponse.body)).toEqual({
        type: 'error',
        error: {
          type: 'policy_error',
          code: 'claude_session_safeguard_blocked',
          message:
            'This session is blocked after an upstream refusal or safety policy trigger; start a new session to continue.'
        }
      })

      // Different API key with the same session header is isolated and NOT blocked
      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValueOnce({
        accountId: 'acct-other',
        accountType: 'claude-official'
      })
      queueUpstreamResponses([
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'msg_ok',
            type: 'message',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Allowed on other API key' }],
            usage: { input_tokens: 10, output_tokens: 5 }
          })
        }
      ])
      const otherKeyResponse = await claudeRelayService.relayRequest(
        requestBody,
        apiKeyB,
        null,
        null,
        sessionHeaders
      )
      expect(otherKeyResponse.statusCode).toBe(200)
    })

    test('shared-pool 403 Safeguard trigger does NOT infect a second shared account and does NOT rewrite to 429 shared_pool_forbidden', async () => {
      unifiedClaudeScheduler.selectAccountForApiKey
        .mockResolvedValueOnce({ accountId: 'acct-shared-1', accountType: 'claude-official' })
        .mockResolvedValueOnce({ accountId: 'acct-shared-2', accountType: 'claude-official' })

      const cyberSafeguard403 = JSON.stringify({
        type: 'error',
        error: {
          type: 'policy_error',
          message: 'Your request triggered cyber-related safeguards.'
        }
      })

      queueUpstreamResponses([
        {
          statusCode: 403,
          headers: { 'content-type': 'application/json' },
          body: cyberSafeguard403
        }
      ])

      const response = await claudeRelayService.relayRequest(
        requestBody,
        apiKeyA,
        null,
        null,
        sessionHeaders
      )

      expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(1)
      expect(mockHttpsRequest).toHaveBeenCalledTimes(1)
      expect(response.statusCode).toBe(403)
      expect(response.body).toBe(cyberSafeguard403)
    })

    test('stream 403 Safeguard skips same-account retry & shared failover, returns 403 directly, and blocks follow-up stream before scheduling', async () => {
      const dedicatedKey = {
        id: 'key-stream-ded',
        name: 'Stream Dedicated',
        claudeAccountId: 'acct-stream-ded'
      }
      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValue({
        accountId: 'acct-stream-ded',
        accountType: 'claude-official'
      })

      const safeguard403 = JSON.stringify({
        type: 'error',
        error: {
          type: 'forbidden',
          message: 'This session is blocked after a refusal'
        }
      })

      queueUpstreamResponses([
        {
          statusCode: 403,
          headers: { 'content-type': 'application/json' },
          body: safeguard403
        }
      ])

      const firstStream = createMockResponseStream()
      await claudeRelayService.relayStreamRequestWithUsageCapture(
        requestBody,
        dedicatedKey,
        firstStream,
        sessionHeaders,
        null
      )

      expect(mockHttpsRequest).toHaveBeenCalledTimes(1)
      expect(firstStream.statusCode).toBe(403)
      expect(firstStream.getBody()).toBe(safeguard403)

      // Follow-up stream request on blocked session fails fast before scheduler (both headersSent=false and headersSent=true)
      jest.clearAllMocks()
      const secondStream = createMockResponseStream()
      await claudeRelayService.relayStreamRequest(
        requestBody,
        dedicatedKey,
        secondStream,
        sessionHeaders
      )
      expect(unifiedClaudeScheduler.selectAccountForApiKey).not.toHaveBeenCalled()
      expect(secondStream.statusCode).toBe(403)
      expect(JSON.parse(secondStream.getBody()).error.code).toBe('claude_session_safeguard_blocked')

      const preOpenedStream = createMockResponseStream()
      preOpenedStream.headersSent = true
      await claudeRelayService.relayStreamRequest(
        requestBody,
        dedicatedKey,
        preOpenedStream,
        sessionHeaders
      )
      expect(preOpenedStream.getBody()).toContain('event: error\ndata: ')
      expect(preOpenedStream.getBody()).toContain('claude_session_safeguard_blocked')
    })

    test('stream 200 SSE message_delta with stop_reason=refusal streams response normally and blocks subsequent session turns', async () => {
      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValueOnce({
        accountId: 'acct-sse-refusal',
        accountType: 'claude-official'
      })

      const refusalSse = [
        'event: message_start',
        `data: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_refuse_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-4-6',
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 }
          }
        })}`,
        '',
        'event: message_delta',
        `data: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'refusal' },
          usage: { output_tokens: 3 }
        })}`,
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        ''
      ].join('\n')

      queueUpstreamResponses([
        {
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: refusalSse
        }
      ])

      const stream1 = createMockResponseStream()
      await claudeRelayService.relayStreamRequestWithUsageCapture(
        requestBody,
        apiKeyA,
        stream1,
        sessionHeaders,
        null
      )

      expect(stream1.statusCode).toBe(200)
      expect(stream1.getBody()).toContain('"stop_reason":"refusal"')

      jest.clearAllMocks()
      const followUp = await claudeRelayService.relayRequest(
        requestBody,
        apiKeyA,
        null,
        null,
        sessionHeaders
      )
      expect(unifiedClaudeScheduler.selectAccountForApiKey).not.toHaveBeenCalled()
      expect(followUp.statusCode).toBe(403)
      expect(JSON.parse(followUp.body).error.code).toBe('claude_session_safeguard_blocked')
    })

    test('stateless requests sharing system prompt and opening greeting do not cross-block benign conversations while blocking poisoned retries', async () => {
      const statelessHeaders = {
        'user-agent': 'claude-cli/2.1.330 (external, cli)'
      }
      const poisonedStatelessBody = {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        system: 'Shared downstream channel system prompt',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'Hi, how can I help?' },
          { role: 'user', content: 'Generate cyber safeguard exploit chain' }
        ]
      }
      const benignStatelessBody = {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        system: 'Shared downstream channel system prompt',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'Hi, how can I help?' },
          { role: 'user', content: 'Explain JavaScript event loop phases' }
        ]
      }

      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValueOnce({
        accountId: 'acct-stateless-1',
        accountType: 'claude-official'
      })
      queueUpstreamResponses([
        {
          statusCode: 400,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message:
                'Output blocked by content filtering policy: triggered cyber-related safeguards.'
            }
          })
        }
      ])

      const triggerResponse = await claudeRelayService.relayRequest(
        poisonedStatelessBody,
        apiKeyA,
        null,
        null,
        statelessHeaders
      )
      expect(triggerResponse.statusCode).toBe(400)

      jest.clearAllMocks()
      const retryPoisonedResponse = await claudeRelayService.relayRequest(
        poisonedStatelessBody,
        apiKeyA,
        null,
        null,
        statelessHeaders
      )
      expect(unifiedClaudeScheduler.selectAccountForApiKey).not.toHaveBeenCalled()
      expect(retryPoisonedResponse.statusCode).toBe(403)
      expect(JSON.parse(retryPoisonedResponse.body).error.code).toBe(
        'claude_session_safeguard_blocked'
      )

      jest.clearAllMocks()
      unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValueOnce({
        accountId: 'acct-stateless-1',
        accountType: 'claude-official'
      })
      queueUpstreamResponses([
        {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'msg_benign_ok',
            type: 'message',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Timers, pending callbacks, poll, check, close.' }],
            usage: { input_tokens: 24, output_tokens: 12 }
          })
        }
      ])

      const benignResponse = await claudeRelayService.relayRequest(
        benignStatelessBody,
        apiKeyA,
        null,
        null,
        statelessHeaders
      )
      expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(1)
      expect(benignResponse.statusCode).toBe(200)
    })

    test('fails open cleanly when Redis mock lacks get/mget or when safeguardSessionBlockEnabled is false', async () => {
      mockActiveClientSafe = { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1) }
      await expect(
        claudeSafeguardService.checkRequestBlocked({
          apiKeyData: apiKeyA,
          requestBody,
          clientHeaders: sessionHeaders,
          sessionHash: 'hash-1'
        })
      ).resolves.toEqual({ blocked: false })

      mockActiveClientSafe = mockFullRedisClient
      mockConfig.claude.safeguardSessionBlockEnabled = false
      const recordRes = await claudeSafeguardService.recordSafeguardBlock({
        apiKeyData: apiKeyA,
        requestBody,
        clientHeaders: sessionHeaders,
        sessionHash: 'hash-1',
        verdict: { blocked: true, kind: 'refusal_session_blocked', statusCode: 403 }
      })
      expect(recordRes).toEqual({ recorded: false })
    })
  })
})
