'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { WhmcsCustomer } from '@/lib/integrations/whmcs';

const labels = { unverified: 'Unverified', pending: 'Awaiting customer approval', verified: 'Verified',
  expired: 'Verification expired', revoked: 'Verification revoked', declined: 'Verification declined',
  unavailable: 'Temporarily unavailable' };
type Status = {
  configured: boolean; available?: boolean; state?: keyof typeof labels; clientId?: string; customer?: WhmcsCustomer;
  challengeExpiresAt?: string;
  linkDelivery?: keyof typeof linkLabels; approvalProcessing?: boolean;
  recordScopes?: string[];
  verifiedAt?: string; expiresAt?: string; adminUrl?: string; canCreateTicket?: boolean;
  action?: { id: string; state: string; expires_at: string };
};
const linkLabels = { generating: 'Generating verification link', queued: 'Verification link ready', sending: 'Sending verification link',
  sent: 'Awaiting customer approval', window_closed: 'Messaging window closed', review: 'Link delivery unconfirmed' };

export function WhmcsCustomerPanel({ conversationId }: { conversationId: string }) {
  const [busy, setBusy] = useState(false);
  const [requestingVerification, setRequestingVerification] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [notice, setNotice] = useState('');
  const [ticketForm, setTicketForm] = useState(false);
  const [scope, setScope] = useState('all');
  const [now, setNow] = useState(() => Date.now());
  const loadedGrant = useRef<string | null>(null);
  const endpoint = `/api/integrations/whmcs/conversations/${conversationId}`;
  const expiresAt = status?.expiresAt;
  const pending = status?.state === 'pending';
  const load = useCallback(async (details = false, signal?: AbortSignal) => {
    const res = await fetch(endpoint + (details ? '?details' : ''), { cache: 'no-store', signal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? 'Could not load verification.');
    if (signal?.aborted) return;
    setStatus(current => ({ ...data, customer: data.customer ??
      (data.state === 'verified' && data.verifiedAt === current?.verifiedAt && data.clientId === current?.clientId ? current?.customer : undefined) }));
  }, [endpoint]);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        await load(false, controller.signal);
      } catch {
        if (!controller.signal.aborted) setStatus(current => current ? { configured: current.configured, state: 'unavailable' } : undefined);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, pending ? 5_000 : 15_000);
      }
    };
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [busy, load, pending]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (status?.state !== 'verified' || !status.verifiedAt || loadedGrant.current === status.verifiedAt) return;
    const verifiedAt = status.verifiedAt;
    const controller = new AbortController();
    void load(true, controller.signal).then(() => {
      if (!controller.signal.aborted) loadedGrant.current = verifiedAt;
    }, () => {
      if (!controller.signal.aborted) setNotice('Could not load WHMCS records. Use Refresh to try again.');
    });
    return () => controller.abort();
  }, [load, status?.state, status?.verifiedAt]);

  async function perform(body?: { action: string; [key: string]: unknown }) {
    setBusy(true);
    setRequestingVerification(body?.action === 'verify');
    setNotice('');
    try {
      if (!body) {
        await load(true);
        return;
      }
      const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'WHMCS could not complete the request.');
      if (body.action === 'verify') {
        if (data.state !== 'verified') setStatus(data);
        return;
      }
      if (data.state === 'revoked') setStatus({ configured: true, state: 'revoked' });
      setNotice(data.deliveryNeedsReview ? `Ticket #${data.number} confirmed. Check delivery in the inbox.`
        : data.submitted ? (data.number ? `Ticket #${data.number} confirmed.` : 'Ticket confirmed.')
        : data.sent ? 'Message sent through this conversation.' : 'Account disconnected.');
      setTicketForm(false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'WHMCS could not complete the request.');
    } finally {
      setBusy(false);
      setRequestingVerification(false);
    }
  }

  if (!status?.configured) return null;
  const deadline = status.state === 'pending' ? status.challengeExpiresAt : expiresAt;
  const remaining = deadline ? Math.max(0, Math.ceil((Date.parse(deadline) - now) / 1000)) : 0;
  const duration = Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
  const state = deadline && remaining === 0 ? 'expired' : status.state;
  const verified = state === 'verified';
  const deliveryLabel = (state === 'pending' || state === 'unavailable') && status.linkDelivery ? linkLabels[status.linkDelivery] : null;
  const label = requestingVerification ? 'Requesting verification…' : status.approvalProcessing && state === 'pending'
    ? 'Processing approval' : deliveryLabel ?? (state ? labels[state] : 'Unavailable');
  const customer = verified ? status.customer : undefined;
  const serviceGroups = ['Active', 'Suspended', 'Pending'];
  return (
    <section className="mt-4 space-y-3 rounded-md border p-3 text-xs" aria-label="WHMCS customer">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-medium"><Server className="size-3.5" aria-hidden="true" /> WHMCS</h3>
        <span className="text-muted-foreground" role="status">{label}</span>
      </div>
      {state === 'pending' && <p className="text-muted-foreground">Approval expires in {duration}.</p>}
      {state === 'pending' && status.linkDelivery === 'review' && <p className="text-muted-foreground">Check the conversation for the approval link. Verification will continue if the customer received it.</p>}
      {state === 'unavailable' && status.linkDelivery === 'window_closed' && <p className="text-muted-foreground">Request verification again after the customer sends a new message.</p>}
      {state === 'unverified' && <p className="text-muted-foreground">Verify this chat to view customer records.</p>}
      {verified && <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 break-words">
        <dt>Client ID</dt><dd>#{status.clientId}</dd>
        {customer?.account && <>
          <dt>Customer</dt><dd>{customer.account.name}</dd>
          <dt>Email</dt><dd>{customer.account.email}</dd>
          <dt>Account</dt><dd>{customer.account.status}</dd>
        </>}
        <dt>Verified</dt><dd>{new Date(status.verifiedAt ?? '').toLocaleString()}</dd>
        <dt>Time left</dt><dd>{duration}</dd>
      </dl>}
      <div className="flex flex-wrap gap-2">
        {status.available && state !== 'pending' && <>
          <select aria-label="WHMCS records to request" className="rounded-md border bg-background px-2 py-1"
            value={scope} disabled={busy} onChange={event => setScope(event.target.value)}>
            <option value="all">All customer records</option>
            <option value="account">Account only</option>
            <option value="services">Services only</option>
            <option value="domains">Domains only</option>
            <option value="invoices">Invoices only</option>
            <option value="tickets">Tickets only</option>
          </select>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform({ action: 'verify', scope })}>
            {verified ? 'Reverify' : 'Request verification'}
          </Button>
        </>}
        {verified && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform()}>{customer ? 'Refresh' : 'View records'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform({ action: 'disconnect' })}>Disconnect</Button>
          {status.adminUrl && <a className="self-center underline" href={status.adminUrl} target="_blank" rel="noreferrer">Open client in WHMCS</a>}
        </>}
      </div>
      {notice && <p className="text-muted-foreground" role="status">{notice}</p>}
      {customer && <>
        {status.recordScopes?.includes('services') && <details className="rounded-md border p-2">
          <summary className="cursor-pointer font-medium">Services ({customer.services.length})</summary>
          {serviceGroups.map(group => <Records key={group} title={group} rows={customer.services.filter(item => item.status === group)
            .map(item => `#${item.id} · ${[item.name,item.domain,item.renewal && 'Renews ' + item.renewal].filter(Boolean).join(' · ')}`)} />)}
          <Records title="Other" rows={customer.services.filter(item => !serviceGroups.includes(item.status)).map(item => `#${item.id} · ${item.name} · ${item.status}`)} />
        </details>}
        {status.recordScopes?.includes('domains') && <details className="rounded-md border p-2"><summary className="cursor-pointer font-medium">Domains ({customer.domains.length})</summary>
          <Records rows={customer.domains.map(item => `#${item.id} · ${item.name} · ${item.status}${item.renewal ? ' · Expires ' + item.renewal : ''}`)} />
        </details>}
        {status.recordScopes?.includes('invoices') && <details className="rounded-md border p-2"><summary className="cursor-pointer font-medium">Unpaid invoices ({customer.invoices.length})</summary>
          <Records rows={customer.invoices.map(item => {
            const overdue = item.status === 'Overdue' || (item.due && item.due < new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kathmandu' }));
            return `#${item.id} · ${item.total} ${item.currency} · ${overdue ? 'Overdue' : item.status}${item.due ? ' · Due ' + item.due : ''}`;
          })} />
        </details>}
        {status.recordScopes?.includes('tickets') && <details className="rounded-md border p-2"><summary className="cursor-pointer font-medium">Support tickets ({customer.tickets.length})</summary>
          <Records rows={customer.tickets.map(item => `#${item.number} · ${item.subject} · ${item.status}`)} />
        </details>}
      </>}
      {verified && status.action?.state === 'draft' && Date.parse(status.action.expires_at) > Date.now() && (
        <div className="space-y-2 rounded-md border p-2">
          <p>Waiting for the customer’s confirmation in this chat.</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform({ action: 'ticket-submit', requestId: status.action?.id })}>Submit confirmed ticket</Button>
        </div>
      )}
      {verified && status.action && ['review','submitting'].includes(status.action.state) &&
        <p role="status">A previous ticket submission needs reconciliation in WHMCS.</p>}
      {verified && status.action?.state === 'collecting' && <p role="status">The chat is collecting ticket details.</p>}
      {verified && status.canCreateTicket && (!status.action || ['collecting','draft'].includes(status.action.state)) && (
        ticketForm ? <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          void perform({ action: 'ticket-preview', draft: { action: 'ticket.create', department: fields.get('department'),
            subject: fields.get('subject'), description: fields.get('description'), serviceId: fields.get('serviceId') || undefined } });
        }}>
          <Input name="subject" aria-label="Ticket subject" placeholder="Subject" maxLength={150} required />
          <select name="department" aria-label="Department" className="w-full rounded-md border bg-background p-2">
            <option value="technical">Technical support</option><option value="billing">Billing</option>
            <option value="sales">Sales</option><option value="general">General support</option>
          </select>
          <Input name="serviceId" aria-label="Service ID" placeholder="Service ID (optional)" inputMode="numeric" />
          <Textarea name="description" aria-label="Issue description" placeholder="Issue description" maxLength={650} required />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy}>Send preview</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setTicketForm(false)}>Cancel</Button>
          </div>
        </form> : <Button size="sm" variant="outline" disabled={busy} onClick={() => setTicketForm(true)}>Create support ticket</Button>
      )}
    </section>
  );
}

function Records({ title, rows }: { title?: string; rows: string[] }) {
  if (!rows.length) return null;
  return <div className="mt-2 space-y-1">
    {title && <h4 className="font-medium">{title} ({rows.length})</h4>}
    <ul className="space-y-1">{rows.map((row, index) => <li key={index} className="break-words rounded bg-muted/50 p-1.5">{row}</li>)}</ul>
  </div>;
}
