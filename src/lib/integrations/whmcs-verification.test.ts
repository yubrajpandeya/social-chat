import { createHmac } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acceptVerification, issueVerification } from './whmcs-verification'

const secret = 'test-only-shared-secret-0123456789'
beforeEach(() => {
  vi.stubEnv('WHMCS_WORKSPACE_ID', 'a')
  vi.stubEnv('WHMCS_API_IDENTIFIER', 'test')
  vi.stubEnv('WHMCS_API_SECRET', 'test')
  vi.stubEnv('WHMCS_BASE_URL', 'https://portal.example.test')
  vi.stubEnv('WHMCS_VERIFICATION_URL', 'https://portal.example.test/support/verify')
  vi.stubEnv('WHMCS_VERIFICATION_SIGNING_SECRET', secret)
})
afterEach(() => vi.unstubAllEnvs())

describe('WHMCS verification attestation', () => {
  it('stores a challenge digest and trusts only a timestamped valid module signature', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: true })
    const db = { rpc } as unknown as SupabaseClient
    const link = new URL((await issueVerification(db, 'a', 'thread'))!)
    const challenge = link.searchParams.get('challenge')
    expect(link.origin).toBe('https://portal.example.test')
    expect(rpc.mock.calls[0][1].p_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(rpc.mock.calls[0][1].p_hash).not.toContain(challenge)
    const data = JSON.stringify({ version: 1, challenge, client_id: '4', scopes: ['account'], expires_at: new Date(Date.now() + 600_000).toISOString() })
    const time = String(Math.floor(Date.now() / 1000))
    const signature = createHmac('sha256', secret).update(time + '.' + data).digest('hex')
    expect(await acceptVerification(db, 'a', data.replace('"4"', '"5"'), time, signature)).toBe(false)
    expect(await acceptVerification(db, 'b', data, time, signature)).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(await acceptVerification(db, 'a', data, time, signature)).toBe(true)
    expect(rpc.mock.calls[1][0]).toBe('confirm_whmcs_challenge')
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_account: 'a', p_client: '4', p_scopes: ['account'], p_hash: rpc.mock.calls[0][1].p_hash })
  })
})
