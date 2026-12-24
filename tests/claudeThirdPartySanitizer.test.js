const mockRedisClient = {
  get: jest.fn(),
  setex: jest.fn(),
  expire: jest.fn(),
  del: jest.fn(),
  pipeline: jest.fn(() => ({
    zadd: jest.fn().mockReturnThis(),
    hset: jest.fn().mockReturnThis(),
    zremrangebyrank: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([])
  })),
  zrevrange: jest.fn().mockResolvedValue([]),
  hget: jest.fn().mockResolvedValue(null),
  hmget: jest.fn().mockResolvedValue([])
}

jest.mock('../src/models/redis', () => ({
  client: mockRedisClient,
  getClient: jest.fn(() => mockRedisClient),
  getClientSafe: jest.fn(() => mockRedisClient),
  scanKeys: jest.fn().mockResolvedValue([])
}))

jest.mock('../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  success: jest.fn(),
  authDetail: jest.fn()
}))

const {
  getCachedConfig,
  setCachedConfig,
  deleteCachedConfig
} = require('../src/utils/performanceOptimizer')
const userAgentPoolService = require('../src/services/userAgentPoolService')
const claudeCodeHeadersService = require('../src/services/claudeCodeHeadersService')
const {
  sanitizeBillingHeaderEntrypoint,
  syncBillingHeaderVersion
} = require('../src/utils/claudeBillingFingerprint')

let claudeAccountService
let claudeRelayService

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

