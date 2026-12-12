// Synthetic wire format used only in tests. It is not an addon response schema.
import type {
  AddonChallengeState, AddonIdentity, RecordKind, WhmcsAddonContract, WhmcsRecords,
} from './whmcs-addon-contract'

const invalid = () => { throw new Error('Invalid synthetic WHMCS response.') }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : invalid()
}
function id(value: unknown) {
  const result = string(value)
  return /^[1-9][0-9]{0,15}$/.test(result) ? result : invalid()
}
function time(value: unknown) {
  const result = string(value)
  return Number.isFinite(Date.parse(result)) ? result : invalid()
}

const fields = {
  account: ['id','name','email','status'],
  services: ['id','name','domain','status','renewal'],
  domains: ['id','name','status','renewal'],
  invoices: ['id','status','due','total','currency'],
  tickets: ['id','number','status','subject'],
} satisfies Record<RecordKind, string[]>

function identity(value: unknown): AddonIdentity {
  const data = object(value)
  if (!Array.isArray(data.scopes)) return invalid()
  return { userId: id(data.user), clientId: id(data.client), scopes: data.scopes.map(string), expiresAt: time(data.expiry) }
}

export const fixtureContract: WhmcsAddonContract = {
  challenge(value) {
    const data = object(object(value).fixture_challenge)
    return { id: string(data.reference), approvalUrl: string(data.approval), expiresAt: time(data.expiry) }
  },
  challengeState(value) {
    const state = string(object(value).fixture_challenge_state)
    return ['pending','approved','declined','expired','revoked','failed'].includes(state) ? state as AddonChallengeState : invalid()
  },
  grant(value) {
    const data = object(object(value).fixture_grant)
    return { ...identity(data), token: string(data.token) }
  },
  session(value) {
    const data = object(object(value).fixture_session)
    if (data.status === 'expired' || data.status === 'revoked') return { state: data.status }
    if (data.status === 'valid') return { state: 'valid', identity: identity(data) }
    return invalid()
  },
  revocation: value => object(value).fixture_revoked === true,
  records<K extends RecordKind>(value: unknown, kind: K, single: boolean) {
    const payload = object(value)
    const items = single ? [payload.fixture_record] : payload.fixture_records
    if (!Array.isArray(items) || items.length > 50) return invalid()
    return {
      items: items.map(record => {
        const row = object(record)
        const data = Object.fromEntries(fields[kind].map(field => [field, field === 'id' ? id(row[field]) : string(row[field])]))
        return { record: data as WhmcsRecords[K], clientId: id(row.client) }
      }),
      nextPath: payload.fixture_next == null ? null : string(payload.fixture_next),
    }
  },
  ticket: {
    createScope: 'fixture:ticket-create',
    replyScope: 'fixture:ticket-reply',
    body(input, idempotencyKey) { return { fixture_ticket: input, fixture_idempotency_key: idempotencyKey } },
    result(value) {
      const data = object(object(value).fixture_ticket_result)
      return { id: id(data.id), number: string(data.number) }
    },
  },
}

export const fixtureWorkspace = '00000000-0000-4000-8000-000000000101'
export const fixtureConversation = '00000000-0000-4000-8000-000000000102'
export const fixtureChannel = '00000000-0000-4000-8000-000000000103'
export const fixtureExpiry = () => new Date(Date.now() + 20 * 60_000).toISOString()
export const fixtureIdentity = (scopes: string[] = ['account:read','services:read','domains:read','invoices:read',
  'tickets:read','fixture:ticket-create','fixture:ticket-reply']) => ({
  user: '21', client: '12', scopes, expiry: fixtureExpiry(),
})
