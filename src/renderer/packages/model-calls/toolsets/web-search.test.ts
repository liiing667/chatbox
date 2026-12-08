import { ChatboxAIAPIError } from '@shared/models/errors'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getLicenseKeyMock = vi.fn()
const getExtensionSettingsMock = vi.fn()
const parseUserLinkProMock = vi.fn()
const parseUserLinkFreeMock = vi.fn()
const getStoreBlobMock = vi.fn()
const getParseLinkProviderMock = vi.fn()
const webSearchExecutorMock = vi.fn()

vi.mock('@/stores/settingActions', () => ({
  getLicenseKey: () => getLicenseKeyMock(),
  getExtensionSettings: () => getExtensionSettingsMock(),
}))

vi.mock('@/packages/remote', () => ({
  parseUserLinkPro: (...args: unknown[]) => parseUserLinkProMock(...args),
  parseUserLinkFree: (...args: unknown[]) => parseUserLinkFreeMock(...args),
}))

vi.mock('@/platform', () => ({
  default: {
    getStoreBlob: (...args: unknown[]) => getStoreBlobMock(...args),
  },
}))

vi.mock('@/packages/web-search', () => ({
  getParseLinkProvider: () => getParseLinkProviderMock(),
  webSearchExecutor: (...args: unknown[]) => webSearchExecutorMock(...args),
}))

// Import after mocks are registered
import { parseLinkTool, webSearchTool } from '@/packages/model-calls/toolsets/web-search'

type ParseLinkInput = { url: string; maxLength?: number }

type ParseLinkToolLike = {
  execute: (
    input: ParseLinkInput,
    context: { abortSignal?: AbortSignal }
  ) => Promise<{
    url: string
    title: string
    content: string
    originalLength: number
    truncated: boolean
  }>
}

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

async function execParseLink(input: ParseLinkInput, abortSignal?: AbortSignal) {
  // The `tool()` wrapper from `ai` exposes `execute` directly on the returned object.
  return await (parseLinkTool as unknown as ParseLinkToolLike).execute(input, { abortSignal })
}

async function toModelOutput(tool: unknown, output: unknown) {
  const mapper = tool as {
    toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => Promise<unknown> | unknown
  }
  return await mapper.toModelOutput({ toolCallId: 'tool-call-id', input: {}, output })
}

describe('webSearchTool', () => {
  it('maps search results to readable model text', async () => {
    await expect(
      toModelOutput(webSearchTool, {
        searchResults: [{ title: 'Result title', snippet: 'Short summary.', link: 'https://example.com/result' }],
      })
    ).resolves.toEqual({
      type: 'text',
      value: 'Result 1\nTitle: Result title\nURL: https://example.com/result\nSnippet:\nShort summary.',
    })
  })
})

