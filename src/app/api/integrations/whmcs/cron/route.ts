import { supabaseAdmin } from '@/lib/ai/admin-client'
import { getWhmcsConfig } from '@/lib/integrations/whmcs'
import { workWhmcsVerification } from '@/lib/integrations/whmcs-verification-worker'
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature'

export const maxDuration = 60

export async function GET(request: Request) {
  const secret = process.env.AUTOMATION_CRON_SECRET
  if (!secret) return Response.json({ error: 'WHMCS worker is unavailable.' }, { status: 503 })
  if (!verifyTokenMatches(secret, request.headers.get('x-cron-secret') ?? '')) {
    return Response.json({ error: 'Unauthorized.' }, { status: 401 })
  }
  const config = getWhmcsConfig(process.env.BISUP_WORKSPACE ?? '')
  if (!config) return Response.json({ enabled: false, processed: 0 })
  try {
    const db = supabaseAdmin()
    const deadline = Date.now() + 10_000
    let processed = 0
    while (processed < 4 && Date.now() < deadline && await workWhmcsVerification(db, config)) processed++
    return Response.json({ enabled: true, processed })
  } catch {
    console.error('[WHMCS worker] processing failed')
    return Response.json({ error: 'WHMCS processing failed.' }, { status: 503 })
  }
}
