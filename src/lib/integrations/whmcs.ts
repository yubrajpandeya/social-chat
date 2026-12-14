import { getWhmcsAddonConfig, requestWhmcsAddon, WhmcsAddonError, WHMCS_SUPPORT_PATH } from './whmcs-addon-client'
import { installedWhmcsContract, type AddonIdentity, type OwnedRecord, type RecordKind, type WhmcsRecords } from './whmcs-addon-contract'
import { extraGatewayReadScopes } from './whmcs-gateway-scopes'

const scopeMap = {
  account: 'account:read', services: 'services:read', domains: 'domains:read',
  invoices: 'invoices:read', tickets: 'tickets:read',
} as const
export type AccountScope = keyof typeof scopeMap
export type WhmcsScope = AccountScope | 'ticket.create' | 'ticket.reply'
export const addonReadScopes = Object.values(scopeMap)
export const accountScopes = Object.keys(scopeMap) as AccountScope[]
export const addonReadScope = (scope: AccountScope) => scopeMap[scope]
export type WhmcsGrant = {
  id: string; account_id: string; channel_id: string; conversation_id: string
  client_id: string; addon_user_id: string; scopes: WhmcsScope[]
  verified_at: string; expires_at: string; revoked_at: string | null
  token: string; addon_grant_id?: string
}

export function getWhmcsConfig(accountId: string) {
  const addon = getWhmcsAddonConfig(accountId)
  const contract = installedWhmcsContract()
  if (!addon) return null
  return { addon, contract, portal: new URL('../../../', addon.endpoint) }
}

export type WhmcsConfig = NonNullable<ReturnType<typeof getWhmcsConfig>>
export const whmcsId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)
const row = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function mapWhmcsScopes(config: WhmcsConfig, scopes: string[]): WhmcsScope[] {
  const allowed: WhmcsScope[] = []
  for (const scope of Object.keys(scopeMap) as AccountScope[]) {
    if (scopes.includes(scopeMap[scope])) allowed.push(scope)
  }
  const ticket = config.contract.ticket
  if (ticket) {
    if (scopes.includes(ticket.createScope)) allowed.push('ticket.create')
    if (scopes.includes(ticket.replyScope)) allowed.push('ticket.reply')
  }
  return allowed
}

export function ticketWritesEnabled(config: WhmcsConfig) {
  return process.env.BISUP_WHMCS_TICKET_WRITES === 'true' && config.contract.ticket !== undefined
}

function validLocalGrant(config: WhmcsConfig, grant: WhmcsGrant) {
  return grant.account_id === config.addon.workspace && !grant.revoked_at &&
    Date.parse(grant.expires_at) > Date.now() && whmcsId(grant.client_id) && whmcsId(grant.addon_user_id)
}

export type Validation = { state: 'valid'; scopes: WhmcsScope[]; expiresAt: string; gatewayScopes?: string[] } | { state: 'expired' | 'revoked' }

export async function validateWhmcsGrant(config: WhmcsConfig, grant: WhmcsGrant): Promise<Validation> {
  if (!validLocalGrant(config, grant)) return { state: grant.revoked_at ? 'revoked' : 'expired' }
  let raw: unknown
  try {
    raw = await grantRequest(config, grant, WHMCS_SUPPORT_PATH + '/sessions/validate', 'POST')
  } catch (error) {
    if (error instanceof WhmcsAddonError &&
        ((error.status === 401 && error.code === 'invalid_grant') ||
         (error.status === 403 && error.code === 'permissions_changed') ||
         (error.status === 404 && error.code === 'not_found'))) return { state: 'revoked' }
    throw error
  }
  const session = config.contract.session(raw)
  if (session.state !== 'valid') return session
  const { identity } = session
  if (identity.clientId !== grant.client_id || identity.userId !== grant.addon_user_id ||
      (grant.addon_grant_id && identity.grantId !== grant.addon_grant_id)) return { state: 'revoked' }
  const expires = Math.min(Date.parse(identity.expiresAt), Date.parse(grant.expires_at))
  if (!(expires > Date.now())) return { state: 'expired' }
  const gatewayScopes = identity.scopes.filter(scope => extraGatewayReadScopes.includes(scope))
  return { state: 'valid', expiresAt: new Date(expires).toISOString(),
    ...(gatewayScopes.length ? { gatewayScopes } : {}),
    scopes: mapWhmcsScopes(config, identity.scopes).filter(scope => grant.scopes.includes(scope)) }
}

