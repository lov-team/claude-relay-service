const crypto = require('crypto')
const metadataUserIdHelper = require('./metadataUserIdHelper')

const REFUSAL_SESSION_BLOCKED_MARKER = 'session is blocked after a refusal'

const SAFEGUARD_EXCLUSION_MARKERS = Object.freeze([
  'organization has been disabled',
  'account has been disabled',
  'organization has been suspended',
  'account has been suspended',
  'oauth authentication is currently not allowed',
  'credit balance',
  'identity verification is required',
  'updated consumer terms',
  'only authorized for use with claude code',
  'operation not allowed',
  'model use case details have not been submitted',
  'unrecognized request argument',
  'unknown parameter',
  'unsupported parameter',
  'unexpected parameter',
  'invalid parameter',
  'invalid value',
  'unrecognized parameter',
  'extra inputs are not permitted',
  'field required',
  'invalid schema'
])

const SAFEGUARD_ERROR_CODES = new Set([
  'cyber_policy',
  'content_filter',
  'contentfilter',
  'content_policy_violation',
  'policy_error',
  'safeguard',
  'safeguards'
])

const SAFEGUARD_MESSAGE_MARKERS = Object.freeze([
  'triggered cyber-related safeguards',
  'cyber-related safeguards',
  'triggered bio-related safeguards',
  'bio-related safeguards',
  'safeguards flagged this',
  'cyber verification program',
  'claude.com/form/cyber-use-case',
  'violate our usage policy',
  'violates our usage policy',
  "violate anthropic's usage policy",
  "violates anthropic's usage policy",
  'anthropic.com/legal/aup',
  'blocked by content filtering policy',
  'blocked by our safety systems',
  'rejected by our safety systems',
  'flagged by our safety systems'
])

const SESSION_ID_HEADERS = Object.freeze([
  'x-claude-code-session-id',
  'x-session-id',
  'session-id',
  'conversation-id'
])

const MAX_REDACTED_EVIDENCE_LENGTH = 1000

function normalizeApostrophes(text) {
  return String(text || '').replace(/[\u2018\u2019]/g, "'")
}

function redactObjectTokens(value) {
  if (Array.isArray(value)) {
    return value.map(redactObjectTokens)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  const copy = {}
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase() === 'fallback_credit_token') {
      copy[key] = '[REDACTED]'
    } else {
      copy[key] = redactObjectTokens(item)
    }
  }
  return copy
}

