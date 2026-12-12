type Row = Record<string, unknown>
type Command = 'GetClientsDetails' | 'GetClientsProducts' | 'GetClientsDomains' | 'GetInvoices' |
  'GetInvoice' | 'GetTickets' | 'GetTicket' | 'OpenTicket' | 'AddTicketReply'
export const WHMCS_SCOPES = ['account', 'services', 'domains', 'invoices', 'tickets', 'ticket.create', 'ticket.reply'] as const
export type WhmcsScope = typeof WHMCS_SCOPES[number]
export type WhmcsGrant = { id: string; client_id: string; scopes: WhmcsScope[]; verified_at: string; expires_at: string; revoked_at: string | null }
type Config = { endpoint: URL; portal: URL; identifier: string; secret: string }

export function getWhmcsConfig(accountId: string): Config | null {
  const { WHMCS_WORKSPACE_ID, WHMCS_API_IDENTIFIER, WHMCS_API_SECRET, WHMCS_BASE_URL } = process.env
  if (accountId !== WHMCS_WORKSPACE_ID || !WHMCS_API_IDENTIFIER || !WHMCS_API_SECRET) return null
  const portal = URL.parse(WHMCS_BASE_URL || 'https://my.bisup.com')
  if (!portal || portal.protocol !== 'https:' || portal.username || portal.password || portal.search || portal.hash) return null
  portal.pathname = portal.pathname.replace(/\/+$/, '') + '/'
  return { portal, endpoint: new URL('includes/api.php', portal), identifier: WHMCS_API_IDENTIFIER, secret: WHMCS_API_SECRET }
}

export const whmcsId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const field = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, 300) : ''
const date = (value: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(field(value)) && field(value) !== '0000-00-00' ? field(value) : ''
const amount = (value: unknown) => /^-?\d+(\.\d{1,4})?$/.test(field(value)) ? field(value) : ''
const currency = (value: unknown) => /^[A-Z]{3}$/.test(field(value)) ? field(value) : ''

async function request(config: Config, action: Command, params: Record<string, string>) {
  const response = await fetch(config.endpoint, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ ...params, action, username: config.identifier, password: config.secret, responsetype: 'json' }),
  })
  if (!response.ok) throw new Error('WHMCS returned an HTTP error.')
  const result = row(await response.json())
  if (result.result !== 'success') throw new Error('WHMCS did not confirm the request.')
  return result
}

async function ownedRows(config: Config, action: Command, params: Record<string, string>,
  wrapper: string, key: string, owner: string, clientId: string) {
  const output: Row[] = []
  for (let offset = 0; offset < 200; offset += 50) {
    const response = await request(config, action, { ...params, limitstart: String(offset), limitnum: '50' })
    const values = row(response[wrapper])[key]
    const rows = Array.isArray(values) ? values : Object.keys(row(values)).length ? [values] : []
    output.push(...rows.map(row).filter(item => field(item[owner]) === clientId && whmcsId(field(item.id))))
    if (offset + 50 >= Number(response.totalresults) || rows.length === 0 || !Number.isFinite(Number(response.totalresults))) break
  }
  return output
}

function assertScope(grant: WhmcsGrant, scope: WhmcsScope) {
  if (grant.revoked_at || !(Date.parse(grant.expires_at) > Date.now()) ||
      !grant.scopes.includes(scope) || !whmcsId(grant.client_id)) throw new Error('WHMCS permission is unavailable.')
  return grant.client_id
}

const service = (item: Row) => ({ id: field(item.id), name: field(item.name), domain: field(item.domain),
  status: field(item.status), renewal: date(item.nextduedate) })
const domain = (item: Row) => ({ id: field(item.id), name: field(item.domainname),
  status: field(item.status), renewal: date(item.expirydate) })
const invoice = (item: Row) => ({ id: field(item.id), status: field(item.status), due: date(item.duedate),
  total: amount(item.total), currency: currency(item.currencycode ?? item.currency_code) })
const ticket = (item: Row) => ({ id: field(item.id), number: field(item.tid), status: field(item.status), subject: field(item.subject) })

async function clientDetails(config: Config, id: string) {
  const result = await request(config, 'GetClientsDetails', { clientid: id, stats: 'false' })
  const client = row(result.client)
  if (field(client.id ?? client.client_id ?? result.client_id) !== id) throw new Error('WHMCS account mismatch.')
  return client
}

export async function whmcsAccount(config: Config, grant: WhmcsGrant) {
  const id = assertScope(grant, 'account')
  const client = await clientDetails(config, id)
  const [local, host] = field(client.email).split('@')
  return { id, name: field(client.fullname) || [field(client.firstname), field(client.lastname)].filter(Boolean).join(' '),
    status: field(client.status), email: local && host ? local[0] + '***@' + host : '' }
}

