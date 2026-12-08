import { validatedToolSchema } from '@shared/validated-tool-schema'
import { ChatboxAIAPIError } from '@shared/models/errors'
import { truncateToVisibleCharacters } from '@shared/utils/text'
import { createWebSearchTool } from '@shared/web-search-tool'
import type { ToolSet } from 'ai'
import * as remote from '@/packages/remote'
import { getParseLinkProvider, webSearchExecutor } from '@/packages/web-search'
import platform from '@/platform'
import * as settingActions from '@/stores/settingActions'
import { asRecord, numberField, stringField, toTextModelOutput } from './model-output'
import { KeyedTaskQueue } from './link-read-queue'

// Tool definition shared with the native app; only the executor is renderer-specific.
export const webSearchTool: ToolSet[string] = createWebSearchTool(async (query, abortSignal) => {
  return await webSearchExecutor({ query }, { abortSignal })
})

const DEFAULT_PARSE_LINK_MAX_CHARS = 12_000
/**
 * Upstream page extraction is the expensive part (~250ms per call). Bound the number of active
 * extraction requests so a burst of parallel tool calls cannot overwhelm the provider, while
 * repeated reads of the same URL share one in-flight request (each URL is submitted once).
 */
const MAX_CONCURRENT_LINK_READS = 2
const linkReadQueue = new KeyedTaskQueue<unknown>({ maxActive: MAX_CONCURRENT_LINK_READS })

function buildParseLinkResult(params: { url: string; title: string; content: string; maxLength: number }) {
  const content = params.content.trim()
  // End on a complete visible character: a plain slice can split emoji surrogate pairs or detach
  // combining marks, producing text the next model request rejects as invalid Unicode.
  const { text: truncatedContent, truncated } = truncateToVisibleCharacters(content, params.maxLength)
  return {
    url: params.url,
    title: params.title,
    content: truncatedContent,
    originalLength: content.length,
    truncated,
  }
}

function formatParseLinkOutput(output: unknown): string {
  const record = asRecord(output)
  const error = stringField(record, 'error')
  if (error) return `Error: ${error}`
  const title = stringField(record, 'title')
  const url = stringField(record, 'url')
  const content = stringField(record, 'content') ?? ''
  const originalLength = numberField(record, 'originalLength')
  const truncated = record?.truncated === true
  const header = [
    title ? `Title: ${title}` : undefined,
    url ? `URL: ${url}` : undefined,
    content ? 'Content:' : undefined,
  ]
    .filter(Boolean)
    .join('\n')
  const truncationHint =
    truncated && originalLength !== undefined
      ? `\n\n[Content truncated. Showing ${content.length} of ${originalLength} characters.]`
      : ''
  return `${header ? `${header}\n` : ''}${content}${truncationHint}`
}

export const parseLinkTool: ToolSet[string] = {
  description:
    'Parses the readable content of a web page. Use this when you need detailed information from a specific URL — typically one the user shared or that was returned by a prior search.',
  inputSchema: validatedToolSchema({
    type: 'object',
    properties: {
      url: {
        type: 'string',
        format: 'uri',
        description: 'The URL to parse. Always include the schema, e.g. https://example.com',
      },
      maxLength: {
        type: 'integer',
        minimum: 500,
        maximum: 50_000,
        description: 'Optional maximum number of characters to return from the parsed content.',
      },
    },
    required: ['url'],
    additionalProperties: false,
  }),
  execute: async (input, options) => {
    const parseInput = input as { url: string; maxLength?: number }
    const { abortSignal } = options
    const maxLength = parseInput.maxLength ?? DEFAULT_PARSE_LINK_MAX_CHARS
    const normalizedMaxLength = Math.min(Math.max(maxLength, 500), 50_000)

    const extract = async () => {
      const searchProvider = settingActions.getExtensionSettings().webSearch.provider

      // Chatbox AI (build-in) path: licensed users use the authenticated parser; BYOK users fall back to free parser.
      if (searchProvider === 'build-in') {
        const licenseKey = settingActions.getLicenseKey()
        if (licenseKey) {
          const parsed = await remote.parseUserLinkPro({ licenseKey, url: parseInput.url, abortSignal })
          const storedContent = await platform.getStoreBlob(parsed.storageKey)
          if (storedContent == null) {
            const technical = `parse_link storage blob missing for URL ${parseInput.url} (storageKey: ${parsed.storageKey})`
            throw ChatboxAIAPIError.fromCodeName(technical, 'parse_link_failed') ?? new Error(technical)
          }
          return buildParseLinkResult({
            url: parseInput.url,
            title: parsed.title,
            content: storedContent,
            maxLength: normalizedMaxLength,
          })
        }

        const freeParsed = await remote.parseUserLinkFree({ url: parseInput.url })
        return buildParseLinkResult({
          url: parseInput.url,
          title: freeParsed.title,
          content: freeParsed.text,
          maxLength: normalizedMaxLength,
        })
      }

      // Third-party provider path (e.g. Tavily). Throws if API key missing or extraction fails.
      const provider = getParseLinkProvider()
      if (!provider) {
        const technical = `parse_link is not supported by the configured search provider "${searchProvider}"`
        throw ChatboxAIAPIError.fromCodeName(technical, 'parse_link_not_supported') ?? new Error(technical)
      }
      const result = await provider.parseLink(parseInput.url, abortSignal)
      if (!result) {
        const technical = `parse_link returned no result for URL ${parseInput.url} (provider: ${searchProvider})`
        throw ChatboxAIAPIError.fromCodeName(technical, 'parse_link_failed') ?? new Error(technical)
      }
      return buildParseLinkResult({
        url: result.url,
        title: result.title,
        content: result.content,
        maxLength: normalizedMaxLength,
      })
    }

    // Same URL joins the in-flight extraction (submitted to the upstream once); distinct URLs run
    // with at most MAX_CONCURRENT_LINK_READS active upstream requests.
    return (await linkReadQueue.run(parseInput.url, extract)) as Awaited<ReturnType<typeof extract>>
  },
  toModelOutput: toTextModelOutput(formatParseLinkOutput),
}
