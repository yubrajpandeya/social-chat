import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
  isBlockedDestinationError: () => false,
}))
import { generateReply, parseGeneration } from './generate'
import { AiError, type AiConfig } from './types'
import { validateAiCredentials } from './validate'
import * as ssrf from '@/lib/webhooks/ssrf'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    })
  })

  it('strips every handoff marker and extracts the first validated department and language', () => {
    expect(parseGeneration('Huss hajur. [[HANDOFF:technical:roman-ne]] [[HANDOFF:arbitrary]]')).toEqual({
      text: 'Huss hajur.', handoff: true, handoffDepartment: 'technical', handoffLanguage: 'roman-ne', usage: null,
    })
  })

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    })
  })
})

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})


describe('generateReply — OpenAI-compatible', () => {
  it.each([
    {
      baseUrl: 'https://llm.sipalu.ai/v1',
      endpoint: 'https://llm.sipalu.ai/v1/chat/completions',
      model: 'sipalu-one',
    },
    {
      baseUrl: 'https://llm.sipalu.ai/v1/chat/completions/',
      endpoint: 'https://llm.sipalu.ai/v1/chat/completions',
      model: 'custom-model',
    },
    {
      baseUrl: 'https://llm.example.com/v1',
      endpoint: 'https://llm.example.com/v1/chat/completions',
      model: 'sipalu-one',
    },
  ])('sends the Sipalu One vLLM request for $baseUrl and $model', async ({ baseUrl, endpoint, model }) => {
    vi.spyOn(ssrf, 'isDeliverableUrl').mockResolvedValueOnce(true)
    const fetchMock = vi.mocked(fetch).mockResolvedValue(
      okResponse({ choices: [{ message: { content: 'Check the error log.' } }] }),
    )

    const messages = [
      { role: 'user', content: 'My site is down.' },
      { role: 'assistant', content: 'What error do you see?' },
      { role: 'user', content: 'HTTP 500.' },
    ] as const
    const result = await generateReply({
      config: config({ provider: 'openai_compatible', model, baseUrl, apiKey: 'vllm-test-key' }),
      systemPrompt: 'You are a Bisup hosting support assistant.',
      messages: [...messages],
    })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe(endpoint)
    expect(opts).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer vllm-test-key', 'Content-Type': 'application/json' },
    })
    expect(JSON.parse(String(opts?.body))).toEqual({
      model,
      messages: [{ role: 'system', content: 'You are a Bisup hosting support assistant.' }, ...messages],
      stream: false,
      max_tokens: 1024,
      chat_template_kwargs: { enable_thinking: false },
    })
    expect(result.text).toBe('Check the error log.')
  })

  it('uses the configured endpoint and max_tokens', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: 'Gateway reply' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'llama-3.3-70b',
        baseUrl: 'https://8.8.8.8/v1/',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(result).toEqual({
      text: 'Gateway reply',
      handoff: false,
      usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 },
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe('https://8.8.8.8/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
    expect(JSON.parse(opts.body)).toEqual({
      model: 'llama-3.3-70b',
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Hi' }],
      stream: false,
      max_tokens: 1024,
    })
    expect(opts.redirect).toBe('manual')
  })

  it('blocks private hosts unless the operator explicitly allow-lists them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    try {
      await expect(
        generateReply({
          config: config({
            provider: 'openai_compatible',
            baseUrl: 'https://127.0.0.1:11434/v1',
          }),
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_url', status: 400 })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('allows an operator-approved private host', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Local reply' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      const result = await generateReply({
        config: config({
          provider: 'openai_compatible',
          model: 'llama3.2',
          baseUrl: 'http://127.0.0.1:11434/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
      expect(result.text).toBe('Local reply')
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('does not follow redirects', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config({
          provider: 'openai_compatible',
          baseUrl: 'https://8.8.8.8/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'provider_error' })

    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
  })
})

describe('Sipalu One final replies', () => {
  const sipaluConfig = config({
    provider: 'openai_compatible',
    model: 'sipalu-one',
    baseUrl: 'https://llm.sipalu.ai/v1',
    apiKey: 'private-api-key',
  })
  const supportRequest = {
    config: sipaluConfig,
    systemPrompt: 'You are a hosting support assistant.',
    messages: [{ role: 'user' as const, content: 'private customer message' }],
  }

  beforeEach(() => {
    vi.spyOn(ssrf, 'isDeliverableUrl').mockResolvedValueOnce(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('retries token exhaustion within the original deadline and reports usage from both attempts', async () => {
    const fetchMock = vi.mocked(fetch)
      .mockResolvedValueOnce(okResponse({
        choices: [{ finish_reason: 'length', message: { content: null, reasoning: 'private reasoning' } }],
        usage: { prompt_tokens: 70, completion_tokens: 1024, total_tokens: 1094 },
      }))
      .mockResolvedValueOnce(okResponse({
        choices: [{ finish_reason: 'stop', message: { content: 'Check the error log.' } }],
        usage: { prompt_tokens: 81, completion_tokens: 5, total_tokens: 86 },
      }))

    await expect(generateReply(supportRequest)).resolves.toEqual({
      text: 'Check the error log.',
      handoff: false,
      usage: { promptTokens: 151, completionTokens: 1029, totalTokens: 1180 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [, first] = fetchMock.mock.calls[0]
    const [, retry] = fetchMock.mock.calls[1]
    expect(retry?.signal).toBe(first?.signal)
    const retryBody = JSON.parse(String(retry?.body))
    expect(retryBody).toMatchObject({
      max_tokens: 1024,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: expect.stringContaining('Output only the final reply.') },
        supportRequest.messages[0],
      ],
    })
    expect(String(retry?.body)).not.toContain('private reasoning')
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[ai/sipalu-one] No final reply', {
      attempt: 1,
      code: 'output_token_limit',
      finishReason: 'length',
      hasReasoning: true,
      promptTokens: 70,
      completionTokens: 1024,
      maxTokens: 1024,
      willRetry: true,
    })
  })

  it.each([
    {
      label: 'legacy reasoning field',
      payload: { choices: [{ finish_reason: 'stop', message: { content: null, reasoning_content: 'private reasoning' } }] },
      code: 'reasoning_only_response',
    },
    {
      label: 'reasoning token details',
      payload: {
        choices: [{ message: { content: '' } }],
        usage: { completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 30 } },
      },
      code: 'reasoning_only_response',
    },
    {
      label: 'unclosed thinking tag',
      payload: { choices: [{ message: { content: '<think>private reasoning [[HANDOFF]]' } }] },
      code: 'reasoning_only_response',
    },
    {
      label: 'completion budget reached without finish_reason',
      payload: { choices: [{ message: { content: null } }], usage: { completion_tokens: 1024 } },
      code: 'output_token_limit',
    },
    {
      label: 'truncated Qwen reasoning without tags in the content field',
      payload: { choices: [{ finish_reason: 'length', message: { content: 'private reasoning [[HANDOFF]]' } }] },
      code: 'output_token_limit',
    },
  ])('stops after one retry for $label', async ({ payload, code }) => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(okResponse(payload))

    await expect(generateReply(supportRequest)).rejects.toMatchObject({ code })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenLastCalledWith('[ai/sipalu-one] No final reply', expect.objectContaining({
      attempt: 2,
      code,
      willRetry: false,
    }))
  })

  it.each([
    ['a genuine empty reply', 'stop', {}],
    ['filtered output', 'content_filter', { reasoning: 'private reasoning' }],
    ['a tool call', 'tool_calls', {}],
    ['an unexpected finish reason', 'private finish reason', {}],
  ] as const)('skips a retry for %s', async (_label, finishReason, message) => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(okResponse({
      choices: [{ finish_reason: finishReason, message: { content: ' ', ...message } }],
      usage: { prompt_tokens: 2000, completion_tokens: 0, total_tokens: 2000 },
    }))

    await expect(generateReply(supportRequest)).rejects.toMatchObject({
      code: 'reasoning' in message ? 'reasoning_only_response' : 'empty_response',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private')
  })

  it.each([
    'Check the error log.',
    '<think>private reasoning [[HANDOFF]]</think>Check the error log.',
    'private reasoning [[HANDOFF]]</think>Check the error log.',
  ])('returns only the final text when reasoning accompanies the reply', async (content) => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(okResponse({
      choices: [{ message: { content, reasoning: 'private reasoning [[HANDOFF]]' } }],
    }))

    await expect(generateReply(supportRequest)).resolves.toMatchObject({ text: 'Check the error log.', handoff: false })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('keeps provider HTTP errors private and skips the retry', async () => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(new Response(
      JSON.stringify({ error: { message: 'private-api-key, private customer message, private reasoning' } }),
      { status: 401 },
    ))

    await expect(generateReply(supportRequest)).rejects.toMatchObject({
      code: 'invalid_key',
      message: expect.not.stringContaining('private'),
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('tests credentials with a synthetic support request using the same generation path', async () => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(okResponse({
      choices: [{ message: { content: 'Start by checking your hosting error log.' } }],
    }))
    await validateAiCredentials({ ...sipaluConfig, systemPrompt: 'private workspace prompt' })

    const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(requestBody).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: expect.stringContaining('Write the next reply') },
        { role: 'user', content: expect.stringContaining('HTTP 500') },
      ],
    })
    expect(JSON.stringify(requestBody)).not.toContain('private workspace prompt')
  })
})
