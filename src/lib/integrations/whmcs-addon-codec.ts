import { WHMCS_SUPPORT_PATH } from './whmcs-addon-client'
import type { AddonIdentity, OwnedRecord, RecordKind, WhmcsAddonContract, WhmcsRecords } from './whmcs-addon-contract'
import { extraGatewayReadScopes } from './whmcs-gateway-scopes'

// Verified against the RC Api.php and Whmcs.php (also shipped in the
// Login Hotfix for reads) and Secure Link v3 Verification.php.
type WireObject = Record<string, unknown>
const invalid = (): never => { throw new Error('Invalid WHMCS addon response.') }
const hexId = /^[a-f0-9]{64}$/
const scopes = new Set(['account:read', 'services:read', 'domains:read', 'invoices:read',
  'tickets:read', 'tickets:create', 'tickets:reply', ...extraGatewayReadScopes])

function object(value: unknown): WireObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as WireObject
}

function text(value: unknown, max = 500): string {
  if (typeof value !== 'string' || value.length > max) return invalid()
  return value
}

function optionalText(value: unknown, max?: number): string {
  return value == null ? '' : text(value, max)
}

function hex(value: unknown): string {
  const result = text(value, 64)
  return hexId.test(result) ? result : invalid()
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid()
  return value
}

function identifier(value: unknown): string {
  const result = typeof value === 'number' ? String(integer(value, 1, Number.MAX_SAFE_INTEGER)) : text(value, 16)
  return /^[1-9][0-9]{0,15}$/.test(result) && Number.isSafeInteger(Number(result)) ? result : invalid()
}

function expiry(value: unknown): string {
  return new Date(integer(value, 1, 253402300799) * 1000).toISOString()
}

function date(value: unknown): string {
  const result = optionalText(value, 10)
  if (result === '' || result === '0000-00-00') return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) return invalid()
  const day = new Date(result + 'T00:00:00Z')
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === result ? result : invalid()
}

function amount(value: unknown): string {
  if (value == null || value === '') return ''
  const result = typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value, 24)
  return /^-?\d{1,18}(?:\.\d{1,4})?$/.test(result) ? result : invalid()
}

function currency(value: unknown): string {
  const result = optionalText(value, 3)
  return result === '' || /^[A-Z]{3}$/.test(result) ? result : invalid()
}

function identity(row: WireObject): AddonIdentity {
  if (!Array.isArray(row.scopes) || !row.scopes.length || row.scopes.length > scopes.size) return invalid()
  const authorized = row.scopes.map(scope => {
    if (typeof scope !== 'string' || !scopes.has(scope)) return invalid()
    return scope
  })
  return { grantId: hex(row.grant_id), userId: identifier(row.user_id), clientId: identifier(row.client_id),
    scopes: [...new Set(authorized)], expiresAt: expiry(row.expires) }
}

function account(row: WireObject): OwnedRecord<WhmcsRecords['account']> {
  const clientId = identifier(row.client_id)
  const email = text(row.masked_email)
  if (email !== '' && !/^[^@\s]\*\*\*@\*\*\*$/u.test(email)) return invalid()
  return { clientId, record: { id: clientId, name: text(row.display_name), email, status: optionalText(row.status) } }
}

// Row ownership is enforced in Whmcs::read using the validated grant's
// client ID. WHMCS strips internal owner columns from these projections.
const readRow = {
  account: (row: WireObject) => account(row),
  services: (row: WireObject) => ({
    clientId: null,
    record: { id: identifier(row.id), name: optionalText(row.name), domain: optionalText(row.domain),
      status: optionalText(row.status), renewal: date(row.nextduedate) },
  }),
  domains: (row: WireObject) => ({
    clientId: null,
    record: { id: identifier(row.id), name: optionalText(row.domainname ?? row.domain),
      status: optionalText(row.status), renewal: date(row.expirydate) },
  }),
  invoices: (row: WireObject, single: boolean) => ({
    clientId: null,
    record: { id: identifier(single ? row.invoiceid : row.id), status: optionalText(row.status),
      due: date(row.duedate), total: amount(row.total), currency: currency(row.currency) },
  }),
  tickets: (row: WireObject, single: boolean) => ({
    clientId: null,
    record: { id: identifier(single ? row.ticketid : row.id), number: optionalText(row.tid, 40),
      status: optionalText(row.status), subject: optionalText(row.subject) },
  }),
} satisfies { [K in RecordKind]: (row: WireObject, single: boolean) => OwnedRecord<WhmcsRecords[K]> }

export const bisupSupportRcContract: WhmcsAddonContract = {
  challenge(value) {
    const row = object(value)
    return { id: hex(row.challenge_id), approvalUrl: text(row.verification_url, 2048), expiresAt: expiry(row.expires) }
  },
  challengeState(value) {
    switch (object(value).status) {
      case 'pending': return 'pending'
      case 'approved': return 'approved'
      case 'expired': return 'expired'
      case 'cancelled': return 'declined'
      default: return invalid()
    }
  },
  grant(value) {
    const row = object(value)
    return { ...identity(row), token: hex(row.grant_token) }
  },
  session(value) {
    return { state: 'valid', identity: identity(object(value)) }
  },
  revocation(value) {
    return object(value).revoked === true
  },
  records<K extends RecordKind>(value: unknown, kind: K, single: boolean, expectedOffset: number) {
    const row = object(value)
    const decode: (item: WireObject, detail: boolean) => OwnedRecord<WhmcsRecords[K]> =
      (readRow as { [P in RecordKind]: (item: WireObject, detail: boolean) => OwnedRecord<WhmcsRecords[P]> })[kind]
    if (single) return { items: [decode(row, true)], nextPath: null }
    if (kind === 'account') return invalid()
    const offset = integer(row.offset, 0, 2147483647)
    const limit = integer(row.limit, 50, 50)
    if (offset !== expectedOffset || !Array.isArray(row.items) || row.items.length > limit) return invalid()
    return {
      items: row.items.map(item => decode(object(item), false)),
      nextPath: row.items.length === limit && offset + limit <= 2147483647
        ? WHMCS_SUPPORT_PATH + '/' + kind + '/page/' + (offset + limit) : null,
    }
  },
  // Ticket writes require separate compatibility testing. No live write codec.
}
