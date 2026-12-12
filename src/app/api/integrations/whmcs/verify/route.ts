import { supabaseAdmin } from '@/lib/ai/admin-client'
import { acceptVerification, verificationConfig } from '@/lib/integrations/whmcs-verification'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

export async function POST(request: Request) {
  const accountId = process.env.WHMCS_WORKSPACE_ID
  if (!accountId || !verificationConfig(accountId)) return Response.json({ error: 'Verification is unavailable.' }, { status: 503 })
  const rate = checkRateLimit('whmcs-verification-callback', { limit: 120, windowMs: 60_000 })
  if (!rate.success) return rateLimitResponse(rate)
  const db = supabaseAdmin()
  try {
    const body = await readCappedBody(request, 4096)
    if (body === null) return Response.json({ error: 'Invalid verification response.' }, { status: 413 })
    if (await acceptVerification(db, accountId, body,
      request.headers.get('x-bisup-timestamp') ?? '', request.headers.get('x-bisup-signature') ?? '')) {
      return Response.json({ verified: true }, { headers: { 'Cache-Control': 'no-store' } })
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      console.error('[whmcs verification] confirmation processing failed')
      return Response.json({ error: 'Verification is temporarily unavailable.' }, { status: 503 })
    }
  }
  const audit = await db.from('support_security_audit').insert({ account_id: accountId, event: 'verification_rejected' })
  if (audit.error) console.warn('[whmcs verification] could not record rejection')
  return Response.json({ error: 'Verification could not be confirmed.' }, { status: 400 })
}
