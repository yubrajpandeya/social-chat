import { requestWhmcsAddon, WhmcsAddonError, WHMCS_SUPPORT_PATH } from './whmcs-addon-client'
import { validateWhmcsGrant, whmcsId, type AccountScope, type WhmcsConfig, type WhmcsGrant } from './whmcs'
import { extraGatewayReadScopes, gatewayReadScopes } from './whmcs-gateway-scopes'

const prefix = WHMCS_SUPPORT_PATH + '/gateway/v1/'
const invoiceFilters = ['all','paid','unpaid','overdue'] as const
type Filter = typeof invoiceFilters[number]

export function gatewayReadsEnabled() { return process.env.BISUP_WHMCS_GATEWAY_READS === 'true' }

function invalid(): never { throw new Error('Invalid WHMCS Management Gateway response.') }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

function text(value: unknown, max = 240) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) return invalid()
  return value
}

function decimal(value: unknown) {
  const amount = text(value, 26)
  return /^-?\d{1,16}(\.\d{1,8})?$/.test(amount) ? amount : invalid()
}

function currency(value: unknown) {
  const code = text(value, 3)
  return /^[A-Z]{3}$/.test(code) ? code : invalid()
}

function recordId(value: unknown) {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (!whmcsId(id)) return invalid()
  return id
}

export async function discoverGateway(config: WhmcsConfig, conversationId: string) {
  if (!gatewayReadsEnabled()) return null
  let reply: unknown
  try {
    reply = await requestWhmcsAddon(config.addon, { conversation: conversationId, method: 'GET', logicalPath: prefix + 'capabilities' })
  } catch (error) {
    if (error instanceof WhmcsAddonError && error.status === 404) return null
    throw error
  }
  const value = object(reply)
  if (value.version !== 1 || !Array.isArray(value.scopes) || value.scopes.length > 40 ||
      !value.scopes.every(scope => typeof scope === 'string') || !Array.isArray(value.reads) || value.reads.length > 15 ||
      !value.reads.every(read => typeof read === 'string')) return invalid()
  return { version: 1, scopes: new Set(value.scopes as string[]), reads: new Set(value.reads as string[]) }
}

export async function discoverGatewayReadScopes(config: WhmcsConfig, conversationId: string, scope?: AccountScope) {
  if (!gatewayReadsEnabled()) return []
  try {
    const capabilities = await discoverGateway(config, conversationId)
    const requested = scope ? gatewayReadScopes[scope as keyof typeof gatewayReadScopes] ?? [] : extraGatewayReadScopes
    return requested.filter(value => capabilities?.scopes.has(value))
  } catch {
    // The established verification workflow remains available during gateway maintenance.
    return []
  }
}

async function authorize(config: WhmcsConfig, grant: WhmcsGrant, scope: AccountScope, extra?: string) {
  if (!gatewayReadsEnabled() || !grant.scopes.includes(scope)) return false
  const validation = await validateWhmcsGrant(config, grant)
  return validation.state === 'valid' && validation.scopes.includes(scope) && (!extra || !!validation.gatewayScopes?.includes(extra))
}

function read(config: WhmcsConfig, grant: WhmcsGrant, path: string) {
  return requestWhmcsAddon(config.addon, { conversation: grant.conversation_id, method: 'GET', logicalPath: prefix + path, grant: grant.token })
}

function paymentLink(config: WhmcsConfig, value: unknown, id: string) {
  const url = URL.parse(text(value, 2048))
  if (!url || url.origin !== config.portal.origin || url.pathname !== new URL('viewinvoice.php', config.portal).pathname ||
    url.username || url.password || url.hash || url.searchParams.size !== 1 || url.searchParams.get('id') !== id) return invalid()
  return url.href
}

function invoiceSummary(config: WhmcsConfig, value: unknown) {
  const row = object(value)
  const id = recordId(row.invoice_id)
  return { id, number: text(row.invoice_number, 80), status: text(row.status, 60), due: text(row.due_on, 10),
    total: decimal(row.total), currency: currency(row.currency), url: paymentLink(config, row.url, id) }
}

async function page<T>(config: WhmcsConfig, grant: WhmcsGrant, collection: string, offset: number, parse: (value: unknown) => T) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000 || offset % 50) return invalid()
  const data = object(await read(config, grant, collection + '/page/' + offset))
  if (data.offset !== offset || data.limit !== 50 || !Array.isArray(data.items) || data.items.length > 50 ||
    (data.next_offset !== null && (data.next_offset !== offset + 50 || data.items.length !== 50 || offset >= 10_000))) return invalid()
  return { items: data.items.map(parse), nextOffset: data.next_offset as number | null }
}

