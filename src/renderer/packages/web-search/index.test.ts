import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the settings actions before importing the module under test
vi.mock('@/stores/settingActions', () => ({
  getExtensionSettings: vi.fn(),
  getLanguage: vi.fn(() => 'en'),
  getLicenseKey: vi.fn(() => 'test-license-key'),
}))

vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: vi.fn(() => ({ providers: {} })) },
}))

// Mock the search providers to avoid actual network calls. vi.hoisted makes these mock
// functions available to the hoisted vi.mock factories below.
const { bingSearchMock, bingNewsSearchMock, queritSearchMock } = vi.hoisted(() => ({
  bingSearchMock: vi.fn(),
  bingNewsSearchMock: vi.fn(),
  queritSearchMock: vi.fn(),
}))

vi.mock('./bing', () => {
  return {
    BingSearch: class {
      search = bingSearchMock.mockResolvedValue({
        items: [{ title: 'Bing Result', snippet: 'test', link: 'https://example.com' }],
      })
    },
  }
})

vi.mock('./bing-news', () => {
  return {
    BingNewsSearch: class {
      search = bingNewsSearchMock.mockResolvedValue({ items: [] })
    },
  }
})

vi.mock('./tavily', () => {
  return {
    TavilySearch: class {
      constructor(private readonly apiKey: string) {}
      search = vi.fn().mockImplementation(async () => {
        if (this.apiKey === 'failing-key') throw new Error('Tavily unavailable')
        return { items: [{ title: 'Tavily Result', snippet: 'test', link: 'https://example.com' }] }
      })
    },
  }
})

vi.mock('./deepseek', () => {
  return {
    DeepSeekSearch: class {
      constructor(private readonly apiKey: string) {}
      search = vi.fn().mockImplementation(async () => ({
        items: [{ title: `DeepSeek Result ${this.apiKey}`, snippet: 'test', link: 'https://example.com' }],
      }))
    },
  }
})

vi.mock('./searxng', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./searxng')>()
  return {
    ...actual,
    SearxngSearch: class {
      constructor(private readonly baseUrl: string) {}
      search = vi.fn().mockImplementation(async () => ({
        items: [{ title: `SearXNG Result ${this.baseUrl}`, snippet: 'test', link: 'https://example.com' }],
      }))
    },
  }
})

vi.mock('./querit', () => {
  return {
    QueritSearch: class {
      constructor(
        private readonly apiKey: string,
        private readonly maxResults?: number,
        private readonly timeRange?: string | null
      ) {}
      search = queritSearchMock.mockImplementation(async () => ({
        items: [
          {
            title: `Querit ${this.maxResults ?? 5} ${this.timeRange ?? 'none'}`,
            snippet: 'test',
            link: 'https://example.com',
          },
        ],
      }))
    },
  }
})

vi.mock('./chatbox-search', () => {
  return {
    ChatboxSearch: class {
      search = vi.fn().mockResolvedValue({
        items: [{ title: 'Chatbox Result', snippet: 'test', link: 'https://example.com' }],
      })
    },
  }
})

import { getExtensionSettings } from '@/stores/settingActions'
import { settingsStore } from '@/stores/settingsStore'
import { testWebSearchConnection, webSearchExecutor } from './index'

const mockGetExtensionSettings = vi.mocked(getExtensionSettings)
const mockGetSettingsState = vi.mocked(settingsStore.getState)

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff && !(text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)) {
      return true
    }
    if (unit >= 0xdc00 && unit <= 0xdfff && !(text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff)) {
      return true
    }
  }
  return false
}

