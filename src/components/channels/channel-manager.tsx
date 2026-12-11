'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Globe, MessageCircle, Plus, Send } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BISUP_WEBSITE } from '@/lib/brand';

interface Channel {
  id: string;
  name: string;
  kind: string;
  external_id: string;
  is_primary: boolean;
  connected: boolean;
}

interface Connection {
  channel_id: string;
  enabled: boolean;
  waba_id: string | null;
}

interface Health {
  displayPhone?: string;
  qualityRating?: string;
  messagingLimit?: string;
  subscribedAt?: string;
  registrationError?: string;
}

export function ChannelManager({
  channels,
  connections,
  canManage,
}: {
  channels: Channel[];
  connections: Connection[];
  canManage: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<
    Channel | 'new' | 'telegram' | 'website' | null
  >(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [health, setHealth] = useState<Record<string, Health>>({});
  const hasPrimary = channels.some((channel) => channel.is_primary);
  const connectionById = new Map(
    connections.map((connection) => [connection.channel_id, connection])
  );
  const editingChannel =
    editing && typeof editing === 'object' ? editing : null;
  const editingTelegram =
    editing === 'telegram' || editingChannel?.kind === 'telegram';
  const editingWebsite =
    editing === 'website' || editingChannel?.kind === 'website_chat';

  async function perform(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not update the channel.'
      );
    } finally {
      setBusy(null);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void perform('form', async () => {
      const endpoint = editingWebsite
        ? '/api/channels/website'
        : editingTelegram
          ? '/api/channels/telegram'
          : '/api/whatsapp/config?additional=1';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(form)),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || 'Could not save the connection.');
      setEditing(null);
      setNotice(
        result.registration_error ||
          (editingWebsite
            ? 'Website chat is ready to install.'
            : 'Connection saved.')
      );
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Workspace connections</h2>
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              onClick={() => setEditing('website')}
              disabled={!!busy}
            >
              <Plus className="size-4" /> Add website chat
            </Button>
            <Button
              variant="outline"
              onClick={() => setEditing('telegram')}
              disabled={!!busy}
            >
              <Plus className="size-4" /> Add Telegram bot
            </Button>
            {hasPrimary ? (
              <Button onClick={() => setEditing('new')} disabled={!!busy}>
                <Plus className="size-4" /> Add WhatsApp number
              </Button>
            ) : (
              <Link
                href="/settings?tab=whatsapp"
                className="bg-primary text-primary-foreground rounded-md px-3 py-2 text-sm font-medium"
              >
                Connect WhatsApp
              </Link>
            )}
          </div>
        )}
      </div>

      {error && (
        <p
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-md border p-3 text-sm"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="bg-muted/40 rounded-md border p-3 text-sm">
          {notice}
        </p>
      )}

      {editing && (
        <form
          key={editingChannel?.id ?? String(editing)}
          onSubmit={save}
          className="bg-card space-y-4 rounded-xl border p-5"
        >
          <h3 className="font-semibold">
            {editingWebsite
              ? 'Set up website chat'
              : editingTelegram
                ? 'Connect a Telegram bot'
                : editing === 'new'
                  ? 'Add a WhatsApp number'
                  : 'Update WhatsApp credentials'}
          </h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="channel-name">Channel name</Label>
              <Input
                id="channel-name"
                name={
                  editingTelegram || editingWebsite ? 'name' : 'channel_name'
                }
                defaultValue={editingChannel?.name ?? ''}
                maxLength={100}
                required
              />
            </div>
            {editingWebsite ? (
              <div className="space-y-2">
                <Label htmlFor="widget-origin">Website origin</Label>
                <Input
                  id="widget-origin"
                  name="origin"
                  type="url"
                  placeholder="https://example.com"
                  defaultValue={editingChannel?.external_id ?? BISUP_WEBSITE}
                  readOnly={!!editingChannel}
                  required
                />
                <p className="text-muted-foreground text-xs">
                  A widget configured for bisup.com or www.bisup.com works on both HTTPS addresses.
                </p>
              </div>
            ) : editingTelegram ? (
              <div className="space-y-2">
                <Label htmlFor="bot-token">BotFather token</Label>
                <Input
                  id="bot-token"
                  name="token"
                  type="password"
                  autoComplete="off"
                  required
                />
              </div>
            ) : (
              <>
                <div className="space-y-2">
                  <Label htmlFor="phone-id">Meta phone number ID</Label>
                  <Input
                    id="phone-id"
                    name="phone_number_id"
                    defaultValue={editingChannel?.external_id ?? ''}
                    readOnly={!!editingChannel}
                    inputMode="numeric"
                    pattern="[0-9]+"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="waba-id">WhatsApp Business Account ID</Label>
                  <Input
                    id="waba-id"
                    name="waba_id"
                    defaultValue={
                      editingChannel
                        ? (connectionById.get(editingChannel.id)?.waba_id ?? '')
                        : ''
                    }
                    inputMode="numeric"
                    pattern="[0-9]+"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="access-token">System user access token</Label>
                  <Input
                    id="access-token"
                    name="access_token"
                    type="password"
                    autoComplete="off"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="pin">Registration PIN (optional)</Label>
                  <Input
                    id="pin"
                    name="pin"
                    type="password"
                    autoComplete="off"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    maxLength={6}
                  />
                </div>
              </>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={!!busy}>
              {busy === 'form' ? 'Saving…' : 'Save connection'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!!busy}
              onClick={() => setEditing(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {channels.length === 0 ? (
        <p className="text-muted-foreground rounded-xl border border-dashed p-6 text-sm">
          No channels are connected to this workspace.
        </p>
      ) : (
        <ul className="bg-card divide-y rounded-xl border">
          {channels.map((channel) => {
            const connection = connectionById.get(channel.id);
            const status =
              connection?.enabled === false
                ? 'Paused'
                : channel.connected
                  ? 'Connected'
                  : 'Disconnected';
            const details = health[channel.id];
            const labels: Record<string, string> = {
              whatsapp: 'WhatsApp',
              telegram: 'Telegram',
              website_chat: 'Website chat',
              messenger: 'Messenger',
              instagram: 'Instagram',
              email: 'Email',
            };
            const kind = labels[channel.kind] ?? channel.kind;
            const meta =
              channel.kind === 'messenger' || channel.kind === 'instagram';
            const Icon =
              channel.kind === 'website_chat'
                ? Globe
                : channel.kind === 'telegram'
                  ? Send
                  : MessageCircle;
            return (
              <li className="space-y-3 p-4 sm:p-5" key={channel.id}>
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="bg-primary/10 text-primary grid size-10 shrink-0 place-items-center rounded-lg">
                      <Icon className="size-5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate font-medium">{channel.name}</h3>
                        {channel.is_primary && (
                          <Badge variant="outline">Primary</Badge>
                        )}
                        <Badge
                          variant={channel.connected ? 'default' : 'secondary'}
                        >
                          {status}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground mt-1 truncate text-sm">
                        {kind} · {details?.displayPhone ?? channel.external_id}
                      </p>
                    </div>
                  </div>
                  {canManage && (
                    <div className="flex flex-wrap items-center gap-2">
                      {connection && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!!busy}
                          onClick={() =>
                            void perform(channel.id, async () => {
                              const response = await fetch(
                                `/api/channels/${channel.id}`
                              );
                              const result = await response.json();
                              if (!response.ok) throw new Error(result.error);
                              setHealth((previous) => ({
                                ...previous,
                                [channel.id]: result,
                              }));
                            })
                          }
                        >
                          {busy === channel.id ? 'Checking…' : 'Check health'}
                        </Button>
                      )}
                      {meta ? (
                        <form action="/api/channels/meta/oauth">
                          <Button
                            type="submit"
                            name="kind"
                            value={channel.kind}
                            size="sm"
                            variant="ghost"
                          >
                            Reconnect
                          </Button>
                        </form>
                      ) : channel.is_primary ? (
                        <Link
                          href="/settings?tab=whatsapp"
                          className="px-2 py-1 text-sm font-medium hover:underline"
                        >
                          Settings
                        </Link>
                      ) : (
                        <>
                          {channel.kind === 'website_chat' && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                void perform('install', async () => {
                                  const scriptUrl = new URL(
                                    '/widget.js',
                                    window.location.origin
                                  );
                                  await navigator.clipboard.writeText(
                                    `<script src="${scriptUrl.href}" data-widget-id="${channel.id}" async></script>`
                                  );
                                  setNotice(
                                    'Installation script copied. Paste it into your website.'
                                  );
                                })
                              }
                            >
                              Copy install script
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busy}
                            onClick={() => setEditing(channel)}
                          >
                            Edit
                          </Button>
                          {connection && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!!busy}
                              onClick={() =>
                                void perform('toggle', async () => {
                                  const response = await fetch(
                                    `/api/channels/${channel.id}`,
                                    {
                                      method: 'PATCH',
                                      headers: {
                                        'Content-Type': 'application/json',
                                      },
                                      body: JSON.stringify({
                                        enabled: !connection.enabled,
                                      }),
                                    }
                                  );
                                  const result = await response.json();
                                  if (!response.ok)
                                    throw new Error(result.error);
                                  router.refresh();
                                })
                              }
                            >
                              {connection.enabled ? 'Pause' : 'Resume'}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
                {details && (
                  <dl className="flex flex-wrap gap-x-6 gap-y-2 pl-13 text-sm">
                    <div>
                      <dt className="text-muted-foreground">Quality rating</dt>
                      <dd>{details.qualityRating ?? 'Unavailable'}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Messaging limit</dt>
                      <dd>{details.messagingLimit ?? 'Unavailable'}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">
                        Webhook subscription
                      </dt>
                      <dd>
                        {details.subscribedAt ? 'Recorded' : 'Unconfirmed'}
                      </dd>
                    </div>
                    {details.registrationError && (
                      <div>
                        <dt className="text-muted-foreground">Registration</dt>
                        <dd>{details.registrationError}</dd>
                      </div>
                    )}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