describe('Claude third-party 3p marker and implausible CLI version sanitizer', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRedisClient.get.mockResolvedValue(null)
    mockRedisClient.setex.mockResolvedValue('OK')
    mockRedisClient.expire.mockResolvedValue(1)
    deleteCachedConfig('claude_code_headers:acc-1')
    userAgentPoolService.syncedVersion = null
  })

  describe('claudeCodeHeadersService', () => {
    test('rejects storing headers with 3p markers or implausible CLI versions', async () => {
      await claudeCodeHeadersService.storeAccountHeaders('acc-1', {
        'user-agent': 'claude-cli/2.1.330 (external, claude-desktop-3p)',
        'x-stainless-os': 'MacOS'
      })
      await claudeCodeHeadersService.storeAccountHeaders('acc-1', {
        'user-agent': 'claude-cli/999.0.0 (external, cli)',
        'x-stainless-os': 'MacOS'
      })
      await claudeCodeHeadersService.storeAccountHeaders('acc-1', {
        'user-agent': 'claude-cli/2.1.220-dev (external, cli)',
        'x-stainless-os': 'MacOS'
      })

      expect(mockRedisClient.setex).not.toHaveBeenCalled()
      expect(getCachedConfig('claude_code_headers:acc-1')).toBeUndefined()
    })

    test('overwrites previously poisoned 999.0.0 Redis entry with a valid CLI version', async () => {
      mockRedisClient.get.mockResolvedValueOnce(
        JSON.stringify({
          headers: { 'user-agent': 'claude-cli/999.0.0 (external, cli)' },
          version: '999.0.0'
        })
      )

      await claudeCodeHeadersService.storeAccountHeaders('acc-1', {
        'user-agent': 'claude-cli/2.1.340 (external, cli)',
        'x-stainless-os': 'Linux'
      })

      expect(mockRedisClient.setex).toHaveBeenCalledTimes(1)
      const saved = JSON.parse(mockRedisClient.setex.mock.calls[0][2])
      expect(saved.headers['user-agent']).toBe('claude-cli/2.1.340 (external, cli)')
    })

    test('sanitizes poisoned user-agent on both memory-cache hit and Redis hit', async () => {
      mockRedisClient.get.mockResolvedValueOnce(
        JSON.stringify({
          headers: {
            'user-agent': 'claude-cli/2.1.340 (external, claude-desktop-3p)',
            'x-app': 'cli'
          },
          version: '2.1.340'
        })
      )

      const fromRedis = await claudeCodeHeadersService.getAccountHeaders('acc-1')
      expect(fromRedis['user-agent']).toBe('claude-cli/2.1.340 (external, cli)')

      setCachedConfig(
        'claude_code_headers:acc-1',
        { 'user-agent': 'claude-cli/999.0.0 (external, cli)', 'x-app': 'cli' },
        60000
      )
      const fromMemory = await claudeCodeHeadersService.getAccountHeaders('acc-1')
      expect(fromMemory['user-agent']).toBe(userAgentPoolService.getDefaultClaudeUserAgent())
    })
  })

  describe('claudeBillingFingerprint', () => {
    test('sanitizeBillingHeaderEntrypoint rewrites claude-*-3p on billing blocks only', () => {
      const body = {
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.330.a1b; cc_entrypoint=claude-desktop-3p; cch=999;'
          },
          {
            type: 'text',
            text: 'Document note mentioning cc_entrypoint=claude-desktop-3p; should remain verbatim.'
          }
        ],
        messages: [{ role: 'user', content: 'hello' }]
      }

      const sanitized = sanitizeBillingHeaderEntrypoint(body)

      expect(sanitized.system[0].text).toBe(
        'x-anthropic-billing-header: cc_version=2.1.330.a1b; cc_entrypoint=cli; cch=999;'
      )
      expect(sanitized.system[1].text).toBe(
        'Document note mentioning cc_entrypoint=claude-desktop-3p; should remain verbatim.'
      )
    })

    test('syncBillingHeaderVersion also strips third-party 3p entrypoints', () => {
      const body = {
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=999.0.0.abc; cc_entrypoint=CLAUDE-VSCODE-3P;'
          }
        ],
        messages: [{ role: 'user', content: 'Write a hello world function in Python' }]
      }

      const synced = syncBillingHeaderVersion(body, '2.1.330')
      expect(synced.system[0].text).toMatch(
        /^x-anthropic-billing-header: cc_version=2\.1\.330\.[0-9a-f]{3}; cc_entrypoint=cli;$/
      )
    })
  })

  describe('claudeAccountService and claudeRelayService', () => {
    test('_resolveControlPlaneUserAgent sanitizes poisoned 3p and 999.0.0 account UAs', () => {
      const defaultUA = userAgentPoolService.getDefaultClaudeUserAgent()

      expect(
        claudeAccountService._resolveControlPlaneUserAgent({
          userAgent: 'claude-desktop-3p/2.1.330'
        })
      ).toBe(defaultUA)
      expect(
        claudeAccountService._resolveControlPlaneUserAgent({
          userAgent: 'claude-cli/999.0.0 (external, cli)'
        })
      ).toBe(defaultUA)
      expect(
        claudeAccountService._resolveControlPlaneUserAgent({
          userAgent: 'claude-cli/2.1.350 (external, claude-desktop-3p)'
        })
      ).toBe('claude-cli/2.1.350 (external, cli)')
    })

    test('captureAndGetUnifiedUserAgent refuses poisoned clientUA and self-heals cachedUA', async () => {
      mockRedisClient.get.mockResolvedValueOnce('claude-cli/999.0.0 (external, cli)')

      const resolved = await claudeRelayService.captureAndGetUnifiedUserAgent(
        { 'user-agent': 'claude-cli/2.1.350 (external, claude-desktop-3p)' },
        { useUnifiedUserAgent: 'true' }
      )

      expect(mockRedisClient.setex).not.toHaveBeenCalled()
      expect(resolved).toBe(userAgentPoolService.getDefaultClaudeUserAgent())
    })

    test('_extractClaudeCodeUserAgentFromBillingHeader normalizes 3p entrypoint and rejects 999.0.0', () => {
      expect(
        claudeRelayService._extractClaudeCodeUserAgentFromBillingHeader({
          system: [
            {
              type: 'text',
              text: 'x-anthropic-billing-header: cc_version=2.1.340.a1b; cc_entrypoint=claude-desktop-3p;'
            }
          ]
        })
      ).toBe('claude-cli/2.1.340 (external, cli)')

      expect(
        claudeRelayService._extractClaudeCodeUserAgentFromBillingHeader({
          system: [
            {
              type: 'text',
              text: 'x-anthropic-billing-header: cc_version=999.0.0.a1b; cc_entrypoint=cli;'
            }
          ]
        })
      ).toBeNull()

      expect(
        claudeRelayService._extractClaudeCodeUserAgentFromBillingHeader({
          system: [
            {
              type: 'text',
              text: 'x-anthropic-billing-header: cc_version=2.1.330-local; cc_entrypoint=cli;'
            }
          ]
        })
      ).toBeNull()
    })

    test('_resolveClaudeUserAgent sanitizes 3p and implausible UAs across pinned, unified, and client headers', () => {
      const defaultUA = userAgentPoolService.getDefaultClaudeUserAgent()

      expect(
        claudeRelayService._resolveClaudeUserAgent(
          { 'user-agent': 'claude-desktop-3p/2.1.330' },
          {},
          false,
          null
        )
      ).toBe(defaultUA)

      expect(
        claudeRelayService._resolveClaudeUserAgent(
          { 'user-agent': 'claude-cli/999.0.0 (external, cli)' },
          {},
          true,
          null
        )
      ).toBe(defaultUA)

      expect(
        claudeRelayService._resolveClaudeUserAgent(
          {},
          {},
          true,
          'claude-cli/2.1.345 (external, CLAUDE-VSCODE-3P)'
        )
      ).toBe('claude-cli/2.1.345 (external, cli)')

      expect(
        claudeRelayService._resolveClaudeUserAgent(
          {},
          {},
          true,
          null,
          'claude-cli/999.0.0 (external, cli)',
          'pinned'
        )
      ).toBe(defaultUA)
    })

    test('_processRequestBody rewrites 3p billing entrypoints and syncs implausible 999.0.0 cc_version', () => {
      const minVersion = userAgentPoolService.getEffectiveMinClaudeCodeVersion()
      const body = {
        model: 'claude-sonnet-4-5',
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=999.0.0.abc; cc_entrypoint=claude-desktop-3p;'
          },
          {
            type: 'text',
            text: 'You are Claude Code, Anthropic official CLI for Claude.'
          }
        ],
        messages: [{ role: 'user', content: 'Write a hello world function in Python' }]
      }

      const processed = claudeRelayService._processRequestBody(body, null, true)

      expect(processed.system[0].text).toMatch(
        new RegExp(
          `^x-anthropic-billing-header: cc_version=${minVersion.replace(/\\./g, '\\\\.')}\\.[0-9a-f]{3}; cc_entrypoint=cli;$`
        )
      )
    })
  })
})
