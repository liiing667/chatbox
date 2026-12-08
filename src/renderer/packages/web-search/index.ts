import { resolveNativeWebSearchApiKey } from '@shared/services/native-web-search'
import type { SearchResultItem } from '@shared/types'
import { truncateToVisibleCharacters } from '@shared/utils/text'
import platform from '@/platform'
import { getExtensionSettings, getLanguage, getLicenseKey } from '@/stores/settingActions'
import { settingsStore } from '@/stores/settingsStore'
import { ChatboxAIAPIError } from '../../../shared/models/errors'
import type WebSearch from './base'
import { BingSearch } from './bing'
import { BingNewsSearch } from './bing-news'
import { BochaSearch } from './bocha'
import { ChatboxSearch } from './chatbox-search'
import { DeepSeekSearch } from './deepseek'
import { QueritSearch } from './querit'
import { normalizeSearxngBaseUrl, SearxngSearch } from './searxng'
import { TavilySearch } from './tavily'
import { WebSearchResultCache } from './result-cache'

const MAX_CONTEXT_ITEMS = 10

/** Keep snippet output bounded without splitting emoji or combining characters. */
const MAX_SNIPPET_CHARS = 150
const SEARCH_CACHE_TTL_MS = 1000 * 60 * 5

const cache = new WebSearchResultCache(SEARCH_CACHE_TTL_MS)

// 根据配置的搜索提供方来选择搜索服务
function getSearchProviders() {
  const settings = getExtensionSettings()
  const licenseKey = getLicenseKey()

  const selectedProviders: WebSearch[] = []
  const provider = settings.webSearch.provider
  const language = getLanguage()

  switch (provider) {
    case 'build-in':
      if (!licenseKey) {
        throw ChatboxAIAPIError.fromCodeName(
          'chatbox_search_license_key_required',
          'chatbox_search_license_key_required'
        )
      }
      selectedProviders.push(new ChatboxSearch(licenseKey))
      break
    case 'bing':
      selectedProviders.push(new BingSearch())
      if (language !== 'zh-Hans' && platform.type !== 'mobile') {
        selectedProviders.push(new BingNewsSearch()) // 国内和移动端容易被重定向到 Bing 首页
      }
      break
    case 'deepseek': {
      const apiKey = resolveNativeWebSearchApiKey(settingsStore.getState(), provider).trim()
      if (!apiKey) {
        throw ChatboxAIAPIError.fromCodeName('deepseek_api_key_required', 'deepseek_api_key_required')
      }
      selectedProviders.push(new DeepSeekSearch(apiKey))
      break
    }
    case 'tavily':
      if (!settings.webSearch.tavilyApiKey) {
        throw ChatboxAIAPIError.fromCodeName('tavily_api_key_required', 'tavily_api_key_required')
      }
      selectedProviders.push(new TavilySearch(settings.webSearch.tavilyApiKey))
      break
    case 'bocha':
      if (!settings.webSearch.bochaApiKey) {
        throw ChatboxAIAPIError.fromCodeName('bocha_api_key_required', 'bocha_api_key_required')
      }
      selectedProviders.push(new BochaSearch(settings.webSearch.bochaApiKey))
      break
    case 'querit':
      if (!settings.webSearch.queritApiKey) {
        throw ChatboxAIAPIError.fromCodeName('querit_api_key_required', 'querit_api_key_required')
      }
      selectedProviders.push(
        new QueritSearch(
          settings.webSearch.queritApiKey,
          settings.webSearch.queritMaxResults,
          settings.webSearch.queritTimeRange
        )
      )
      break
    case 'searxng': {
      const searxngBaseUrl = normalizeSearxngBaseUrl(settings.webSearch.searxngBaseUrl ?? '')
      if (!searxngBaseUrl) {
        throw ChatboxAIAPIError.fromCodeName('searxng_base_url_required', 'searxng_base_url_required')
      }
      selectedProviders.push(new SearxngSearch(searxngBaseUrl))
      break
    }
    default:
      throw new Error(`Unsupported search provider: ${provider}`)
  }

  return selectedProviders
}

