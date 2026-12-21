jest.mock('../src/models/redis', () => ({ getClient: jest.fn(), getClientSafe: jest.fn() }))
jest.mock('../config/config', () => ({ logging: { dirname: 'logs' } }), { virtual: true })

describe('relay logging policy', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DISABLE_LOGGING: 'true',
      CLAUDE_UPSTREAM_LOG: 'true'
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('disabled loggers create no transports and still support health checks', () => {
    const logger = require('../src/utils/logger')
    const refresh = require('../src/utils/tokenRefreshLogger')
    const { createRelayLogger } = require('../src/utils/loggingPolicy')
    const createOptions = jest.fn()
    expect(createRelayLogger(createOptions).silent).toBe(true)
    expect(createOptions).not.toHaveBeenCalled()
    logger.security('test')
    logger.authDetail('test')
    logger.error('test')
    refresh.logRefreshStart('test', 'test')
    expect(logger.transports).toHaveLength(0)
    expect(refresh.logger.transports).toHaveLength(0)
    expect(logger.healthCheck().healthy).toBe(true)
  })

  test('disabling logs overrides upstream debug and prevents dump writes', async () => {
    const upstream = require('../src/utils/upstreamRequestLogger')
    const { safeRotatingAppend } = require('../src/utils/safeRotatingAppend')
    const append = jest.spyOn(require('fs/promises'), 'appendFile').mockResolvedValue()
    const appendSync = jest.spyOn(require('fs'), 'appendFileSync').mockImplementation(() => {})
    expect(upstream.isEnabled()).toBe(false)
    upstream.logUpstreamRequest({})
    await safeRotatingAppend('test.jsonl', 'test')
    expect(append).not.toHaveBeenCalled()
    expect(appendSync).not.toHaveBeenCalled()
  })

  test('request detail settings are overridden without changing saved preferences', async () => {
    const redis = require('../src/models/redis')
    const service = require('../src/services/claudeRelayConfigService')
    const saved = { requestDetailCaptureEnabled: true, requestDetailBodyPreviewEnabled: true }
    const client = { get: jest.fn().mockResolvedValue(JSON.stringify(saved)), set: jest.fn() }
    redis.getClient.mockReturnValue(client)
    redis.getClientSafe.mockReturnValue(client)
    const disabled = { requestDetailCaptureEnabled: false, requestDetailBodyPreviewEnabled: false }
    expect(await service.getConfig()).toMatchObject(disabled)
    expect(await service.updateConfig({ requestDetailRetentionHours: 8 }, 'test')).toMatchObject(
      disabled
    )
    expect(JSON.parse(client.set.mock.calls[0][1])).toMatchObject(saved)
    process.env.DISABLE_LOGGING = 'false'
    expect(await service.getConfig()).toMatchObject(saved)
  })

  test('logging stays enabled by default and upstream logging remains opt-in', () => {
    delete process.env.DISABLE_LOGGING
    const { createRelayLogger } = require('../src/utils/loggingPolicy')
    const upstream = require('../src/utils/upstreamRequestLogger')
    const createOptions = jest.fn(() => ({ level: 'warn' }))
    expect(createRelayLogger(createOptions).level).toBe('warn')
    expect(upstream.isEnabled()).toBe(true)
    delete process.env.CLAUDE_UPSTREAM_LOG
    expect(upstream.isEnabled()).toBe(false)
  })
})