export async function whmcsServices(config: Config, grant: WhmcsGrant, id?: string) {
  const clientid = assertScope(grant, 'services')
  if (id !== undefined && !whmcsId(id)) throw new Error('Invalid service ID.')
  const rows = await ownedRows(config, 'GetClientsProducts', { clientid, ...(id ? { serviceid: id } : {}) }, 'products', 'product', 'clientid', clientid)
  return rows.filter(item => !id || field(item.id) === id).map(service)
}

export async function whmcsDomains(config: Config, grant: WhmcsGrant, id?: string) {
  const clientid = assertScope(grant, 'domains')
  if (id !== undefined && !whmcsId(id)) throw new Error('Invalid domain ID.')
  const rows = await ownedRows(config, 'GetClientsDomains', { clientid, ...(id ? { domainid: id } : {}) }, 'domains', 'domain', 'userid', clientid)
  return rows.filter(item => !id || field(item.id) === id).map(domain)
}

export async function whmcsInvoices(config: Config, grant: WhmcsGrant, id?: string) {
  const userid = assertScope(grant, 'invoices')
  if (id !== undefined) {
    if (!whmcsId(id)) throw new Error('Invalid invoice ID.')
    const item = await request(config, 'GetInvoice', { invoiceid: id })
    if (field(item.userid) !== userid || field(item.invoiceid) !== id) return []
    const details = invoice({ ...item, id })
    if (details.total && !details.currency) details.currency = currency((await clientDetails(config, userid)).currency_code)
    return [details]
  }
  const rows = await ownedRows(config, 'GetInvoices', { userid, status: 'Unpaid' }, 'invoices', 'invoice', 'userid', userid)
  return rows.filter(item => ['unpaid', 'overdue'].includes(field(item.status).toLowerCase())).map(invoice)
}

export async function whmcsTickets(config: Config, grant: WhmcsGrant, id?: string) {
  const clientid = assertScope(grant, 'tickets')
  if (id !== undefined) {
    if (!whmcsId(id)) throw new Error('Invalid ticket ID.')
    const item = await request(config, 'GetTicket', { ticketid: id })
    return field(item.userid) === clientid && field(item.ticketid) === id ? [ticket({ ...item, id })] : []
  }
  return (await ownedRows(config, 'GetTickets', { clientid }, 'tickets', 'ticket', 'userid', clientid)).map(ticket)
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

export const containsSupportSecret = (text: string) =>
  /\b(pin|otp|password|passcode|epp|auth[ -]?code|api[ -]?key|verification[ -]?code|access[ -]?token|client[ -]?secret)\b|पासवर्ड|गोप्य कोड|[?&]challenge=|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|^\s*[\d\u0966-\u096f]{4,10}\s*$/iu.test(text)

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

export async function validateTicketTarget(config: Config, grant: WhmcsGrant, draft: TicketDraft) {
  assertScope(grant, draft.action)
  if (draft.action === 'ticket.reply') return (await whmcsTickets(config, grant, draft.ticketId)).length === 1
  if (!ticketDepartmentId(draft.department)) return false
  return !draft.serviceId || (await whmcsServices(config, grant, draft.serviceId)).length === 1
}

export async function submitWhmcsTicket(config: Config, grant: WhmcsGrant, draft: TicketDraft, checkCurrentGrant: () => Promise<void>) {
  const clientid = assertScope(grant, draft.action)
  if (draft.action === 'ticket.reply') {
    const [existing] = await whmcsTickets(config, grant, draft.ticketId)
    if (!existing?.number) throw new Error('Ticket is unavailable.')
    await checkCurrentGrant()
    assertScope(grant, draft.action)
    await request(config, 'AddTicketReply', { ticketid: existing.id, clientid, message: draft.description })
    return existing
  }
  const deptid = ticketDepartmentId(draft.department)
  if (!deptid || (draft.serviceId && !(await whmcsServices(config, grant, draft.serviceId)).length)) throw new Error('Ticket target is unavailable.')
  await checkCurrentGrant()
  assertScope(grant, draft.action)
  const result = await request(config, 'OpenTicket', { clientid, deptid, subject: draft.subject, message: draft.description,
    ...(draft.serviceId ? { serviceid: draft.serviceId } : {}) })
  const id = field(result.id)
  const number = field(result.tid)
  if (!whmcsId(id) || !/^[A-Za-z0-9-]{1,40}$/.test(number)) throw new Error('WHMCS did not return a ticket number.')
  return { id, number }
}

export async function getWhmcsCustomer(config: Config, grant: WhmcsGrant) {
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