describe('parseLinkTool', () => {
  beforeEach(() => {
    getLicenseKeyMock.mockReset()
    getExtensionSettingsMock.mockReset()
    parseUserLinkProMock.mockReset()
    parseUserLinkFreeMock.mockReset()
    getStoreBlobMock.mockReset()
    getParseLinkProviderMock.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('maps parsed page content to readable model text', async () => {
    await expect(
      toModelOutput(parseLinkTool, {
        url: 'https://example.com',
        title: 'Example title',
        content: 'Readable page body.',
        originalLength: 19,
        truncated: false,
      })
    ).resolves.toEqual({
      type: 'text',
      value: 'Title: Example title\nURL: https://example.com\nContent:\nReadable page body.',
    })
  })

  describe('build-in (Chatbox AI) provider', () => {
    beforeEach(() => {
      getExtensionSettingsMock.mockReturnValue({ webSearch: { provider: 'build-in' } })
    })

    it('falls back to the free parser when no license is configured', async () => {
      getLicenseKeyMock.mockReturnValue('')
      parseUserLinkFreeMock.mockResolvedValue({ title: 'Free Title', text: 'Free content.' })

      const result = await execParseLink({ url: 'https://example.com' })

      expect(parseUserLinkProMock).not.toHaveBeenCalled()
      expect(parseUserLinkFreeMock).toHaveBeenCalledWith({ url: 'https://example.com' })
      expect(result).toMatchObject({
        url: 'https://example.com',
        title: 'Free Title',
        content: 'Free content.',
      })
      expect(getParseLinkProviderMock).not.toHaveBeenCalled()
    })

    it('calls Chatbox AI remote API for any licensed user (no Pro check)', async () => {
      // Lite users can call parse_link too — backend has no Pro restriction.
      getLicenseKeyMock.mockReturnValue('lk-lite-123')
      parseUserLinkProMock.mockResolvedValue({
        key: 'uuid-1',
        title: 'Example Title',
        storageKey: 'storage-key-1',
      })
      getStoreBlobMock.mockResolvedValue('  Hello world from the page.  ')

      const result = await execParseLink({ url: 'https://example.com' })

      expect(parseUserLinkProMock).toHaveBeenCalledWith({
        licenseKey: 'lk-lite-123',
        url: 'https://example.com',
        abortSignal: undefined,
      })
      expect(getParseLinkProviderMock).not.toHaveBeenCalled()
      expect(result).toEqual({
        url: 'https://example.com',
        title: 'Example Title',
        content: 'Hello world from the page.',
        originalLength: 'Hello world from the page.'.length,
        truncated: false,
      })
    })

    it('truncates content to maxLength', async () => {
      getLicenseKeyMock.mockReturnValue('lk-123')
      parseUserLinkProMock.mockResolvedValue({ key: 'k', title: 't', storageKey: 's' })
      const longContent = 'a'.repeat(20_000)
      getStoreBlobMock.mockResolvedValue(longContent)

      const result = await execParseLink({ url: 'https://example.com', maxLength: 500 })

      expect(result.content.length).toBe(500)
      expect(result.originalLength).toBe(20_000)
      expect(result.truncated).toBe(true)
    })

    it('truncates on a complete visible character without splitting an emoji sequence', async () => {
      getLicenseKeyMock.mockReturnValue('lk-123')
      parseUserLinkProMock.mockResolvedValue({ key: 'k', title: 't', storageKey: 's' })
      // A ZWJ family emoji spans many UTF-16 units; a 500-char limit landing inside it must drop
      // the whole cluster instead of returning a lone surrogate.
      const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
      getStoreBlobMock.mockResolvedValue(`${'a'.repeat(495)}${family}${'b'.repeat(20)}`)

      const result = await execParseLink({ url: 'https://example.com', maxLength: 500 })

      expect(result.content.length).toBeLessThanOrEqual(500)
      expect(result.truncated).toBe(true)
      expect(hasLoneSurrogate(result.content)).toBe(false)
      expect(result.content.endsWith('a'.repeat(495))).toBe(true)
    })

    it('forwards abortSignal to remote.parseUserLinkPro', async () => {
      getLicenseKeyMock.mockReturnValue('lk-123')
      parseUserLinkProMock.mockResolvedValue({ key: 'k', title: 't', storageKey: 's' })
      getStoreBlobMock.mockResolvedValue('content')
      const controller = new AbortController()

      await execParseLink({ url: 'https://example.com' }, controller.signal)

      expect(parseUserLinkProMock).toHaveBeenCalledWith({
        licenseKey: 'lk-123',
        url: 'https://example.com',
        abortSignal: controller.signal,
      })
    })

    it('clamps maxLength below minimum (500) and above maximum (50000)', async () => {
      getLicenseKeyMock.mockReturnValue('lk-123')
      parseUserLinkProMock.mockResolvedValue({ key: 'k', title: 't', storageKey: 's' })
      const longContent = 'a'.repeat(60_000)
      getStoreBlobMock.mockResolvedValue(longContent)

      // Below min: 100 should clamp to 500
      const tooSmall = await execParseLink({ url: 'https://example.com', maxLength: 100 })
      expect(tooSmall.content.length).toBe(500)

      // Above max: 999_999 should clamp to 50_000
      const tooBig = await execParseLink({ url: 'https://example.com', maxLength: 999_999 })
      expect(tooBig.content.length).toBe(50_000)
    })
  })

  describe('third-party provider (e.g. Tavily)', () => {
    beforeEach(() => {
      getExtensionSettingsMock.mockReturnValue({ webSearch: { provider: 'tavily' } })
    })

    it('routes to provider.parseLink and forwards abortSignal', async () => {
      const parseLinkMock = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Tavily Title',
        content: 'Extracted page content.',
      })
      getParseLinkProviderMock.mockReturnValue({ parseLink: parseLinkMock })
      const controller = new AbortController()

      const result = await execParseLink({ url: 'https://example.com' }, controller.signal)

      expect(parseLinkMock).toHaveBeenCalledWith('https://example.com', controller.signal)
      expect(parseUserLinkProMock).not.toHaveBeenCalled()
      expect(getLicenseKeyMock).not.toHaveBeenCalled()
      expect(result).toEqual({
        url: 'https://example.com',
        title: 'Tavily Title',
        content: 'Extracted page content.',
        originalLength: 'Extracted page content.'.length,
        truncated: false,
      })
    })

    it('propagates underlying provider errors (e.g. missing API key)', async () => {
      const apiKeyError = ChatboxAIAPIError.fromCodeName('tavily_api_key_required', 'tavily_api_key_required')
      getParseLinkProviderMock.mockImplementation(() => {
        throw apiKeyError
      })

      await expect(execParseLink({ url: 'https://example.com' })).rejects.toMatchObject({
        detail: { name: 'tavily_api_key_required' },
      })
    })

    it('throws parse_link_not_supported when no provider has the capability', async () => {
      getParseLinkProviderMock.mockReturnValue(null)

      await expect(execParseLink({ url: 'https://example.com' })).rejects.toMatchObject({
        detail: { name: 'parse_link_not_supported' },
      })
    })

    it('throws parse_link_failed when provider returns null', async () => {
      getParseLinkProviderMock.mockReturnValue({ parseLink: vi.fn().mockResolvedValue(null) })

      await expect(execParseLink({ url: 'https://example.com' })).rejects.toMatchObject({
        detail: { name: 'parse_link_failed' },
      })
    })

    it('truncates third-party result to maxLength', async () => {
      const longContent = 'b'.repeat(15_000)
      getParseLinkProviderMock.mockReturnValue({
        parseLink: vi.fn().mockResolvedValue({
          url: 'https://example.com',
          title: 't',
          content: longContent,
        }),
      })

      const result = await execParseLink({ url: 'https://example.com', maxLength: 5_000 })

      expect(result.content.length).toBe(5_000)
      expect(result.originalLength).toBe(15_000)
      expect(result.truncated).toBe(true)
    })
  })

  describe('concurrency and in-flight de-duplication', () => {
    beforeEach(() => {
      getExtensionSettingsMock.mockReturnValue({ webSearch: { provider: 'tavily' } })
    })

    it('runs at most two extractions at once while reading eight distinct pages', async () => {
      let active = 0
      let peak = 0
      const parseLink = vi.fn(async (url: string) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 25))
        active -= 1
        return { url, title: `Title ${url}`, content: `Body of ${url}` }
      })
      getParseLinkProviderMock.mockReturnValue({ parseLink })

      const urls = Array.from({ length: 8 }, (_, i) => `https://example.com/page-${i}`)
      const results = await Promise.all(urls.map((url) => execParseLink({ url })))

      expect(peak).toBeLessThanOrEqual(2)
      expect(peak).toBe(2)
      expect(parseLink).toHaveBeenCalledTimes(8)
      // Every page keeps its own facts — no cross-talk or dropped pages.
      expect(results.map((r) => r.url)).toEqual(urls)
      expect(results.every((r) => r.title.startsWith('Title '))).toBe(true)
    })

    it('submits a URL once when several calls request it concurrently', async () => {
      const parseLink = vi.fn(async (url: string) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { url, title: 'Shared', content: 'Shared body' }
      })
      getParseLinkProviderMock.mockReturnValue({ parseLink })

      const url = 'https://example.com/shared'
      const results = await Promise.all([
        execParseLink({ url }),
        execParseLink({ url }),
        execParseLink({ url }),
      ])

      expect(parseLink).toHaveBeenCalledTimes(1)
      expect(parseLink).toHaveBeenCalledWith(url, undefined)
      expect(results).toHaveLength(3)
      expect(results.every((r) => r.content === 'Shared body')).toBe(true)
    })
  })
})