function redactSafeguardEvidence(payload, maxLength = MAX_REDACTED_EVIDENCE_LENGTH) {
  if (payload === null || payload === undefined) {
    return ''
  }

  let serialized = ''
  if (typeof payload === 'object') {
    try {
      serialized = JSON.stringify(redactObjectTokens(payload))
    } catch {
      serialized = String(payload)
    }
  } else {
    const rawStr = String(payload)
    const trimmed = rawStr.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        serialized = JSON.stringify(redactObjectTokens(JSON.parse(trimmed)))
      } catch {
        serialized = rawStr
      }
    } else {
      serialized = rawStr
    }
  }

  const redacted = serialized
    .replace(/("fallback_credit_token"\s*:\s*)("[^"]*"|'[^']*'|[^,\s}\]]+)/gi, '$1"[REDACTED]"')
    .replace(/(fallback_credit_token\s*[=:]\s*)([^\s&;,}"']+)/gi, '$1[REDACTED]')

  return redacted.slice(0, maxLength)
}

function tryParseJsonObject(text) {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function extractParsedPayloads(body) {
  if (!body) {
    return []
  }
  if (typeof body === 'object') {
    return [body]
  }
  if (typeof body !== 'string') {
    return []
  }

  const trimmed = body.trim()
  if (!trimmed) {
    return []
  }

  if (trimmed.startsWith('{')) {
    const parsed = tryParseJsonObject(trimmed)
    if (parsed) {
      return [parsed]
    }
  }

  const objects = []
  for (const line of trimmed.split('\n')) {
    const stripped = line.trim()
    if (!stripped.startsWith('data:')) {
      continue
    }
    const jsonCandidate = stripped.slice(5).trim()
    if (!jsonCandidate || jsonCandidate === '[DONE]' || !jsonCandidate.startsWith('{')) {
      continue
    }
    const parsed = tryParseJsonObject(jsonCandidate)
    if (parsed) {
      objects.push(parsed)
    }
  }
  return objects
}

function extractEnvelopeFields(obj) {
  if (!obj || typeof obj !== 'object') {
    return null
  }
  const nestedError = obj.error && typeof obj.error === 'object' ? obj.error : null
  const isErrorEnvelope =
    obj.type === 'error' ||
    Boolean(nestedError) ||
    (typeof obj.error === 'string' && obj.error.trim().length > 0)

  const param = nestedError?.param ?? obj.param ?? null
  const hasParam =
    typeof param === 'string' ? param.trim().length > 0 : param !== null && param !== undefined

  const errorType = String(nestedError?.type || (obj.type === 'error' ? '' : obj.type) || '').trim()
  const errorCode = String(
    nestedError?.code || obj.code || (nestedError?.type ? nestedError.type : '') || ''
  ).trim()
  const message = String(
    nestedError?.message || obj.message || (typeof obj.error === 'string' ? obj.error : '') || ''
  ).trim()

  return {
    isErrorEnvelope,
    hasParam,
    errorType,
    errorCode,
    message
  }
}

function inferSafeguardCategory(lowerCode, lowerType, matchedMarker) {
  if (
    lowerCode === 'cyber_policy' ||
    lowerType === 'cyber_policy' ||
    (matchedMarker && matchedMarker.includes('cyber'))
  ) {
    return 'cyber_safeguard'
  }
  if (matchedMarker && matchedMarker.includes('bio')) {
    return 'bio_safeguard'
  }
  if (
    matchedMarker &&
    (matchedMarker.includes('usage policy') || matchedMarker.includes('anthropic.com/legal/aup'))
  ) {
    return 'usage_policy'
  }
  if (
    lowerCode.includes('content') ||
    lowerType.includes('content') ||
    (matchedMarker &&
      (matchedMarker.includes('content filtering') || matchedMarker.includes('safety systems')))
  ) {
    return 'content_filter'
  }
  return lowerCode || lowerType || 'claude_safeguard'
}

function classifyEnvelopeForSafeguard(status, fields) {
  if (!fields || fields.hasParam) {
    return null
  }
  if (status === 200 && !fields.isErrorEnvelope) {
    return null
  }

  const lowerMsg = normalizeApostrophes(fields.message).toLowerCase()
  const lowerCode = fields.errorCode.toLowerCase()
  const lowerType = fields.errorType.toLowerCase()

  if (lowerMsg && SAFEGUARD_EXCLUSION_MARKERS.some((marker) => lowerMsg.includes(marker))) {
    return null
  }

  const matchedCode = SAFEGUARD_ERROR_CODES.has(lowerCode) || SAFEGUARD_ERROR_CODES.has(lowerType)
  const matchedMarker = SAFEGUARD_MESSAGE_MARKERS.find((marker) => lowerMsg.includes(marker))

  if (!matchedCode && !matchedMarker) {
    return null
  }

  return {
    blocked: true,
    kind: 'claude_safeguard',
    category: inferSafeguardCategory(lowerCode, lowerType, matchedMarker),
    statusCode: status,
    message: fields.message.slice(0, 500) || 'Blocked by Claude Safeguard policy'
  }
}

function classifyClaudeSafeguardOutcome({ statusCode, body } = {}) {
  const status = Number(statusCode) || 0
  const parsedPayloads = extractParsedPayloads(body)
  const rawText =
    typeof body === 'string' ? body : body && typeof body === 'object' ? JSON.stringify(body) : ''
  const lowerRaw = normalizeApostrophes(rawText).toLowerCase()

  if (status === 403) {
    for (const obj of parsedPayloads) {
      const fields = extractEnvelopeFields(obj)
      if (
        fields &&
        normalizeApostrophes(fields.message).toLowerCase().includes(REFUSAL_SESSION_BLOCKED_MARKER)
      ) {
        return {
          blocked: true,
          kind: 'refusal_session_blocked',
          category: 'refusal_session_blocked',
          statusCode: 403,
          message: fields.message.slice(0, 500)
        }
      }
    }
    if (lowerRaw.includes(REFUSAL_SESSION_BLOCKED_MARKER)) {
      return {
        blocked: true,
        kind: 'refusal_session_blocked',
        category: 'refusal_session_blocked',
        statusCode: 403,
        message: rawText.trim().slice(0, 500)
      }
    }
  }

  if (status === 400 || status === 403 || status === 200) {
    for (const obj of parsedPayloads) {
      const fields = extractEnvelopeFields(obj)
      const verdict = classifyEnvelopeForSafeguard(status, fields)
      if (verdict) {
        return verdict
      }
    }

    if ((status === 400 || status === 403) && parsedPayloads.length === 0 && rawText.trim()) {
      const verdict = classifyEnvelopeForSafeguard(status, {
        isErrorEnvelope: true,
        hasParam: false,
        errorType: '',
        errorCode: '',
        message: rawText.trim()
      })
      if (verdict) {
        return verdict
      }
    }
  }

  for (const obj of parsedPayloads) {
    const stopReason =
      obj?.stop_reason || obj?.delta?.stop_reason || obj?.message?.stop_reason || ''
    if (typeof stopReason === 'string' && stopReason.trim().toLowerCase() === 'refusal') {
      return {
        blocked: true,
        kind: 'stop_reason_refusal',
        category: 'refusal',
        statusCode: status || 200,
        message: 'Model stopped with stop_reason=refusal'
      }
    }
  }

  return { blocked: false }
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== 'object') {
    return ''
  }
  const lower = targetName.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower && typeof headers[key] === 'string') {
      const trimmed = headers[key].trim()
      if (trimmed) {
        return trimmed
      }
    }
  }
  return ''
}

