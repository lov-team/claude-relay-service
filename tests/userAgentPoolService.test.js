const mockPipeline = {
  zadd: jest.fn().mockReturnThis(),
  hset: jest.fn().mockReturnThis(),
  zremrangebyrank: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue([])
}

const mockClient = {
  pipeline: jest.fn(() => mockPipeline),
  zrevrange: jest.fn(),
  hget: jest.fn(),
  hmget: jest.fn()
}

jest.mock('../src/models/redis', () => ({
  getClientSafe: jest.fn(() => mockClient)
}))

jest.mock('../src/utils/logger', () => ({
  warn: jest.fn()
}))

const userAgentPoolService = require('../src/services/userAgentPoolService')
const config = require('../config/config')
const {
  USER_AGENT_POOL_KEY,
  USER_AGENT_POOL_METADATA_KEY
} = require('../src/services/userAgentPoolService')

describe('UserAgentPoolService', () => {
  const originalCodeVersion = config.claude.codeVersion

  beforeEach(() => {
    jest.clearAllMocks()
    mockClient.pipeline.mockReturnValue(mockPipeline)
    mockPipeline.zadd.mockReturnThis()
    mockPipeline.hset.mockReturnThis()
    mockPipeline.zremrangebyrank.mockReturnThis()
    mockPipeline.exec.mockResolvedValue([])
    mockClient.hget.mockResolvedValue(null)
    mockClient.hmget.mockResolvedValue([])
    config.claude.codeVersion = originalCodeVersion
  })

  afterAll(() => {
    config.claude.codeVersion = originalCodeVersion
  })

  test('bumps old Claude Code identities to the minimum supported version', () => {
    expect(
      userAgentPoolService.normalizeClaudeCodeUserAgent('claude-cli/2.1.151 (external, cli)')
    ).toBe('claude-cli/2.1.321 (external, cli)')
  })

  test('uses an explicitly configured Claude Code version as the source of truth', () => {
    config.claude.codeVersion = '2.1.350'
    expect(
      userAgentPoolService.normalizeClaudeCodeUserAgent('claude-cli/2.1.321 (external, cli)')
    ).toBe('claude-cli/2.1.350 (external, cli)')
  })

  test.each([
    ['client/1.0 (Windows NT 10.0; Win64; x64)', 'windows'],
    ['client/1.0 (Macintosh; Intel Mac OS X 14_5)', 'mac'],
    ['client/1.0 (X11; Linux x86_64)', 'linux'],
    ['claude-cli/2.1.0 (external, cli)', 'unknown']
  ])('detects %s as %s', (userAgent, platform) => {
    expect(userAgentPoolService.detectPlatform(userAgent)).toBe(platform)
  })

  test('records the latest observation in a bounded Redis sorted set', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1775577600000)
    const userAgent = 'claude-cli/2.1.321 (external, cli, linux, x64)'

    await expect(userAgentPoolService.recordUserAgent(userAgent)).resolves.toEqual({
      userAgent,
      platform: 'linux',
      stainlessFingerprint: {},
      detectionSource: 'user_agent',
      lastSeenAt: 1775577600000
    })
    expect(mockPipeline.zadd).toHaveBeenCalledWith(USER_AGENT_POOL_KEY, 1775577600000, userAgent)
    expect(mockPipeline.hset).toHaveBeenCalledWith(
      USER_AGENT_POOL_METADATA_KEY,
      userAgent,
      expect.any(String)
    )
    expect(mockPipeline.zremrangebyrank).toHaveBeenCalledWith(USER_AGENT_POOL_KEY, 0, -201)
    expect(mockPipeline.exec).toHaveBeenCalled()

    now.mockRestore()
  })

  test('does not add browser or gateway user agents to the assignable pool', async () => {
    await expect(userAgentPoolService.recordUserAgent('Go-http-client/2.0')).resolves.toBeNull()
    await expect(
      userAgentPoolService.recordUserAgent('Mozilla/5.0 (Macintosh)')
    ).resolves.toBeNull()
    expect(mockClient.pipeline).not.toHaveBeenCalled()
  })

  test('assigns the most recently observed user agent', async () => {
    mockClient.zrevrange.mockResolvedValue([
      'claude-cli/2.2.0 (external, cli, darwin, arm64)',
      '1775577600000'
    ])

    await expect(
      userAgentPoolService.assignLatestUserAgent('claude-cli/fallback')
    ).resolves.toEqual({
      userAgent: 'claude-cli/2.2.0 (external, cli, darwin, arm64)',
      platform: 'mac',
      stainlessFingerprint: {},
      detectionSource: 'user_agent',
      lastSeenAt: 1775577600000
    })
  })

  test('uses the current Claude Code version when the pool is empty', async () => {
    mockClient.zrevrange.mockResolvedValue([])

    await expect(
      userAgentPoolService.assignLatestUserAgent(userAgentPoolService.DEFAULT_CLAUDE_USER_AGENT)
    ).resolves.toEqual({
      userAgent: 'claude-cli/2.1.321 (external, cli)',
      platform: 'unknown',
      stainlessFingerprint: {},
      detectionSource: 'fallback_default',
      lastSeenAt: null
    })
  })

  test('lists recent user agents with platform and last-seen metadata', async () => {
    mockClient.zrevrange.mockResolvedValue([
      'claude-cli/2.2.0 (external, cli, windows, x64)',
      '1775577600000',
      'claude-cli/2.1.321 (external, cli, linux, x64)',
      '1775577500000'
    ])
    mockClient.hmget.mockResolvedValue([null, null])

    await expect(userAgentPoolService.listRecentUserAgents(2)).resolves.toEqual([
      {
        userAgent: 'claude-cli/2.2.0 (external, cli, windows, x64)',
        platform: 'windows',
        stainlessFingerprint: {},
        detectionSource: 'user_agent',
        lastSeenAt: 1775577600000
      },
      {
        userAgent: 'claude-cli/2.1.321 (external, cli, linux, x64)',
        platform: 'linux',
        stainlessFingerprint: {},
        detectionSource: 'user_agent',
        lastSeenAt: 1775577500000
      }
    ])
    expect(mockClient.zrevrange).toHaveBeenCalledWith(USER_AGENT_POOL_KEY, 0, 1, 'WITHSCORES')
  })

  test('uses Stainless OS and stores the complete fingerprint metadata', async () => {
    const userAgent = 'claude-cli/2.1.321 (external, cli)'
    const headers = {
      'user-agent': userAgent,
      'x-stainless-retry-count': '0',
      'x-stainless-timeout': '600',
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '0.94.0',
      'x-stainless-os': 'MacOS',
      'x-stainless-arch': 'arm64',
      'x-stainless-runtime': 'node',
      'x-stainless-runtime-version': 'v24.3.0'
    }

    const captured = await userAgentPoolService.recordUserAgent(userAgent, headers)

    expect(captured).toMatchObject({
      userAgent,
      platform: 'mac',
      detectionSource: 'stainless_headers',
      stainlessFingerprint: {
        'x-stainless-os': 'MacOS',
        'x-stainless-arch': 'arm64'
      }
    })
  })

  test('detects third-party claude-*-3p markers while preserving first-party claude-vscode', () => {
    expect(userAgentPoolService.hasClaudeThirdPartyMarker('claude-desktop-3p')).toBe(true)
    expect(userAgentPoolService.hasClaudeThirdPartyMarker('CLAUDE-VSCODE-3P')).toBe(true)
    expect(userAgentPoolService.hasClaudeThirdPartyMarker('claude-desktop-3p/2.1.330')).toBe(true)
    expect(
      userAgentPoolService.hasClaudeThirdPartyMarker(
        'claude-cli/2.1.330 (external, claude-code-jetbrains-3p)'
      )
    ).toBe(true)
    expect(userAgentPoolService.hasClaudeThirdPartyMarker('claude-vscode')).toBe(false)
    expect(
      userAgentPoolService.hasClaudeThirdPartyMarker('claude-cli/2.1.330 (external, claude-vscode)')
    ).toBe(false)
  })

  test('validates plausible 3-part Claude CLI semver versions', () => {
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('1.0.102')).toBe(true)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('2.1.330')).toBe(true)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('9.99.0')).toBe(true)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('0.0.0')).toBe(false)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('999.0.0')).toBe(false)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('2.1.330-local')).toBe(false)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('2.1.220-dev')).toBe(false)
    expect(userAgentPoolService.isPlausibleClaudeCliVersion('')).toBe(false)
  })

  test('sanitizes 3p markers and implausible claude-cli versions for OAuth requests', () => {
    expect(userAgentPoolService.sanitizeClaudeOAuthUserAgent('')).toBe('')
    expect(userAgentPoolService.sanitizeClaudeOAuthUserAgent(null)).toBe('')
    expect(
      userAgentPoolService.sanitizeClaudeOAuthUserAgent(
        'claude-cli/2.1.350 (external, claude-desktop-3p)'
      )
    ).toBe('claude-cli/2.1.350 (external, cli)')
    expect(userAgentPoolService.sanitizeClaudeOAuthUserAgent('claude-desktop-3p/2.1.350')).toBe(
      'claude-cli/2.1.321 (external, cli)'
    )
    expect(
      userAgentPoolService.sanitizeClaudeOAuthUserAgent('claude-cli/999.0.0 (external, cli)')
    ).toBe('claude-cli/2.1.321 (external, cli)')
    expect(
      userAgentPoolService.sanitizeClaudeOAuthUserAgent('claude-cli/2.1.330-local (external, cli)')
    ).toBe('claude-cli/2.1.321 (external, cli)')
    expect(
      userAgentPoolService.sanitizeClaudeOAuthUserAgent(
        'claude-cli/2.1.350 (external, claude-vscode)'
      )
    ).toBe('claude-cli/2.1.350 (external, claude-vscode)')
  })

  test('rejects 3p markers and implausible CLI versions before recording to Redis', async () => {
    await expect(
      userAgentPoolService.recordUserAgent('claude-cli/2.1.350 (external, claude-desktop-3p)')
    ).resolves.toBeNull()
    await expect(
      userAgentPoolService.recordUserAgent('claude-desktop-3p/2.1.350')
    ).resolves.toBeNull()
    await expect(
      userAgentPoolService.recordUserAgent('claude-cli/999.0.0 (external, cli)')
    ).resolves.toBeNull()
    await expect(
      userAgentPoolService.recordUserAgent('claude-cli/0.0.0 (external, cli)')
    ).resolves.toBeNull()
    await expect(
      userAgentPoolService.recordUserAgent('claude-cli/2.1.330-local (external, cli)')
    ).resolves.toBeNull()
    expect(mockClient.pipeline).not.toHaveBeenCalled()
  })

  test('self-heals previously poisoned pool entries when reading latest or recent UAs', async () => {
    mockClient.zrevrange.mockResolvedValueOnce([
      'claude-cli/2.1.350 (external, claude-desktop-3p)',
      '1775577600000'
    ])
    await expect(userAgentPoolService.getLatestUserAgent()).resolves.toMatchObject({
      userAgent: 'claude-cli/2.1.350 (external, cli)',
      lastSeenAt: 1775577600000
    })

    mockClient.zrevrange.mockResolvedValueOnce([
      'claude-cli/999.0.0 (external, cli)',
      '1775577600000',
      'claude-cli/2.1.340 (external, CLAUDE-VSCODE-3P)',
      '1775577500000'
    ])
    mockClient.hmget.mockResolvedValueOnce([null, null])
    await expect(userAgentPoolService.listRecentUserAgents(2)).resolves.toEqual([
      {
        userAgent: 'claude-cli/2.1.321 (external, cli)',
        platform: 'unknown',
        stainlessFingerprint: {},
        detectionSource: 'user_agent',
        lastSeenAt: 1775577600000
      },
      {
        userAgent: 'claude-cli/2.1.340 (external, cli)',
        platform: 'unknown',
        stainlessFingerprint: {},
        detectionSource: 'user_agent',
        lastSeenAt: 1775577500000
      }
    ])
  })
})
