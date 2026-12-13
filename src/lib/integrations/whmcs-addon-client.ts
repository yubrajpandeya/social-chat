import { createHash, createHmac, randomBytes } from 'node:crypto'

export const WHMCS_SUPPORT_PATH = '/api/v1/support'

type Method = 'GET' | 'POST'

type AddonConfig = {
  endpoint: URL
  integration: string
  workspace: string
  secret: Buffer
}

type RequestOptions = {
  method: Method
  logicalPath: string
  conversation: string
  grant?: string
  body?: object
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function getWhmcsAddonConfig(accountId: string, env: Readonly<Record<string, string | undefined>> = process.env): AddonConfig | null {
  const { WHMCS_URL, BISUP_INTEGRATION, BISUP_WORKSPACE, BISUP_SECRET } = env
  if (!BISUP_WORKSPACE || !UUID.test(BISUP_WORKSPACE) || accountId !== BISUP_WORKSPACE ||
      !BISUP_INTEGRATION || !/^[A-Za-z0-9_.-]+$/.test(BISUP_INTEGRATION) ||
      !BISUP_SECRET || !/^[0-9a-f]{64}$/.test(BISUP_SECRET)) return null

  const base = URL.parse(WHMCS_URL ?? '')
  if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return null
  base.pathname = base.pathname.replace(/\/+$/, '') + '/'
  return {
    endpoint: new URL('modules/addons/bisup_support/api.php', base),
    integration: BISUP_INTEGRATION,
    workspace: BISUP_WORKSPACE,
    secret: Buffer.from(BISUP_SECRET, 'hex'),
  }
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

export function signWhmcsAddonRequest(config: AddonConfig, args: {
  method: Method
  logicalPath: string
  conversation: string
  timestamp: string
  nonce: string
  grant: string
  rawBody: string
}) {
  return createHmac('sha256', config.secret).update([
    'BS1',
    config.integration,
    args.method,
    args.logicalPath,
    args.timestamp,
    args.nonce,
    config.workspace,
    args.conversation,
    sha256(args.grant),
    sha256(args.rawBody),
  ].join('\n'), 'utf8').digest('hex')
}

export class WhmcsAddonError extends Error {
  constructor(readonly status: number | null, readonly retryAfterSeconds?: number, readonly code?: string) {
    super('The WHMCS verification addon could not complete the request.')
    this.name = 'WhmcsAddonError'
  }
}

export async function requestWhmcsAddon(config: AddonConfig, args: RequestOptions): Promise<unknown> {
  const { method, logicalPath, conversation, grant = '', body } = args
  if (!UUID.test(conversation) || !/^\/api\/v1\/support\/[a-z0-9/-]{1,150}$/.test(logicalPath) ||
      (grant !== '' && !/^[a-f0-9]{64}$/.test(grant)) || (method === 'GET' && body !== undefined)) {
    throw new WhmcsAddonError(null)
  }

  const rawBody = body === undefined ? '' : JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(32).toString('hex')
  const signature = signWhmcsAddonRequest(config, { method, logicalPath, conversation, timestamp, nonce, grant, rawBody })
  const url = new URL(config.endpoint)
  url.searchParams.set('route', logicalPath)

  try {
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Bisup-Integration': config.integration,
        'X-Bisup-Workspace': config.workspace,
        'X-Bisup-Conversation': conversation,
        'X-Bisup-Timestamp': timestamp,
        'X-Bisup-Nonce': nonce,
        'X-Bisup-Signature': signature,
        'X-Bisup-Grant': grant,
      },
      body: body === undefined ? undefined : rawBody,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    const envelope: unknown = await response.json().catch(() => null)
    const result = envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? envelope as Record<string, unknown> : null
    if (!response.ok) {
      const retryAfter = response.headers.get('Retry-After')
      const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
        : retryAfter ? Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000) : NaN
      const code = result?.ok === false && typeof result.error === 'string' &&
        ['invalid_grant', 'permissions_changed', 'not_found', 'not_approved'].includes(result.error)
        ? result.error : undefined
      throw new WhmcsAddonError(response.status, Number.isFinite(seconds) ? Math.max(0, seconds) : undefined, code)
    }
    const data = result?.data
    if (result?.ok !== true || !data || typeof data !== 'object' || Array.isArray(data)) {
      throw new WhmcsAddonError(response.status)
    }
    return data
  } catch (error) {
    if (error instanceof WhmcsAddonError) throw error
    throw new WhmcsAddonError(null)
  }
}