function summarizeMessageContentForHash(content) {
  if (typeof content === 'string') {
    return content.trim()
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === 'object')
      .map((part) => {
        if (part.type === 'text' && typeof part.text === 'string') {
          return `text:${part.text.trim()}`
        }
        if (part.type === 'tool_use') {
          return `tool_use:${part.name || ''}:${JSON.stringify(part.input ?? null)}`
        }
        if (part.type === 'tool_result') {
          const resultContent =
            typeof part.content === 'string'
              ? part.content.trim()
              : JSON.stringify(part.content ?? null)
          return `tool_result:${part.tool_use_id || ''}:${resultContent}`
        }
        return `${part.type || 'part'}:${typeof part.text === 'string' ? part.text.trim() : ''}`
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function computeConversationContentHash(requestBody) {
  if (!requestBody || typeof requestBody !== 'object') {
    return ''
  }

  let systemText = ''
  if (typeof requestBody.system === 'string') {
    systemText = requestBody.system.trim()
  } else if (Array.isArray(requestBody.system)) {
    systemText = requestBody.system
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join('\n')
  }

  let hasUserContent = false
  const messageEntries = []
  if (Array.isArray(requestBody.messages)) {
    for (const msg of requestBody.messages) {
      if (!msg || typeof msg !== 'object') {
        continue
      }
      const role = String(msg.role || 'unknown').trim()
      const summary = summarizeMessageContentForHash(msg.content)
      if (role === 'user' && summary) {
        hasUserContent = true
      }
      messageEntries.push(`${role}:${summary}`)
    }
  }

  if (!hasUserContent) {
    return ''
  }

  const seed = `${systemText}\n---\n${messageEntries.join('\n---\n')}`
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)
}

function sanitizeKeyToken(token) {
  return String(token || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 128)
}

function deriveSessionBlockKeys({
  apiKeyId = null,
  requestBody = null,
  clientHeaders = null
} = {}) {
  const owner = sanitizeKeyToken(apiKeyId || 'anon') || 'anon'
  const keys = []
  const addKey = (key) => {
    if (key && !keys.includes(key)) {
      keys.push(key)
    }
  }

  for (const headerName of SESSION_ID_HEADERS) {
    const headerSid = getHeaderCaseInsensitive(clientHeaders, headerName)
    if (headerSid) {
      addKey(`claude:session_block:${owner}:sid:${sanitizeKeyToken(headerSid)}`)
      break
    }
  }

  const metadataSid = metadataUserIdHelper.extractSessionId(requestBody?.metadata?.user_id)
  if (metadataSid) {
    addKey(`claude:session_block:${owner}:sid:${sanitizeKeyToken(metadataSid)}`)
  }

  if (keys.length > 0) {
    return keys
  }

  const contentHash = computeConversationContentHash(requestBody)
  if (contentHash) {
    addKey(`claude:session_block:${owner}:fp:${contentHash}`)
  }

  return keys
}

module.exports = {
  SAFEGUARD_EXCLUSION_MARKERS,
  SAFEGUARD_ERROR_CODES,
  SAFEGUARD_MESSAGE_MARKERS,
  classifyClaudeSafeguardOutcome,
  deriveSessionBlockKeys,
  redactSafeguardEvidence
}
