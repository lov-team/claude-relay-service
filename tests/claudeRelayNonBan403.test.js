const EventEmitter = require('events')
const { PassThrough } = require('stream')

const mockHttpsRequest = jest.fn()

jest.mock('https', () => ({
  request: (...args) => mockHttpsRequest(...args)
}))

jest.mock('../config/config', () => ({
  claude: {
    apiVersion: '2023-06-01',
    betaHeader: '',
    systemPrompt: '',
    overloadHandling: { enabled: 0 }
  },
  requestTimeout: 600000
}))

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
  client: {
    get: jest.fn(async () => null),
    setex: jest.fn(async () => 'OK'),
    expire: jest.fn(async () => 1),
    del: jest.fn(async () => 1),
    incr: jest.fn(async () => 1)
  },
  getClientSafe: jest.fn(() => ({
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1)
  })),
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
  removeAccountRateLimit: jest.fn(async () => undefined),
  markRecentTransient403: jest.fn(),
  clearRecentTransient403: jest.fn()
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

const claudeRelayService = require('../src/services/relay/claudeRelayService')
const unifiedClaudeScheduler = require('../src/services/scheduler/unifiedClaudeScheduler')
const upstreamErrorHelper = require('../src/utils/upstreamErrorHelper')
const sessionHelper = require('../src/utils/sessionHelper')

const NON_BAN_403_BODY = JSON.stringify({
  type: 'error',
  error: {
    type: 'forbidden',
    message: 'Request not allowed'
  }
})

const CLAUDE_CODE_CREDENTIAL_403_BODY = JSON.stringify({
  type: 'error',
  error: {
    type: 'forbidden',
    message:
      'This credential is only authorized for use with Claude Code and cannot be used for other API requests'
  }
})

const PERMANENT_BAN_403_BODY = JSON.stringify({
  type: 'error',
  error: {
    type: 'permission_error',
    message: 'This organization has been disabled'
  }
})

const buildSse200Body = (text = 'Hello from healthy account') =>
  [
    'event: message_start',
    `data: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg_stream_200',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [],
        usage: { input_tokens: 12, output_tokens: 0 }
      }
    })}`,
    '',
    'event: content_block_delta',
    `data: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text }
    })}`,
    '',
    'event: message_delta',
    `data: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4 }
    })}`,
    '',
    'event: message_stop',
    `data: ${JSON.stringify({ type: 'message_stop' })}`,
    '',
    ''
  ].join('\n')