function grantRequest(config: WhmcsConfig, grant: WhmcsGrant, logicalPath: string, method: 'GET' | 'POST', body?: object) {
  return requestWhmcsAddon(config.addon, { method, logicalPath, conversation: grant.conversation_id, grant: grant.token, body })
}

async function assertScope(config: WhmcsConfig, grant: WhmcsGrant, scope: WhmcsScope) {
  if (!grant.scopes.includes(scope)) throw new Error('WHMCS permission is unavailable.')
  const validation = await validateWhmcsGrant(config, grant)
  if (validation.state !== 'valid' || !validation.scopes.includes(scope)) throw new Error('WHMCS permission is unavailable.')
}

async function readRecords<K extends RecordKind>(config: WhmcsConfig, grant: WhmcsGrant, kind: K, id?: string): Promise<WhmcsRecords[K][]> {
  await assertScope(config, grant, kind)
  if (id !== undefined && !whmcsId(id)) throw new Error('Invalid WHMCS record ID.')
  const collection = WHMCS_SUPPORT_PATH + '/' + kind
  // The supplied route list has no domain detail endpoint.
  const single = kind === 'account' || (id !== undefined && kind !== 'domains')
  let path: string | null = single && id && kind !== 'account' ? collection + '/' + id : collection
  const visited = new Set<string>()
  const output: WhmcsRecords[K][] = []
  for (let page = 0; path && page < 4; page++) {
    if (visited.has(path)) throw new Error('WHMCS returned a pagination loop.')
    visited.add(path)
    let raw: unknown
    try {
      raw = await grantRequest(config, grant, path, 'GET')
    } catch (error) {
      if (id && kind !== 'account' && error instanceof WhmcsAddonError &&
          error.status === 404 && error.code === 'not_found') return []
      throw error
    }
    const parsed: { items: OwnedRecord<WhmcsRecords[K]>[]; nextPath: string | null } =
      config.contract.records(raw, kind, single, page * 50)
    if (single && (parsed.items.length > 1 || parsed.nextPath)) throw new Error('Invalid WHMCS record response.')
    for (const { clientId, record } of parsed.items) {
      if (clientId !== null && clientId !== grant.client_id) continue
      if (id && record.id !== id) continue
      output.push(record)
    }
    path = parsed.nextPath
    if (path && path !== collection + '/page/' + ((page + 1) * 50)) throw new Error('Invalid WHMCS pagination path.')
  }
  return output
}

export async function whmcsAccount(config: WhmcsConfig, grant: WhmcsGrant) {
  const [account] = await readRecords(config, grant, 'account', grant.client_id)
  if (!account || account.id !== grant.client_id) throw new Error('WHMCS account mismatch.')
  const [local, host] = account.email.split('@')
  return { ...account, email: local && host ? local[0] + '***@' + host : '' }
}

export const whmcsServices = (config: WhmcsConfig, grant: WhmcsGrant, id?: string) => readRecords(config, grant, 'services', id)
export const whmcsDomains = (config: WhmcsConfig, grant: WhmcsGrant, id?: string) => readRecords(config, grant, 'domains', id)
export const whmcsTickets = (config: WhmcsConfig, grant: WhmcsGrant, id?: string) => readRecords(config, grant, 'tickets', id)
export async function whmcsInvoices(config: WhmcsConfig, grant: WhmcsGrant, id?: string) {
  const records = await readRecords(config, grant, 'invoices', id)
  return id ? records : records.filter(item => ['unpaid', 'overdue'].includes(item.status.toLowerCase()))
}

export async function revokeWhmcsGrant(config: WhmcsConfig, grant: WhmcsGrant) {
  if (!validLocalGrant(config, grant)) return false
  return config.contract.revocation(await grantRequest(config, grant, WHMCS_SUPPORT_PATH + '/sessions/revoke', 'POST'))
}

export const TICKET_DEPARTMENTS = ['technical', 'billing', 'sales', 'general'] as const
export type TicketDepartment = typeof TICKET_DEPARTMENTS[number]
export type TicketDraft =
  | { action: 'ticket.create'; department: TicketDepartment; subject: string; description: string; serviceId?: string }
  | { action: 'ticket.reply'; ticketId: string; description: string }

