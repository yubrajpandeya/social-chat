import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/ai/admin-client'

export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    if (accountId !== process.env.BISUP_SUPPORT_WORKSPACE_ID) return Response.json({ error: 'Report unavailable.' }, { status: 404 })
    const db = supabaseAdmin()
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
    const [summary, review] = await Promise.all([
      db.rpc('bisup_support_report', { p_account: accountId, p_since: since }),
      db.from('support_provider_jobs').select('id,conversation_id,issue_code,finished_at')
        .eq('account_id', accountId).eq('phase', 'review').gte('created_at', since)
        .order('finished_at', { ascending: false }).limit(20),
    ])
    if (summary.error || review.error) throw new Error('Support reporting query failed')
    return Response.json({ ...summary.data, review: review.data }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return toErrorResponse(error)
  }
}