async function _searchRelatedResults(query: string, signal?: AbortSignal) {
  const providers = getSearchProviders()
  const results = await Promise.all(
    providers.map(async (provider) => {
      try {
        const result = await provider.search(query, signal)
        console.debug(`web search result for "${query}":`, result.items)
        return { result }
      } catch (err) {
        console.error(err)
        return { error: err }
      }
    })
  )

  const successfulResults = results.flatMap((entry) => (entry.result ? [entry.result] : []))
  if (successfulResults.length === 0) {
    throw results[0]?.error ?? new Error('Web search failed')
  }

  const items: SearchResultItem[] = []

  // add items in turn
  let i = 0
  let hasMore = false
  do {
    hasMore = false
    for (const result of successfulResults) {
      const item = result.items[i]
      if (item) {
        hasMore = true
        items.push(item)
      } else {
      }
    }
    i++
  } while (hasMore && items.length < MAX_CONTEXT_ITEMS)

  console.debug('web search items', items)

  return items.map((item) => ({
    title: item.title,
    snippet: truncateToVisibleCharacters(item.snippet ?? '', MAX_SNIPPET_CHARS).text,
    link: item.link,
  }))
}

export async function testWebSearchConnection(signal?: AbortSignal): Promise<void> {
  // Connection tests must validate the current credentials directly: a cached success must not
  // mask a now-invalid key, and a cached failure must not block a recovered configuration.
  cache.clear()
  await _searchRelatedResults('Chatbox', signal)
}

/**
 * Builds the identity of a search request from EVERY setting that changes the upstream call.
 *
 * A key made of provider + query alone reused stale results when the user changed a filter
 * (e.g. Querit "5 results, today" → "10 results, last year"). Credentials and provider-specific
 * knobs are included too, so a key change after fixing an invalid key cannot replay old data.
 */
function buildSearchCacheIdentity(): string {
  const webSearch = getExtensionSettings().webSearch
  const provider = webSearch.provider

  const parts: Record<string, string | number | null | undefined> = { provider }
  switch (provider) {
    case 'build-in':
      parts.licenseKey = getLicenseKey()
      break
    case 'deepseek':
      parts.apiKey = resolveNativeWebSearchApiKey(settingsStore.getState(), provider).trim()
      break
    case 'tavily':
      parts.apiKey = webSearch.tavilyApiKey
      break
    case 'bocha':
      parts.apiKey = webSearch.bochaApiKey
      break
    case 'querit':
      parts.apiKey = webSearch.queritApiKey
      parts.maxResults = webSearch.queritMaxResults
      parts.timeRange = webSearch.queritTimeRange ?? null
      break
    case 'searxng':
      parts.baseUrl = normalizeSearxngBaseUrl(webSearch.searxngBaseUrl ?? '')
      break
    default:
      // Bing and any future credential-less provider only need the provider id.
      break
  }

  return Object.entries(parts)
    .map(([key, value]) => `${key}=${value ?? ''}`)
    .join('|')
}

export const webSearchExecutor = async (
  { query }: { query: string },
  { abortSignal }: { abortSignal?: AbortSignal }
) => {
  // Same identity + query share both stored results and an in-flight promise, so the upstream
  // provider is called at most once. A rejection is never cached, so the next call retries.
  const cacheKey = `search-context:${buildSearchCacheIdentity()}:${query}`
  const searchResults = await cache.getOrLoad(cacheKey, () => _searchRelatedResults(query, abortSignal))
  return { query, searchResults }
}

/**
 * Single source of truth: which configured providers offer the parse_link tool.
 * Keep in sync with the provider classes' `supportsParseLink` flags.
 */
export const PROVIDERS_WITH_PARSE_LINK: ReadonlySet<string> = new Set(['build-in', 'deepseek', 'tavily'])

/**
 * Returns the first configured search provider that supports parseLink.
 * Throws the underlying provider error (e.g. missing API key) — caller decides how to handle.
 */
export function getParseLinkProvider(): WebSearch | null {
  const providers = getSearchProviders()
  return providers.find((p) => p.supportsParseLink) ?? null
}

export type { SearchResultItem }