const createNoAccountsAvailableError = () => {
  const err = new Error('no account supports the requested model: claude-opus-4-6')
  err.code = 'CLAUDE_NO_ACCOUNTS_AVAILABLE'
  return err
}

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
  const capturedRequests = []
  let callIndex = 0

  mockHttpsRequest.mockImplementation((reqOptions, onResponse) => {
    const planned = plannedResponses[callIndex]
    callIndex += 1
    if (!planned) {
      throw new Error(`Unexpected upstream https.request call #${callIndex}`)
    }

    const reqEmitter = new EventEmitter()
    const writtenChunks = []
    const req = Object.assign(reqEmitter, {
      destroyed: false,
      destroy: jest.fn(() => {
        req.destroyed = true
      }),
      write: jest.fn((chunk) => {
        if (chunk !== undefined && chunk !== null) {
          writtenChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        }
      }),
      end: jest.fn((chunk) => {
        if (chunk !== undefined && chunk !== null) {
          writtenChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        }
        const rawBody = Buffer.concat(writtenChunks).toString('utf8')
        capturedRequests.push({
          options: reqOptions,
          rawBody,
          parsedBody: rawBody ? JSON.parse(rawBody) : null
        })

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

  return capturedRequests
}

describe('Claude relay non-ban HTTP 403 handling', () => {
  const apiKeyData = { id: 'key-shared-1', name: 'shared-pool-key' }
  const clientHeaders = { 'user-agent': 'custom-sdk/1.0' }
  const baseRequestBody = {
    model: 'claude-opus-4-6',
    max_tokens: 256,
    messages: [{ role: 'user', content: 'Explain non-ban 403 handling' }]
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('non-stream 1-account shared pool skips markTempUnavailable, records permission_denied history, and clears session mapping', async () => {
    const accountId = 'acct-shared-single'
    const expectedSessionHash = sessionHelper.generateSessionHash(baseRequestBody)

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      }
    ])

    await claudeRelayService.relayRequest(baseRequestBody, apiKeyData, null, null, clientHeaders)

    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(upstreamErrorHelper.recordErrorHistory).toHaveBeenCalledWith(
      accountId,
      'claude-official',
      403,
      'permission_denied',
      expect.objectContaining({
        oauthErrorKind: 'permission_denied',
        oauthErrorCode: 'CLAUDE_OAUTH_PERMISSION_DENIED',
        model: 'claude-opus-4-6',
        apiKeyName: expect.any(String),
        requestId: 'req_test_403',
        errorBody: expect.stringContaining('Request not allowed')
      })
    )
    expect(unifiedClaudeScheduler.clearSessionMapping).toHaveBeenCalledWith(expectedSessionHash)
  })

  test('non-stream 1-account shared pool excludes failed account on failover and returns 429 shared_pool_forbidden when exhausted', async () => {
    const accountId = 'acct-shared-single'

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      }
    ])

    const response = await claudeRelayService.relayRequest(
      baseRequestBody,
      apiKeyData,
      null,
      null,
      clientHeaders
    )

    expect(response.statusCode).toBe(429)
    const parsedBody = JSON.parse(response.body)
    expect(parsedBody.error).toMatchObject({
      code: 'crs_rate_limited',
      metadata: {
        limit_kind: 'shared_pool_forbidden',
        disable_channel: false
      }
    })
    expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[0][5]).toEqual({
      excludeAccountIds: [],
      isStream: false,
      isCountTokens: false
    })
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[1][5]).toEqual({
      excludeAccountIds: [accountId],
      isStream: false,
      isCountTokens: false
    })
  })

  test('stream 1-account shared pool skips markTempUnavailable, records permission_denied history, and clears session mapping', async () => {
    const accountId = 'acct-shared-single-stream'
    const expectedSessionHash = sessionHelper.generateSessionHash(baseRequestBody)
    const responseStream = createMockResponseStream()

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      }
    ])

    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      null
    )

    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(upstreamErrorHelper.recordErrorHistory).toHaveBeenCalledWith(
      accountId,
      'claude-official',
      403,
      'permission_denied',
      expect.objectContaining({
        oauthErrorKind: 'permission_denied',
        oauthErrorCode: 'CLAUDE_OAUTH_PERMISSION_DENIED',
        model: 'claude-opus-4-6',
        apiKeyName: expect.any(String),
        requestId: 'req_test_403',
        errorBody: expect.stringContaining('Request not allowed')
      })
    )
    expect(unifiedClaudeScheduler.clearSessionMapping).toHaveBeenCalledWith(expectedSessionHash)
  })

  test('stream 1-account shared pool excludes failed account on failover and writes 429 shared_pool_forbidden when exhausted', async () => {
    const accountId = 'acct-shared-single-stream'
    const responseStream = createMockResponseStream()

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      }
    ])

    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      null
    )

    expect(responseStream.statusCode).toBe(429)
    const parsedBody = JSON.parse(responseStream.getBody())
    expect(parsedBody.error).toMatchObject({
      code: 'crs_rate_limited',
      metadata: {
        limit_kind: 'shared_pool_forbidden',
        disable_channel: false
      }
    })
    expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[0][5]).toEqual({
      excludeAccountIds: [],
      isStream: true
    })
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[1][5]).toEqual({
      excludeAccountIds: [accountId],
      isStream: true
    })
  })

  test('non-stream 2-account shared pool fails over via excludeAccountIds without markTempUnavailable and succeeds with 200', async () => {
    const firstAccountId = 'acct-shared-1'
    const secondAccountId = 'acct-shared-2'

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: firstAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: secondAccountId, accountType: 'claude-official' })

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'msg_200',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Success from second account' }],
          usage: { input_tokens: 15, output_tokens: 6 }
        })
      }
    ])

    const response = await claudeRelayService.relayRequest(
      baseRequestBody,
      apiKeyData,
      null,
      null,
      clientHeaders
    )

    expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[1][5]).toEqual({
      excludeAccountIds: [firstAccountId],
      isStream: false,
      isCountTokens: false
    })
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(response.statusCode).toBe(200)
    expect(response.accountId).toBe(secondAccountId)
    expect(JSON.parse(response.body).content[0].text).toBe('Success from second account')
  })

  test('stream 2-account shared pool fails over via excludeAccountIds without markTempUnavailable and succeeds with 200', async () => {
    const firstAccountId = 'acct-stream-1'
    const secondAccountId = 'acct-stream-2'
    const responseStream = createMockResponseStream()
    const usageCallback = jest.fn()

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: firstAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: secondAccountId, accountType: 'claude-official' })

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_test_403'
        },
        body: NON_BAN_403_BODY
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: buildSse200Body('Stream success from second account')
      }
    ])

    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      usageCallback
    )

    expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(2)
    expect(unifiedClaudeScheduler.selectAccountForApiKey.mock.calls[1][5]).toEqual({
      excludeAccountIds: [firstAccountId],
      isStream: true
    })
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(responseStream.statusCode).toBe(200)
    expect(responseStream.getBody()).toContain('Stream success from second account')
    expect(usageCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: secondAccountId,
        input_tokens: 12,
        output_tokens: 4
      })
    )
  })

  test('stream HTTP 403 matching Claude Code credential error retries once with randomized tool names before error handlers', async () => {
    const accountId = 'acct-stream-tool-retry'
    const responseStream = createMockResponseStream()
    const toolRequestBody = {
      ...baseRequestBody,
      tools: [
        {
          name: 'get_weather',
          description: 'Fetch weather forecast',
          input_schema: { type: 'object', properties: {} }
        }
      ]
    }

    unifiedClaudeScheduler.selectAccountForApiKey.mockResolvedValueOnce({
      accountId,
      accountType: 'claude-official'
    })

    const capturedRequests = queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_tool_403'
        },
        body: CLAUDE_CODE_CREDENTIAL_403_BODY
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: buildSse200Body('Recovered after randomized tool retry')
      }
    ])

    await claudeRelayService.relayStreamRequestWithUsageCapture(
      toolRequestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      null
    )

    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests[0].parsedBody.tools[0].name).toBe('GetWeather_tool')
    expect(capturedRequests[1].parsedBody.tools[0].name).toMatch(/^get_weather_[a-z0-9]+$/)

    expect(unifiedClaudeScheduler.selectAccountForApiKey).toHaveBeenCalledTimes(1)
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(upstreamErrorHelper.recordErrorHistory).not.toHaveBeenCalled()
    expect(unifiedClaudeScheduler.clearSessionMapping).not.toHaveBeenCalled()
    expect(responseStream.statusCode).toBe(200)
    expect(responseStream.getBody()).toContain('Recovered after randomized tool retry')
  })

  test('permanent ban HTTP 403 still calls markAccountBlocked in non-stream and stream paths', async () => {
    const nonStreamAccountId = 'acct-ban-nonstream'
    const streamAccountId = 'acct-ban-stream'
    const expectedSessionHash = sessionHelper.generateSessionHash(baseRequestBody)

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: nonStreamAccountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_ban_403'
        },
        body: PERMANENT_BAN_403_BODY
      }
    ])

    await claudeRelayService.relayRequest(baseRequestBody, apiKeyData, null, null, clientHeaders)

    expect(unifiedClaudeScheduler.markAccountBlocked).toHaveBeenCalledWith(
      nonStreamAccountId,
      'claude-official',
      expectedSessionHash,
      expect.objectContaining({
        statusCode: 403,
        errorKind: 'account_blocked',
        errorCode: 'CLAUDE_OAUTH_BLOCKED'
      })
    )

    jest.clearAllMocks()

    const responseStream = createMockResponseStream()
    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: streamAccountId, accountType: 'claude-official' })
      .mockRejectedValueOnce(createNoAccountsAvailableError())

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: {
          'content-type': 'application/json',
          'request-id': 'req_ban_stream_403'
        },
        body: PERMANENT_BAN_403_BODY
      }
    ])

    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      responseStream,
      clientHeaders,
      null
    )

    expect(unifiedClaudeScheduler.markAccountBlocked).toHaveBeenCalledWith(
      streamAccountId,
      'claude-official',
      expectedSessionHash,
      expect.objectContaining({
        statusCode: 403,
        errorKind: 'account_blocked',
        errorCode: 'CLAUDE_OAUTH_BLOCKED'
      })
    )
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
  })

  test('propagates mid-flight upstream errors from a selected failover account instead of treating them as pool exhaustion', async () => {
    const firstAccountId = 'acct-failover-1'
    const secondAccountId = 'acct-failover-2'
    const responseStream = createMockResponseStream()
    const badRequestBody = JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages: final assistant content cannot end with trailing whitespace'
      }
    })

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: firstAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: secondAccountId, accountType: 'claude-official' })

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: NON_BAN_403_BODY
      },
      {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: badRequestBody
      }
    ])

    await expect(
      claudeRelayService.relayStreamRequestWithUsageCapture(
        baseRequestBody,
        apiKeyData,
        responseStream,
        clientHeaders,
        null
      )
    ).rejects.toThrow('Claude API error: 400')

    expect(responseStream.statusCode).toBe(400)
    expect(JSON.parse(responseStream.getBody())).toMatchObject({
      type: 'error',
      error: {
        type: 'invalid_request_error'
      }
    })
  })

  test('non-stream non-ban 403 calls markRecentTransient403 without markTempUnavailable, and subsequent 200 clears it via clearRecentTransient403', async () => {
    const flakyAccountId = 'acct-transient-nonstream-1'
    const healthyAccountId = 'acct-transient-nonstream-2'

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: flakyAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: healthyAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: flakyAccountId, accountType: 'claude-official' })

    const okBody = JSON.stringify({
      id: 'msg_200_recover',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'OK' }],
      usage: { input_tokens: 10, output_tokens: 4 }
    })

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: { 'content-type': 'application/json', 'request-id': 'req_403_mark' },
        body: NON_BAN_403_BODY
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: okBody
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: okBody
      }
    ])

    const failoverRes = await claudeRelayService.relayRequest(
      baseRequestBody,
      apiKeyData,
      null,
      null,
      clientHeaders
    )
    expect(failoverRes.statusCode).toBe(200)
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(unifiedClaudeScheduler.markRecentTransient403).toHaveBeenCalledTimes(1)
    expect(unifiedClaudeScheduler.markRecentTransient403).toHaveBeenCalledWith(flakyAccountId)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledTimes(1)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledWith(healthyAccountId)

    const recoveredRes = await claudeRelayService.relayRequest(
      baseRequestBody,
      apiKeyData,
      null,
      null,
      clientHeaders
    )
    expect(recoveredRes.statusCode).toBe(200)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledWith(flakyAccountId)
  })

  test('stream non-ban 403 calls markRecentTransient403 without markTempUnavailable, and subsequent stream 200 clears it via clearRecentTransient403', async () => {
    const flakyAccountId = 'acct-transient-stream-1'
    const healthyAccountId = 'acct-transient-stream-2'

    unifiedClaudeScheduler.selectAccountForApiKey
      .mockResolvedValueOnce({ accountId: flakyAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: healthyAccountId, accountType: 'claude-official' })
      .mockResolvedValueOnce({ accountId: flakyAccountId, accountType: 'claude-official' })

    queueUpstreamResponses([
      {
        statusCode: 403,
        headers: { 'content-type': 'application/json', 'request-id': 'req_stream_403_mark' },
        body: NON_BAN_403_BODY
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: buildSse200Body('Healthy stream')
      },
      {
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: buildSse200Body('Recovered flaky stream')
      }
    ])

    const firstStream = createMockResponseStream()
    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      firstStream,
      clientHeaders,
      null
    )

    expect(firstStream.statusCode).toBe(200)
    expect(upstreamErrorHelper.markTempUnavailable).not.toHaveBeenCalled()
    expect(unifiedClaudeScheduler.markRecentTransient403).toHaveBeenCalledTimes(1)
    expect(unifiedClaudeScheduler.markRecentTransient403).toHaveBeenCalledWith(flakyAccountId)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledTimes(1)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledWith(healthyAccountId)

    const secondStream = createMockResponseStream()
    await claudeRelayService.relayStreamRequestWithUsageCapture(
      baseRequestBody,
      apiKeyData,
      secondStream,
      clientHeaders,
      null
    )

    expect(secondStream.statusCode).toBe(200)
    expect(unifiedClaudeScheduler.clearRecentTransient403).toHaveBeenCalledWith(flakyAccountId)
  })
})
