import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { getWhmcsConfig, lookupWhmcsCustomer } from '@/lib/integrations/whmcs';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, supabase } = await requireRole('agent');
    const config = getWhmcsConfig(accountId);
    if (!config) return NextResponse.json({ configured: false });
    const { id } = await params;
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
      return NextResponse.json(
        { error: 'Contact not found.' },
        { status: 404 }
      );
    }
    const limit = checkRateLimit(`whmcs:${userId}`, {
      limit: 15,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const { data: contact, error } = await supabase
      .from('contacts')
      .select('email')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) return toErrorResponse(error);
    if (!contact)
      return NextResponse.json(
        { error: 'Contact not found.' },
        { status: 404 }
      );
    if (!contact.email)
      return NextResponse.json({ configured: true, customer: null });

    try {
      const customer = await lookupWhmcsCustomer(config, contact.email.trim());
      return NextResponse.json({ configured: true, customer });
    } catch {
      return NextResponse.json(
        { error: 'WHMCS records are temporarily unavailable.' },
        { status: 502 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