describe('webSearchExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns different results for different providers with same query', async () => {
    // First call with bing
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'bing', tavilyApiKey: '' },
    } as ReturnType<typeof getExtensionSettings>)

    const bingResult = await webSearchExecutor({ query: 'test query' }, {})
    expect(bingResult.searchResults).toHaveLength(1)
    expect(bingResult.searchResults[0].title).toBe('Bing Result')

    // Same query but different provider should NOT return cached bing results
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'test-key' },
    } as ReturnType<typeof getExtensionSettings>)

    const tavilyResult = await webSearchExecutor({ query: 'test query' }, {})
    expect(tavilyResult.searchResults).toHaveLength(1)
    expect(tavilyResult.searchResults[0].title).toBe('Tavily Result')
  })

  it('returns cached results for same provider and query', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'bing', tavilyApiKey: '' },
    } as ReturnType<typeof getExtensionSettings>)

    const result1 = await webSearchExecutor({ query: 'cached query' }, {})
    const result2 = await webSearchExecutor({ query: 'cached query' }, {})

    // Both should return same results (cached)
    expect(result1.searchResults).toEqual(result2.searchResults)
  })

  it('uses a distinct cache key for the SearXNG provider', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'https://searx.example.com' },
    } as ReturnType<typeof getExtensionSettings>)

    const searxngResult = await webSearchExecutor({ query: 'searxng query' }, {})

    expect(searxngResult.searchResults).toHaveLength(1)
    expect(searxngResult.searchResults[0].title).toBe('SearXNG Result https://searx.example.com')
  })

  it('does not reuse cache when the SearXNG instance URL changes', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'https://searx-a.example.com/' },
    } as ReturnType<typeof getExtensionSettings>)

    const first = await webSearchExecutor({ query: 'instance query' }, {})
    expect(first.searchResults[0].title).toBe('SearXNG Result https://searx-a.example.com')

    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'https://searx-b.example.com' },
    } as ReturnType<typeof getExtensionSettings>)

    const second = await webSearchExecutor({ query: 'instance query' }, {})
    expect(second.searchResults[0].title).toBe('SearXNG Result https://searx-b.example.com')
  })

  it('reuses cache when the same SearXNG instance is written with a trailing slash', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'https://searx-cache.example.com/' },
    } as ReturnType<typeof getExtensionSettings>)

    const first = await webSearchExecutor({ query: 'normalized instance query' }, {})

    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: 'https://searx-cache.example.com' },
    } as ReturnType<typeof getExtensionSettings>)

    const second = await webSearchExecutor({ query: 'normalized instance query' }, {})
    expect(second.searchResults).toEqual(first.searchResults)
  })

  it('rejects a whitespace-only SearXNG instance URL', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'searxng', searxngBaseUrl: '   ' },
    } as ReturnType<typeof getExtensionSettings>)

    await expect(webSearchExecutor({ query: 'missing url' }, {})).rejects.toMatchObject({
      code: 20036,
    })
  })

  it('searches DeepSeek with the DeepSeek model provider key', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'deepseek' },
    } as ReturnType<typeof getExtensionSettings>)
    mockGetSettingsState.mockReturnValue({
      extension: { webSearch: { provider: 'deepseek' } },
      providers: { deepseek: { apiKey: ' model-key ' } },
    } as unknown as ReturnType<typeof settingsStore.getState>)

    const result = await webSearchExecutor({ query: 'deepseek query' }, {})

    expect(result.searchResults[0].title).toBe('DeepSeek Result model-key')
  })

  it('requires the DeepSeek model provider key for DeepSeek search', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'deepseek' },
    } as ReturnType<typeof getExtensionSettings>)
    mockGetSettingsState.mockReturnValue({
      extension: { webSearch: { provider: 'deepseek' } },
      providers: { deepseek: { apiKey: '  ' } },
    } as unknown as ReturnType<typeof settingsStore.getState>)

    await expect(webSearchExecutor({ query: 'missing deepseek key' }, {})).rejects.toMatchObject({
      code: 20048,
    })
  })

  it('propagates the provider error when every configured provider fails', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'failing-key' },
    } as ReturnType<typeof getExtensionSettings>)

    await expect(webSearchExecutor({ query: 'provider failure' }, {})).rejects.toThrow('Tavily unavailable')
  })

  it('re-runs the upstream when a filter changes instead of reusing the old cached results', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: {
        provider: 'querit',
        queritApiKey: 'querit-key',
        queritMaxResults: 5,
        queritTimeRange: 'd1',
      },
    } as ReturnType<typeof getExtensionSettings>)

    const first = await webSearchExecutor({ query: 'same question' }, {})
    expect(first.searchResults[0].title).toBe('Querit 5 d1')

    // Same question, new filter (last year, ten results): must produce a fresh upstream request.
    mockGetExtensionSettings.mockReturnValue({
      webSearch: {
        provider: 'querit',
        queritApiKey: 'querit-key',
        queritMaxResults: 10,
        queritTimeRange: 'y1',
      },
    } as ReturnType<typeof getExtensionSettings>)

    const second = await webSearchExecutor({ query: 'same question' }, {})
    expect(second.searchResults[0].title).toBe('Querit 10 y1')
  })

  it('submits the upstream only once for concurrent calls with identical settings and query', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'bing', tavilyApiKey: '' },
    } as ReturnType<typeof getExtensionSettings>)

    bingSearchMock.mockClear()
    bingNewsSearchMock.mockClear()

    const results = await Promise.all([
      webSearchExecutor({ query: 'parallel query' }, {}),
      webSearchExecutor({ query: 'parallel query' }, {}),
      webSearchExecutor({ query: 'parallel query' }, {}),
    ])

    expect(bingSearchMock).toHaveBeenCalledTimes(1)
    expect(results.every((r) => r.searchResults[0].title === 'Bing Result')).toBe(true)
  })

  it('does not cache a business refusal and retries successfully after the upstream recovers', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'failing-key' },
    } as ReturnType<typeof getExtensionSettings>)

    // First attempt: the upstream refuses and the failure must propagate.
    await expect(webSearchExecutor({ query: 'retry query' }, {})).rejects.toThrow('Tavily unavailable')

    // The service recovers with a working key; the earlier refusal must not be replayed.
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'working-key' },
    } as ReturnType<typeof getExtensionSettings>)
    const recovered = await webSearchExecutor({ query: 'retry query' }, {})
    expect(recovered.searchResults[0].title).toBe('Tavily Result')
  })

  it('keeps a genuine empty result as a normal successful (empty) response', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'bing', tavilyApiKey: '' },
    } as ReturnType<typeof getExtensionSettings>)
    bingSearchMock.mockResolvedValueOnce({ items: [] })
    bingNewsSearchMock.mockResolvedValueOnce({ items: [] })

    const result = await webSearchExecutor({ query: 'no matches at all' }, {})
    expect(result.query).toBe('no matches at all')
    expect(result.searchResults).toEqual([])
  })

  it('truncates snippets on a visible character boundary without splitting emoji', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'bing', tavilyApiKey: '' },
    } as ReturnType<typeof getExtensionSettings>)
    const emoji = '😀'.repeat(200)
    bingSearchMock.mockResolvedValueOnce({
      items: [{ title: 'Emoji title', snippet: `plain ${emoji} tail`, link: 'https://example.com' }],
    })

    const result = await webSearchExecutor({ query: 'emoji query' }, {})
    const snippet = result.searchResults[0].snippet
    expect(snippet.length).toBeLessThanOrEqual(150)
    // No lone surrogate survives the visible-character boundary cut.
    expect(hasLoneSurrogate(snippet)).toBe(false)
  })
})

describe('testWebSearchConnection', () => {
  it('checks current credentials even when a successful query is cached', async () => {
    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'working-key' },
    } as ReturnType<typeof getExtensionSettings>)
    await webSearchExecutor({ query: 'Chatbox' }, {})
    await expect(testWebSearchConnection()).resolves.toBeUndefined()

    mockGetExtensionSettings.mockReturnValue({
      webSearch: { provider: 'tavily', tavilyApiKey: 'failing-key' },
    } as ReturnType<typeof getExtensionSettings>)
    await expect(testWebSearchConnection()).rejects.toThrow('Tavily unavailable')
  })
})
