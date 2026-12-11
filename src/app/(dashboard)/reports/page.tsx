import {
  requireRole,
  UnauthorizedError,
  ForbiddenError,
} from '@/lib/auth/account';
import { ChannelReport } from '@/components/channels/channel-report';
import { utcDateRange, type ChannelActivity } from '@/lib/channels/report';

export default async function ReportsPage() {
  const context = await requireRole('viewer').catch((error: unknown) => {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError)
      return null;
    throw error;
  });
  if (!context)
    return (
      <p className="text-muted-foreground text-sm">
        Select a workspace to view its reports.
      </p>
    );
  const today = new Date();
  const through = today.toISOString().slice(0, 10);
  const from = new Date(today.getTime() - 29 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const range = utcDateRange(from, through)!;
  const { supabase, accountId } = context;
  const [report, channels, agents] = await Promise.all([
    supabase.rpc('channel_activity_report', {
      p_account_id: accountId,
      p_start: range.start,
      p_end: range.end,
    }),
    supabase
      .from('channels')
      .select('id, name')
      .eq('account_id', accountId)
      .order('name'),
    supabase
      .from('profiles')
      .select('user_id, full_name')
      .eq('account_id', accountId)
      .in('account_role', ['owner', 'admin', 'agent'])
      .order('full_name'),
  ]);
  return (
    <section className="mx-auto max-w-6xl space-y-5">
      <h1 className="text-2xl font-bold tracking-tight">Reports</h1>
      <ChannelReport
        dates={{ from, through }}
        channels={channels.data ?? []}
        agents={(agents.data ?? []).map((agent) => ({
          id: agent.user_id,
          name: agent.full_name || 'Unnamed agent',
        }))}
        initialRows={(report.data ?? []) as ChannelActivity[]}
        initialError={report.error ? 'Could not load channel activity.' : ''}
      />
    </section>
  );
}