export async function gatewayInvoices(config: WhmcsConfig, grant: WhmcsGrant, filter: Filter = 'unpaid', offset = 0) {
  if (!invoiceFilters.includes(filter) || !await authorize(config, grant, 'invoices')) return null
  return page(config, grant, 'invoices/' + filter, offset, value => invoiceSummary(config, value))
}

export async function gatewayInvoice(config: WhmcsConfig, grant: WhmcsGrant, id: string) {
  if (!whmcsId(id) || !await authorize(config, grant, 'invoices')) return null
  const value = object(await read(config, grant, 'invoices/' + id))
  const summary = invoiceSummary(config, value)
  if (summary.id !== id || !Array.isArray(value.items) || value.items.length > 500) return invalid()
  return { ...summary, balance: decimal(value.balance), subtotal: decimal(value.subtotal), credit: decimal(value.credit),
    tax: decimal(value.tax), secondTax: decimal(value.tax2), paidAt: value.paid_at === null ? null : text(value.paid_at, 30),
    items: value.items.map(entry => {
      const row = object(entry)
      return { description: text(row.description, 2_000), amount: decimal(row.amount) }
    }) }
}

export async function gatewayCredit(config: WhmcsConfig, grant: WhmcsGrant) {
  if (!await authorize(config, grant, 'invoices', 'credits:read')) return null
  const value = object(await read(config, grant, 'credit'))
  return { credit: decimal(value.credit), currency: currency(value.currency) }
}

export async function gatewayTransactions(config: WhmcsConfig, grant: WhmcsGrant, offset = 0) {
  if (!await authorize(config, grant, 'invoices', 'transactions:read')) return null
  return page(config, grant, 'transactions', offset, value => {
    const row = object(value)
    if (typeof row.is_refund !== 'boolean') return invalid()
    return { id: recordId(row.id), date: text(row.date, 30), currency: currency(row.currency),
      amountIn: decimal(row.amount_in), amountOut: decimal(row.amount_out), fees: decimal(row.fees),
      refund: row.is_refund, invoiceId: row.invoice_id === null ? null : recordId(row.invoice_id) }
  })
}

export async function gatewayDomain(config: WhmcsConfig, grant: WhmcsGrant, id: string) {
  if (!whmcsId(id) || !await authorize(config, grant, 'domains')) return null
  const value = object(await read(config, grant, 'domains/' + id))
  if (recordId(value.id) !== id || typeof value.auto_renew !== 'boolean') return invalid()
  const capability = object(await read(config, grant, 'domains/' + id + '/capabilities'))
  if (recordId(capability.domain_id) !== id) return invalid()
  const allowed = object(capability.capabilities)
  const [nameserver, lock] = await Promise.all([
    allowed['domain.nameservers.read'] === true ? read(config, grant, 'domains/' + id + '/nameservers').then(object) : null,
    allowed['domain.lock.read'] === true ? read(config, grant, 'domains/' + id + '/lock').then(object) : null,
  ])
  if ((nameserver && (recordId(nameserver.domain_id) !== id || !Array.isArray(nameserver.nameservers) || nameserver.nameservers.length > 5)) ||
      (lock && (recordId(lock.domain_id) !== id || typeof lock.locked !== 'boolean'))) return invalid()
  return { id, domain: text(value.domain, 253), status: text(value.status), expiry: text(value.expiry_on, 10),
    nextDue: text(value.next_due_on, 10), autoRenew: value.auto_renew, recurring: decimal(value.recurring_amount),
    currency: currency(value.currency), nameservers: (nameserver?.nameservers as unknown[] | undefined)?.map(host => text(host, 253)),
    locked: lock?.locked as boolean | undefined }
}

export async function gatewayService(config: WhmcsConfig, grant: WhmcsGrant, id: string) {
  if (!whmcsId(id) || !await authorize(config, grant, 'services')) return null
  const value = object(await read(config, grant, 'services/' + id))
  if (recordId(value.id) !== id) return invalid()
  return { id, name: text(value.name), status: text(value.status), domain: text(value.domain, 253),
    cycle: text(value.billingcycle), renewal: text(value.nextduedate, 10), registered: text(value.registered_on, 10),
    recurring: decimal(value.recurringamount), currency: currency(value.currency) }
}
