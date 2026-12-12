import Link from 'next/link';
import { Cable } from 'lucide-react';
import {
  requireRole,
  UnauthorizedError,
  ForbiddenError,
} from '@/lib/auth/account';
import { canEditSettings } from '@/lib/auth/roles';
import { ChannelManager } from '@/components/channels/channel-manager';
import { MetaConnection } from '@/components/channels/meta-connection';
import { isSocialKind } from '@/lib/channels/meta-social';

export default async function ChannelsPage({ searchParams }: {
  searchParams: Promise<{
    meta_session?: string | string[];
    meta_error?: string | string[];
    meta_kind?: string | string[];
  }>;
}) {
  const context = await requireRole('viewer').catch((error: unknown) => {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError)
      return null;
    throw error;
  });
  if (!context)
    return (
      <p className="text-muted-foreground text-sm">
        Select a workspace to view its channels.
      </p>
    );

  const [channels, connections, params] = await Promise.all([
    context.supabase
      .from('channels')
      .select('id, name, kind, external_id, is_primary, connected, meta_paused_at')
      .eq('account_id', context.accountId)
      .order('is_primary', { ascending: false })
      .order('name'),
    context.supabase
      .from('whatsapp_config')
      .select('channel_id, enabled, waba_id')
      .eq('account_id', context.accountId),
    searchParams,
  ]);
  const canManage = canEditSettings(context.role);
  const metaSession = typeof params.meta_session === 'string' ? params.meta_session : undefined;
  const metaError = typeof params.meta_error === 'string' ? params.meta_error : undefined;
  const metaKind = isSocialKind(params.meta_kind) ? params.meta_kind : undefined;

  return (
    <section className="mx-auto max-w-5xl space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Channels</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Manage the connections that bring messages into your inbox.
          </p>
        </div>
        <Link
          href="/inbox"
          className="hover:bg-muted inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium"
        >
          <Cable className="size-4" aria-hidden="true" /> Open inbox
        </Link>
      </header>
      {canManage && (
        <MetaConnection
          key={metaSession ?? metaError ?? 'blank'}
          session={metaSession}
          errorCode={metaError}
          retryKind={metaKind}
        />
      )}
      {channels.error || connections.error ? (
        <p
          role="alert"
          className="border-destructive/50 rounded-lg border p-4 text-sm"
        >
          Could not load workspace channels. Refresh to try again.
        </p>
      ) : (
        <ChannelManager
          channels={channels.data}
          connections={connections.data}
          canManage={canManage}
        />
      )}
    </section>
  );
}
