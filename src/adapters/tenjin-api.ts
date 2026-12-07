import { IFetchComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../types'
import { ReportName } from '../logic/tenjin'

/**
 * Tenjin Reporting Metrics API client (https://api.tenjin.com/v2/reports/*), read-only.
 *
 * The token belongs to a read-only Tenjin user: it can only GET, which is all the daily pull
 * does. Limits that shape this client: 100 requests a minute per token (answered with 429 and
 * `X-Retry-After`), `links.next` pagination, `498` for an expired token, and `400` that can also
 * mean "not found". Errors carry Tenjin's own `error` text, never the token or a full URL.
 */

export type ITenjinApiComponent = {
  isConfigured(): boolean
  /** The Tenjin app ids reports are filtered on (Android and iOS are separate apps). */
  appIds(): string[]
  /** Walks every page of a report, calling `onPage` with each page's row attributes in order. */
  reportPages(
    report: ReportName,
    query: Record<string, string>,
    onPage: (rows: Record<string, unknown>[], page: number) => Promise<void>
  ): Promise<{ pages: number; rows: number }>
}

export class TenjinApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message)
    this.name = 'TenjinApiError'
  }

  /** The token was revoked, expired or lost its access: no retry fixes that. */
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403 || this.status === 498
  }
}

const DEFAULT_BASE_URL = 'https://api.tenjin.com'
const REQUEST_TIMEOUT_MS = 60_000
const MAX_PAGES = 200
const MAX_RETRY_WAIT_SECONDS = 120

type FetchInit = Parameters<IFetchComponent['fetch']>[1] & { abortController?: AbortController }

export async function createTenjinApiComponent(
  { config, fetch }: Pick<AppComponents, 'config' | 'fetch'>,
  options: { sleep?: (ms: number) => Promise<void> } = {}
): Promise<ITenjinApiComponent> {
  const baseUrl = ((await config.getString('TENJIN_API_BASE_URL')) || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const token = (await config.getString('TENJIN_API_TOKEN')) || ''
  const appIds = ((await config.getString('TENJIN_APP_IDS')) || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const origin = new URL(baseUrl).origin

  async function get(url: string, report: ReportName): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      let response
      try {
        const init: FetchInit = {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          abortController: controller
        }
        response = await fetch.fetch(url, init)
      } catch (error) {
        const reason = controller.signal.aborted ? `timed out after ${REQUEST_TIMEOUT_MS} ms` : (error as Error).message
        throw new TenjinApiError(`Tenjin ${report}: request failed: ${reason}`, null)
      } finally {
        clearTimeout(timeout)
      }

      if (response.status === 429 && attempt === 1) {
        // X-Retry-After is the length of the limit window, not the time left in it: waiting it
        // out once is always enough. A second 429 fails the run, which retries later.
        const seconds = Number(response.headers.get('x-retry-after')) || 60
        await response.text().catch(() => '')
        await sleep(Math.min(seconds, MAX_RETRY_WAIT_SECONDS) * 1000)
        continue
      }

      const text = await response.text().catch(() => '')
      if (!response.ok) {
        let detail = ''
        try {
          detail = String(JSON.parse(text)?.error ?? '')
        } catch {
          detail = ''
        }
        throw new TenjinApiError(
          `Tenjin ${report} answered ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
          response.status
        )
      }
      try {
        return JSON.parse(text)
      } catch {
        throw new TenjinApiError(`Tenjin ${report} answered with a body that is not JSON`, response.status)
      }
    }
  }

  async function reportPages(
    report: ReportName,
    query: Record<string, string>,
    onPage: (rows: Record<string, unknown>[], page: number) => Promise<void>
  ): Promise<{ pages: number; rows: number }> {
    if (!token) {
      throw new TenjinApiError('TENJIN_API_TOKEN is not configured', null)
    }
    let url: string | null = `${baseUrl}/v2/reports/${report}?${new URLSearchParams(query).toString()}`
    let pages = 0
    let rows = 0
    while (url) {
      if (pages >= MAX_PAGES) {
        throw new TenjinApiError(`Tenjin ${report}: more than ${MAX_PAGES} pages, stopping`, null)
      }
      const body = await get(url, report)
      const data: unknown[] = Array.isArray(body?.data) ? body.data : []
      const pageRows = data.map((item: any) => (item?.attributes ?? {}) as Record<string, unknown>)
      pages++
      rows += pageRows.length
      await onPage(pageRows, pages)
      url = nextUrl(body?.links?.next)
    }
    return { pages, rows }
  }

  /** The next page, which must stay on Tenjin's host: the token goes with it. */
  function nextUrl(next: unknown): string | null {
    if (typeof next !== 'string' || next.length === 0) {
      return null
    }
    const resolved = new URL(next, baseUrl)
    if (resolved.origin !== origin) {
      throw new TenjinApiError('Tenjin pagination pointed outside api.tenjin.com, stopping', null)
    }
    return resolved.toString()
  }

  return {
    isConfigured: () => token.length > 0,
    appIds: () => [...appIds],
    reportPages
  }
}
