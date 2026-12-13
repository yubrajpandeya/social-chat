import { bisupSupportRcContract } from './whmcs-addon-codec'

/**
 * Internal data contract. Only a decoder verified against the installed
 * addon may cross the production boundary. Test fixtures implement this
 * interface separately and are never selected by runtime configuration.
 */
export type AddonIdentity = { grantId?: string; userId: string; clientId: string; scopes: string[]; expiresAt: string }
export type AddonGrant = AddonIdentity & { token: string }
export type AddonChallenge = { id: string; approvalUrl: string; expiresAt: string }
export type AddonChallengeState = 'pending' | 'approved' | 'declined' | 'expired' | 'revoked' | 'failed'
export type AddonSessionState =
  | { state: 'valid'; identity: AddonIdentity }
  | { state: 'expired' | 'revoked' }

export type WhmcsRecords = {
  account: { id: string; name: string; email: string; status: string }
  services: { id: string; name: string; domain: string; status: string; renewal: string }
  domains: { id: string; name: string; status: string; renewal: string }
  invoices: { id: string; status: string; due: string; total: string; currency: string }
  tickets: { id: string; number: string; status: string; subject: string }
}
export type RecordKind = keyof WhmcsRecords
/** Null means the addon enforced ownership under the signed grant without returning an owner field. */
export type OwnedRecord<T> = { record: T; clientId: string | null }

export type TicketWrite =
  | { action: 'ticket.create'; subject: string; description: string; departmentId: string; serviceId?: string }
  | { action: 'ticket.reply'; ticketId: string; description: string }

export interface WhmcsAddonContract {
  challenge(value: unknown): AddonChallenge
  challengeState(value: unknown): AddonChallengeState
  grant(value: unknown): AddonGrant
  session(value: unknown): AddonSessionState
  revocation(value: unknown): boolean
  records<K extends RecordKind>(value: unknown, kind: K, single: boolean, offset: number): {
    items: OwnedRecord<WhmcsRecords[K]>[]
    nextPath: string | null
  }
  ticket?: {
    createScope: string
    replyScope: string
    body(input: TicketWrite, idempotencyKey: string): object
    result(value: unknown): { id: string; number: string }
  }
}

export function installedWhmcsContract(): WhmcsAddonContract {
  return bisupSupportRcContract
}
