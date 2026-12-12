import { supabaseAdmin } from '@/lib/ai/admin-client'
import { checkBisupWorker, workBisupSupport } from '@/lib/ai/bisup-worker'
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature'

export const maxDuration = 60

export async function GET(request: Request) {
  const secret = process.env.AUTOMATION_CRON_SECRET
  const accountId = process.env.BISUP_SUPPORT_WORKSPACE_ID
  if (!secret || !accountId) return Response.json({ error: 'Bisup Support worker is unavailable.' }, { status: 503 })
  if (!verifyTokenMatches(secret, request.headers.get('x-cron-secret') ?? '')) return Response.json({ error: 'Unauthorized.' }, { status: 401 })
  try {
    const db = supabaseAdmin()
    const deadline = Date.now() + 12_000
    await checkBisupWorker(db, accountId)
    let processed = 0
    while (processed < 8 && Date.now() < deadline && await workBisupSupport(db, accountId)) processed++
    return Response.json({ processed })
  } catch {
    console.error('[bisup support worker] database processing failed')
    return Response.json({ error: 'Worker processing failed.' }, { status: 503 })
  }
}
