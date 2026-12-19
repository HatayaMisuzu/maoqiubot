const { Ajv } = require('ajv')

const ajv = new Ajv({ strict: false, ownProperties: true, allErrors: false })

const safeId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[\\w-]{1,64}$' }
const safeProfileId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[\\w.-]{1,64}$' }
const safeText = (minLength, maxLength) => ({
  type: 'string',
  minLength,
  maxLength,
  pattern: '^[^\\r\\n\\u0000]*$'
})

const schemas = {
  'connector:settings': null,
  'connector:restart': null,
  'connector:hermes-discover': null,
  'connector:antigravity-discover': null,
  'connector:save': {
    type: 'object',
    additionalProperties: false,
    required: ['adapterKey', 'id', 'name', 'command', 'workspaceRef', 'profileId'],
    properties: {
      adapterKey: { enum: ['codex', 'dsh', 'hermes', 'antigravity'] },
      id: safeId,
      name: safeText(1, 200),
      command: safeText(1, 1000),
      workspaceRef: safeText(1, 1000),
      profileId: safeProfileId,
      configurationHome: safeText(0, 1000),
      codexProviderMode: { enum: ['official', 'native'] },
      sourceId: safeId
    }
  },
  'connector:codex-provider': {
    type: 'object',
    additionalProperties: false,
    required: ['instanceId', 'codexProviderMode'],
    properties: {
      instanceId: safeId,
      codexProviderMode: { enum: ['official', 'native'] },
      confirmationToken: safeText(1, 128)
    }
  },
  'connector:hermes-probe': {
    type: 'object',
    additionalProperties: false,
    required: ['command', 'configurationHome', 'profileId'],
    properties: {
      instanceId: safeId,
      name: safeText(0, 200),
      command: safeText(1, 1000),
      configurationHome: safeText(1, 1000),
      profileId: safeProfileId,
      found: { type: 'boolean' }
    }
  },
  'connector:antigravity-probe': {
    type: 'object',
    additionalProperties: false,
    required: ['command', 'configurationHome', 'profileId'],
    properties: {
      instanceId: safeId,
      name: safeText(0, 200),
      command: safeText(1, 1000),
      configurationHome: safeText(1, 1000),
      profileId: safeProfileId,
      found: { type: 'boolean' }
    }
  },
  'connector:worktree': {
    type: 'object',
    additionalProperties: false,
    required: ['sourceId', 'instanceId'],
    properties: {
      sourceId: safeId,
      instanceId: safeId
    }
  },
  'agent-manager:monitor': {
    type: 'object',
    additionalProperties: false,
    properties: {
      days: { type: 'integer', minimum: 1, maximum: 365 }
    }
  },
  'agent-manager:quota': safeId,
  'workbench:theme': { enum: ['light', 'dark'] }
}

const validators = Object.fromEntries(Object.entries(schemas).map(([channel, schema]) => [channel, schema ? ajv.compile(schema) : null]))

function validateIpcPayload(channel, value) {
  if (!Object.hasOwn(validators, channel)) {
    throw Error('未注册的桌面 IPC 通道：' + channel)
  }
  const validate = validators[channel]
  if (!validate) {
    if (value !== undefined) throw Error(`IPC 通道 ${channel} 不接受参数`)
    return undefined
  }
  if (channel === 'agent-manager:monitor' && value === undefined) {
    return undefined
  }
  if (!validate(value)) {
    const detail = validate.errors?.[0]?.instancePath || '参数格式'
    throw Error(`IPC 通道 ${channel} 参数校验失败（${detail}）`)
  }
  return value
}

module.exports = { validateIpcPayload }