export function ticketDepartmentId(department: TicketDepartment) {
  const id = process.env['WHMCS_DEPARTMENT_' + department.toUpperCase()]
  return whmcsId(id) ? id : null
}

export function containsSupportSecret(text: string) {
  if (/\b(pin|otp|password|passcode|epp|auth[ -]?code|api[ -]?key|verification[ -]?code|access[ -]?token|client[ -]?secret)\b|पासवर्ड|गोप्य कोड|[?&]challenge=|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|^\s*[\d\u0966-\u096f]{4,10}\s*$/iu.test(text)) return true
  const portal = URL.parse(process.env.WHMCS_URL ?? 'https://my.bisup.com')
  return !!portal && (text.match(/https:\/\/[^\s<>]+/giu) ?? []).some(link => URL.parse(link)?.origin === portal.origin)
}

export function cleanTicketDraft(value: unknown): TicketDraft | null {
  const input = row(value)
  const description = typeof input.description === 'string' ? input.description.trim() : ''
  if (!description || description.length > 650 || containsSupportSecret(description)) return null
  if (input.action === 'ticket.reply' && whmcsId(input.ticketId)) return { action: input.action, ticketId: input.ticketId, description }
  if (input.action !== 'ticket.create') return null
  const department = TICKET_DEPARTMENTS.find(name => name === input.department)
  const subject = typeof input.subject === 'string' ? input.subject.trim() : ''
  if (!department || !subject || subject.length > 150 || /[\r\n]/.test(subject) || containsSupportSecret(subject)) return null
  if (input.serviceId && !whmcsId(input.serviceId)) return null
  return { action: input.action, department, subject, description, serviceId: input.serviceId as string | undefined }
}


export async function validateTicketTarget(config: WhmcsConfig, grant: WhmcsGrant, draft: TicketDraft) {
  if (!ticketWritesEnabled(config)) return false
  await assertScope(config, grant, draft.action)
  if (draft.action === 'ticket.reply') return (await whmcsTickets(config, grant, draft.ticketId)).length === 1
  if (!ticketDepartmentId(draft.department)) return false
  return !draft.serviceId || (await whmcsServices(config, grant, draft.serviceId)).length === 1
}

export async function submitWhmcsTicket(config: WhmcsConfig, grant: WhmcsGrant, draft: TicketDraft, idempotencyKey: string) {
  const codec = config.contract.ticket
  if (!codec || !await validateTicketTarget(config, grant, draft)) throw new Error('WHMCS ticket writes are unavailable.')
  const path = draft.action === 'ticket.create' ? '/tickets' : '/tickets/' + draft.ticketId + '/replies'
  const body = codec.body(draft.action === 'ticket.create'
    ? { ...draft, departmentId: ticketDepartmentId(draft.department)! } : draft, idempotencyKey)
  const result = codec.result(await grantRequest(config, grant, WHMCS_SUPPORT_PATH + path, 'POST', body))
  if (!whmcsId(result.id) || !/^[A-Za-z0-9-]{1,40}$/.test(result.number) ||
      (draft.action === 'ticket.reply' && result.id !== draft.ticketId)) throw new Error('Invalid WHMCS ticket result.')
  return result
}

export function validateAddonIdentity(identity: AddonIdentity) {
  return whmcsId(identity.clientId) && whmcsId(identity.userId) &&
    Array.isArray(identity.scopes) && identity.scopes.every(scope => typeof scope === 'string') &&
    Date.parse(identity.expiresAt) > Date.now()
}

export async function getWhmcsCustomer(config: WhmcsConfig, grant: WhmcsGrant) {
  const [account, services, domains, invoices, tickets] = await Promise.all([
    grant.scopes.includes('account') ? whmcsAccount(config, grant) : null,
    grant.scopes.includes('services') ? whmcsServices(config, grant) : [],
    grant.scopes.includes('domains') ? whmcsDomains(config, grant) : [],
    grant.scopes.includes('invoices') ? whmcsInvoices(config, grant) : [],
    grant.scopes.includes('tickets') ? whmcsTickets(config, grant) : [],
  ])
  return { account, services, domains, invoices, tickets }
}
export type WhmcsCustomer = Awaited<ReturnType<typeof getWhmcsCustomer>>
