import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { DiagnosticBusy, dnsDiagnostic, websiteDiagnostic, websiteSummary } from '@/lib/diagnostics/support-diagnostics'
import { dnsTypes, publicHostname, type DnsType } from '@/lib/diagnostics/public-website'
import { uuid } from '@/lib/integrations/whmcs-verification'

export const maxDuration = 15

const respond = (body: object, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const body = await request.json().catch(() => null)
    const host = publicHostname(body?.hostname)
    if (!host || !uuid(body?.conversationId)) return respond({ error: 'Enter a public domain name.' }, 400)
    const type = body?.recordType
    if (type !== undefined && !dnsTypes.includes(type)) return respond({ error: 'Unsupported DNS record type.' }, 400)
    const { data, error } = await supabase.from('conversations').select('id')
      .eq('account_id', accountId).eq('id', body.conversationId).maybeSingle()
    if (error) throw error
    if (!data) return respond({ error: 'Conversation not found.' }, 404)
    if (type !== undefined) return respond(await dnsDiagnostic(accountId, userId, host, type as DnsType))
    const report = await websiteDiagnostic(accountId, userId, host)
    return respond({ report, summary: websiteSummary(report) })
  } catch (error) {
    if (error instanceof DiagnosticBusy) return respond({ error: error.message }, 429)
    return toErrorResponse(error)
  }
}
