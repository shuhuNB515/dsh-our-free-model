import assert from 'node:assert/strict'
import { ACCOUNT_ERROR_CODES } from '../src/accounts/core/errors.js'
import { createOpenAiChatChannel } from '../src/accounts/core/openai-chat-channel.js'

const sse = frames => new Response(
  frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
)

const collect = async iterable => {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

const nowMs = 10_000
const cooldownMs = 60_000

// 1. Cooldown-worthy in-band error before any output must record model cooldown.
{
  const marked = []
  const channel = createOpenAiChatChannel({
    provider: 'fixture',
    chatUrl: 'https://fixture.invalid/chat',
    defaultCredentialRef: 'fixture',
    headers: () => ({}),
    classifyHttp: () => 'quota',
    classifyInBand: () => 'quota',
    shouldRotate: () => true,
    recordsCooldown: () => true,
    errorCode: () => ACCOUNT_ERROR_CODES.QUOTA_EXCEEDED,
    cooldownMs,
    deps: {
      now: () => nowMs,
      credentials: { resolve: async () => ({ value: '{}' }) },
      credentialRef: value => value,
      accountPool: {
        getAvailableAccount: async () => ({ entry: { id: 'acc-1' }, credential: {} }),
        updateModelRateLimit: async (...args) => { marked.push(args) },
      },
      fetch: async () => sse([{ error: { message: 'quota exhausted' } }]),
    },
  })

  await assert.rejects(
    collect(channel.stream({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] })),
    error => error.code === ACCOUNT_ERROR_CODES.QUEUE,
  )
  assert.deepEqual(marked, [['acc-1', 'm1', nowMs + cooldownMs]])
}

// 2. Non-cooldown-worthy rotatable in-band error must not record a cooldown.
{
  const marked = []
  const channel = createOpenAiChatChannel({
    provider: 'fixture',
    chatUrl: 'https://fixture.invalid/chat',
    defaultCredentialRef: 'fixture',
    headers: () => ({}),
    classifyHttp: () => 'server',
    classifyInBand: () => 'server',
    shouldRotate: () => true,
    recordsCooldown: () => false,
    errorCode: () => ACCOUNT_ERROR_CODES.SERVER,
    cooldownMs,
    deps: {
      now: () => nowMs,
      credentials: { resolve: async () => ({ value: '{}' }) },
      credentialRef: value => value,
      accountPool: {
        getAvailableAccount: async () => ({ entry: { id: 'acc-1' }, credential: {} }),
        updateModelRateLimit: async (...args) => { marked.push(args) },
      },
      fetch: async () => sse([{ error: { message: 'temporary server error' } }]),
    },
  })

  await assert.rejects(
    collect(channel.stream({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] })),
    error => error.code === ACCOUNT_ERROR_CODES.QUEUE,
  )
  assert.deepEqual(marked, [])
}

// 3. After output is delivered, an in-band error surfaces directly without recording a cooldown.
{
  const marked = []
  const channel = createOpenAiChatChannel({
    provider: 'fixture',
    chatUrl: 'https://fixture.invalid/chat',
    defaultCredentialRef: 'fixture',
    headers: () => ({}),
    classifyHttp: () => 'quota',
    classifyInBand: () => 'quota',
    shouldRotate: () => true,
    recordsCooldown: () => true,
    errorCode: () => ACCOUNT_ERROR_CODES.QUOTA_EXCEEDED,
    cooldownMs,
    deps: {
      now: () => nowMs,
      credentials: { resolve: async () => ({ value: '{}' }) },
      credentialRef: value => value,
      accountPool: {
        getAvailableAccount: async () => ({ entry: { id: 'acc-1' }, credential: {} }),
        updateModelRateLimit: async (...args) => { marked.push(args) },
      },
      fetch: async () => sse([
        { choices: [{ delta: { content: 'partial' } }] },
        { error: { message: 'quota exhausted' } },
      ]),
    },
  })

  await assert.rejects(
    collect(channel.stream({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] })),
    error => error.code === ACCOUNT_ERROR_CODES.QUOTA_EXCEEDED,
  )
  assert.deepEqual(marked, [])
}

console.log('ok openai-chat-channel-inband-cooldown-test: 3 cases passed')
