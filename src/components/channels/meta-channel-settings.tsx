'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Download, Ellipsis, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface Channel {
  id: string;
  kind: string;
  name: string;
  external_id: string;
  connected: boolean;
  meta_paused_at?: string | null;
}
type Panel = 'info' | 'name' | 'health' | 'history' | 'disconnect' | 'delete';
interface Check {
  token: string;
  expiresAt?: string;
  dataAccessExpiresAt?: string;
  webhook?: string;
  pageWebhook?: string;
  missingWebhookFields?: string[];
  profile?: string;
  history?: string;
  permissions?: Record<string, string>;
  businessManagement?: string;
  instruction: string;
}
interface Job {
  id: string;
  mode: string;
  status: string;
  discovered: number;
  processed: number;
  conversations_imported: number;
  messages_imported: number;
  contacts_imported: number;
  duplicates: number;
  failed_messages: number;
  media_downloaded: number;
  error?: string;
  skipped_folders?: string[];
  attempts: number;
  due_at: string;
}
type History = { jobs: Job[]; lastSuccessful: string | null };
const date = (value?: string | null) =>
  value ? new Date(value).toLocaleString() : '—';

export function MetaChannelSettings({ channel }: { channel: Channel }) {
  const router = useRouter();
  const endpoint = `/api/channels/meta/${channel.id}`;
  const [panel, setPanel] = useState<Panel | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState<{
    meta_page_id: string;
    created_at: string;
  }>();
  const [check, setCheck] = useState<Check>();
  const [history, setHistory] = useState<History>();
  const [mode, setMode] = useState('all');

  const loadHistory = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch(`${endpoint}/history`, {
        signal,
        cache: 'no-store',
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setHistory(data);
    },
    [endpoint]
  );

  useEffect(() => {
    if (panel !== 'history') return;
    const controller = new AbortController();
    const poll = () => {
      void loadHistory(controller.signal).catch(() => undefined);
    };
    const timer = window.setInterval(poll, 4500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [loadHistory, panel]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setStatus('');
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not update the channel.'
      );
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function request(
    path = '',
    method = 'GET',
    body?: Record<string, unknown>
  ) {
    const response = await fetch(endpoint + path, {
      method,
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok)
      throw new Error(data.error ?? 'The operation could not be completed.');
    return data;
  }

  function view(next: Panel) {
    setPanel(next);
    if (next === 'info') void perform(async () => setDetails(await request()));
    if (next === 'health')
      void perform(async () => setCheck(await request('?diagnostics=1')));
    if (next === 'history') void perform(loadHistory);
  }

  function submit(
    event: FormEvent<HTMLFormElement>,
    action: (form: FormData) => Promise<void>
  ) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void perform(() => action(form));
  }

  async function saveHistory(body: Record<string, unknown>) {
    await request('/history', 'POST', body);
    await loadHistory();
  }

  return (
    <div className="contents">
      <div className="ml-auto">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="sm" variant="outline" disabled={busy} />}
          >
            <Ellipsis className="size-4" /> Manage
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-55">
            <DropdownMenuItem onClick={() => view('info')}>
              Channel information
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => view('name')}>
              Edit display name
            </DropdownMenuItem>
            <DropdownMenuItem
              render={
                <a
                  href={`/api/channels/meta/oauth?kind=${channel.kind}&channel=${channel.id}&rerequest=1`}
                />
              }
            >
              Reconnect account
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => view('health')}>
              Check connection health
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => view('history')}>
              Sync conversation history
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!channel.connected}
              onClick={() =>
                void perform(async () => {
                  const result = await request('', 'POST', {
                    action: 'refresh_profiles',
                  });
                  setStatus(
                    `${result.queued} customer profiles queued for refresh.`
                  );
                })
              }
            >
              Refresh customer profiles
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!channel.connected}
              onClick={() =>
                void perform(async () => {
                  const result = await request('', 'PATCH', {
                    action: channel.meta_paused_at ? 'resume' : 'pause',
                  });
                  setStatus(
                    result.paused
                      ? 'Incoming and outgoing messaging paused.'
                      : 'Messaging resumed.'
                  );
                  router.refresh();
                })
              }
            >
              {channel.meta_paused_at ? 'Resume messaging' : 'Pause messaging'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!channel.connected}
              onClick={() => view('disconnect')}
            >
              Disconnect account
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onClick={() => view('delete')}
            >
              Permanently delete channel
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {(panel || status || error) && (
        <div className="bg-muted/25 col-span-full w-full space-y-3 rounded-lg border p-4 text-sm">
          {panel && (
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-semibold">
                {
                  {
                    info: 'Channel information',
                    name: 'Edit display name',
                    health: 'Connection diagnostics',
                    history: 'Conversation history',
                    disconnect: 'Disconnect account',
                    delete: 'Permanently delete channel',
                  }[panel]
                }
              </h4>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setPanel(null);
                  setError('');
                  setStatus('');
                }}
              >
                Close
              </Button>
            </div>
          )}
          {status && <p role="status">{status}</p>}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {busy && (
            <p role="status" className="text-muted-foreground">
              Working…
            </p>
          )}
          {panel === 'info' && details && (
            <dl className="grid gap-2 sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">Meta account ID</dt>
                <dd>{channel.external_id}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Facebook Page ID</dt>
                <dd>{details.meta_page_id}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Added</dt>
                <dd>{date(details.created_at)}</dd>
              </div>
            </dl>
          )}
          {panel === 'name' && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) =>
                submit(event, async (form) => {
                  await request('', 'PATCH', {
                    action: 'rename',
                    name: form.get('name'),
                  });
                  setPanel(null);
                  setStatus('Display name saved.');
                  router.refresh();
                })
              }
            >
              <Label className="grid gap-2">
                Channel display name
                <Input
                  name="name"
                  defaultValue={channel.name}
                  maxLength={100}
                  required
                />
              </Label>
              <Button disabled={busy}>Save</Button>
            </form>
          )}
          {panel === 'health' && check && (
            <>
              <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {Object.entries({
                  'Page token': check.token,
                  'Token expires': date(check.expiresAt),
                  'Data access expires': date(check.dataAccessExpiresAt),
                  'Account webhook': check.webhook,
                  'Linked Page webhook': check.pageWebhook,
                  'Customer profile': check.profile,
                  'History API': check.history,
                  'Business management': check.businessManagement,
                  ...check.permissions,
                })
                  .filter(([, value]) => value !== undefined)
                  .map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
              </dl>
              {!!check.missingWebhookFields?.length && (
                <p>
                  Webhook fields to check in Meta App Dashboard
                  <br />
                  {check.missingWebhookFields.join(', ')}
                </p>
              )}
              <p className="text-muted-foreground">{check.instruction}</p>
            </>
          )}
          {panel === 'history' && (
            <>
              <p className="text-muted-foreground">
                Meta returns only the conversations, message details and media
                available to this Page token.
                {channel.kind === 'instagram' &&
                  ' Older message details and inactive message requests may be unavailable.'}
              </p>
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) =>
                  submit(event, async (form) => {
                    const start =
                      mode === 'range'
                        ? new Date(
                            `${form.get('start')}T00:00:00`
                          ).toISOString()
                        : undefined;
                    const last =
                      mode === 'range'
                        ? new Date(`${form.get('end')}T00:00:00`)
                        : null;
                    if (last) last.setDate(last.getDate() + 1);
                    await saveHistory({
                      action: 'start',
                      mode,
                      start,
                      end: last?.toISOString(),
                      includeMedia: form.has('media'),
                    });
                  })
                }
              >
                <Label className="grid gap-2">
                  Import mode
                  <select
                    className="bg-background h-8 rounded-md border px-2"
                    value={mode}
                    onChange={(event) => setMode(event.target.value)}
                  >
                    <option value="all">All available history</option>
                    <option value="range">Selected date range</option>
                    <option value="conversations">Conversations only</option>
                    <option value="refresh">
                      Refresh existing conversations
                    </option>
                    <option value="incremental">
                      Incremental synchronization
                    </option>
                  </select>
                </Label>
                {mode === 'range' && (
                  <>
                    <Label className="grid gap-2">
                      From
                      <Input name="start" type="date" required />
                    </Label>
                    <Label className="grid gap-2">
                      Through
                      <Input name="end" type="date" required />
                    </Label>
                  </>
                )}
                {mode !== 'conversations' && (
                  <label className="flex h-8 items-center gap-2">
                    <input name="media" type="checkbox" /> Include available
                    media
                  </label>
                )}
                <Button
                  disabled={
                    busy ||
                    !channel.connected ||
                    history?.jobs.some((job) =>
                      ['queued', 'running'].includes(job.status)
                    )
                  }
                >
                  <RefreshCw className="size-4" /> Start synchronization
                </Button>
              </form>
              <p className="text-muted-foreground">
                Last successful synchronization ·{' '}
                {date(history?.lastSuccessful)}
              </p>
              {history?.jobs.map((job) => {
                const active = ['queued', 'running'].includes(job.status);
                return (
                  <div
                    key={job.id}
                    className="bg-card space-y-2 rounded-md border p-3"
                  >
                    <div className="flex items-center justify-between">
                      <p className="capitalize">
                        {job.mode} · {job.status}
                        {active && job.attempts > 0
                          ? ` · retry after ${date(job.due_at)}`
                          : ''}
                      </p>
                      {(active ||
                        ['cancelled', 'failed'].includes(job.status)) && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy || (!active && !channel.connected)}
                          onClick={() =>
                            void perform(() =>
                              saveHistory({
                                action: active ? 'cancel' : 'retry',
                                jobId: job.id,
                              })
                            )
                          }
                        >
                          {active ? 'Cancel' : 'Retry'}
                        </Button>
                      )}
                    </div>
                    <p className="text-muted-foreground">
                      {job.processed} of {job.discovered} discovered
                      conversations processed
                    </p>
                    {active && (
                      <progress
                        className="h-2 w-full"
                        aria-label="Discovered conversations processed"
                        value={job.discovered ? job.processed : undefined}
                        max={job.discovered || 1}
                      />
                    )}
                    <p>
                      Imported {job.conversations_imported} conversations,{' '}
                      {job.messages_imported} messages and{' '}
                      {job.contacts_imported} contacts
                    </p>
                    <p>
                      {job.duplicates} duplicates · {job.failed_messages}{' '}
                      messages unavailable · {job.media_downloaded} media
                      downloaded
                    </p>
                    {job.error && (
                      <p className="text-destructive">{job.error}</p>
                    )}
                    {!!job.skipped_folders?.length && (
                      <p className="text-muted-foreground">
                        Meta did not expose these folders for this account ·{' '}
                        {job.skipped_folders.join(', ')}
                      </p>
                    )}
                  </div>
                );
              })}
            </>
          )}
          {panel === 'disconnect' && (
            <>
              <p>
                Disconnect this account to stop messaging and remove its
                credentials. Existing inbox data stays available.
              </p>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const result = await request('', 'POST', {
                      action: 'disconnect',
                    });
                    setPanel(null);
                    setStatus(
                      result.providerRevoked
                        ? 'Disconnected. Meta had already revoked this token.'
                        : result.sharedPageSubscription
                          ? 'Disconnected. The shared Page subscription is still in use.'
                          : 'Channel disconnected.'
                    );
                    router.refresh();
                  })
                }
              >
                Disconnect account
              </Button>
            </>
          )}
          {panel === 'delete' && (
            <>
              <p>
                Permanent deletion requires a disconnected channel with no
                remaining contacts or conversations.
              </p>
              <a
                className="text-primary inline-flex items-center gap-2 font-medium underline"
                href={`${endpoint}/export`}
              >
                <Download className="size-4" /> Export contacts, conversations
                and messages
              </a>
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(event) =>
                  submit(event, async (form) => {
                    await request('', 'DELETE', {
                      confirmation: form.get('confirmation'),
                    });
                    router.refresh();
                  })
                }
              >
                <Label className="grid gap-2">
                  Type {channel.name} to confirm
                  <Input name="confirmation" required />
                </Label>
                <Button
                  variant="destructive"
                  disabled={busy || channel.connected}
                >
                  Delete channel
                </Button>
              </form>
            </>
          )}
        </div>
      )}
    </div>
  );
}
