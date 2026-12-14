'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { WebsiteDiagnostics } from './website-diagnostics';
import { GatewayBilling, GatewayRecord } from './whmcs-gateway-records';
import type { WhmcsCustomer } from '@/lib/integrations/whmcs';

const labels = { unverified: 'Unverified', pending: 'Awaiting customer approval', verified: 'Verified',
  expired: 'Verification expired', revoked: 'Verification revoked', declined: 'Verification declined',
  unavailable: 'Temporarily unavailable' };
type Status = {
  configured: boolean; available?: boolean; state?: keyof typeof labels; clientId?: string; customer?: WhmcsCustomer;
  challengeExpiresAt?: string; challengeId?: string; linkAvailable?: boolean; gatewayReads?: boolean;
  linkDelivery?: keyof typeof linkLabels; approvalProcessing?: boolean;
  recordScopes?: string[];
  verifiedAt?: string; expiresAt?: string; adminUrl?: string; canCreateTicket?: boolean;
  action?: { id: string; state: string; expires_at: string };
};
const linkLabels = { generating: 'Generating verification link', queued: 'Verification link ready', ready: 'Verification link ready', sending: 'Sending verification link',
  sent: 'Awaiting customer approval', window_closed: 'Messaging window closed', review: 'Link delivery unconfirmed' };

export function WhmcsCustomerPanel({ conversationId, onInsertDraft }: { conversationId: string; onInsertDraft?: (text: string) => void }) {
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
    setRequestingVerification(body?.action === 'verify' || body?.action === 'generate-link');
    setNotice('');
    try {
      if (!body) {
        await load(true);
        return;
      }
      const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'WHMCS could not complete the request.');
      if (['verify','generate-link','send-link','cancel-link'].includes(body.action)) {
        if (data.state !== 'verified') setStatus(data);
        if (body.action === 'cancel-link') setNotice('Verification stopped in this inbox.');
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

  async function copyOrInsertApprovalLink(insert: boolean) {
    if (!status?.challengeId) return;
    setBusy(true);
    setNotice('');
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'copy-link', challengeId: status.challengeId }) });
      const data = await response.json();
      if (!response.ok || typeof data.link !== 'string') throw new Error(data.error ?? 'Could not load the approval link.');
      if (insert) onInsertDraft?.(data.link);
      else {
        await navigator.clipboard.writeText(data.link);
        setNotice('Approval link copied.');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not use the approval link.');
    } finally { setBusy(false); }
  }

  if (!status?.configured) return <section className="mt-4 space-y-2 border-t pt-3" aria-label="Diagnostics">
    <h3 className="text-sm font-semibold">Diagnostics</h3>
    <WebsiteDiagnostics conversationId={conversationId} onInsertDraft={onInsertDraft} />
  </section>;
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
    <section className="mt-5 space-y-3 border-t pt-4 text-xs" aria-label="WHMCS customer">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Server className="size-4 text-primary" aria-hidden="true" /> Hosting support</h3>
        <span className={verified ? 'font-medium text-primary' : 'text-muted-foreground'} role="status">{label}</span>
      </div>
      <Tabs defaultValue="overview">
        <TabsList aria-label="Hosting support sections" className="grid h-auto w-full grid-cols-3 gap-1 p-1">
          <TabsTrigger className="py-1 text-xs" value="overview">Overview</TabsTrigger>
          <TabsTrigger className="py-1 text-xs" value="services">Services</TabsTrigger>
          <TabsTrigger className="py-1 text-xs" value="domains">Domains</TabsTrigger>
          <TabsTrigger className="py-1 text-xs" value="billing">Billing</TabsTrigger>
          <TabsTrigger className="py-1 text-xs" value="tickets">Tickets</TabsTrigger>
          <TabsTrigger className="py-1 text-xs" value="diagnostics">Diagnostics</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="space-y-3 text-xs">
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
          {!verified && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform({ action: 'generate-link', scope })}>Generate link</Button>}
        </>}
        {state === 'pending' && status.challengeId && !status.approvalProcessing && status.linkDelivery !== 'sending' && <>
          {status.linkAvailable && <>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform({ action: 'send-link', challengeId: status.challengeId, requestId: crypto.randomUUID() })}>
              {status.linkDelivery === 'sent' || status.linkDelivery === 'review' ? 'Resend link' : 'Send link'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyOrInsertApprovalLink(false)}>Copy link</Button>
            {onInsertDraft && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyOrInsertApprovalLink(true)}>Insert link in reply</Button>}
          </>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform({ action: 'cancel-link', challengeId: status.challengeId })}>Stop verification</Button>
        </>}
        {verified && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform()}>{customer ? 'Refresh' : 'View records'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform({ action: 'disconnect' })}>Disconnect</Button>
          {status.adminUrl && <a className="self-center underline" href={status.adminUrl} target="_blank" rel="noreferrer">Open client in WHMCS</a>}
        </>}
      </div>
      {notice && <p className="text-muted-foreground" role="status">{notice}</p>}
        </TabsContent>
        <TabsContent value="services" className="text-xs">
        {customer && status.recordScopes?.includes('services') ? <>
          {status.gatewayReads ? customer.services.map(item => <div key={item.id} className="border-b pb-2 pt-1">
            <p>#{item.id} · {item.name} · {item.status}</p>
            <GatewayRecord conversationId={conversationId} id={item.id} kind="service" />
          </div>) : <>
            {serviceGroups.map(group => <Records key={group} title={group} rows={customer.services.filter(item => item.status === group)
              .map(item => `#${item.id} · ${[item.name,item.domain,item.renewal && 'Renews ' + item.renewal].filter(Boolean).join(' · ')}`)} />)}
            <Records title="Other" rows={customer.services.filter(item => !serviceGroups.includes(item.status)).map(item => `#${item.id} · ${item.name} · ${item.status}`)} />
          </>}
          {!customer.services.length && <p className="text-muted-foreground">No services found.</p>}
        </> : <RecordAvailability verified={verified} authorized={status.recordScopes?.includes('services')} />}
        </TabsContent>
        <TabsContent value="domains" className="text-xs">
        {customer && status.recordScopes?.includes('domains') ? <>
          {status.gatewayReads && customer.domains.length ? customer.domains.map(item => <div key={item.id} className="border-b pb-2 pt-1">
            <p>{item.name} · {item.status}</p><GatewayRecord conversationId={conversationId} id={item.id} kind="domain" />
          </div>) : <Records empty="No domains found." rows={customer.domains.map(item => `#${item.id} · ${item.name} · ${item.status}${item.renewal ? ' · Expires ' + item.renewal : ''}`)} />}
          </> : <RecordAvailability verified={verified} authorized={status.recordScopes?.includes('domains')} />}
        </TabsContent>
        <TabsContent value="billing" className="text-xs">
        {customer && status.recordScopes?.includes('invoices') ? <>
          <h4 className="font-medium">Unpaid invoices</h4>
          <Records rows={customer.invoices.map(item => {
            const overdue = item.status === 'Overdue' || (item.due && item.due < new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kathmandu' }));
            return `#${item.id} · Total ${item.total} ${item.currency} · ${overdue ? 'Overdue' : item.status}${item.due ? ' · Due ' + item.due : ''}`;
          })} empty="No unpaid invoices found." />
          {status.gatewayReads && <GatewayBilling conversationId={conversationId} />}
        </> : <RecordAvailability verified={verified} authorized={status.recordScopes?.includes('invoices')} />}
        </TabsContent>
        <TabsContent value="tickets" className="space-y-3 text-xs">
        {customer && status.recordScopes?.includes('tickets') ?
          <Records rows={customer.tickets.map(item => `#${item.number} · ${item.subject} · ${item.status}`)} empty="No tickets found." />
          : <RecordAvailability verified={verified} authorized={status.recordScopes?.includes('tickets')} />}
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
        </TabsContent>
        <TabsContent value="diagnostics" className="text-xs"><WebsiteDiagnostics conversationId={conversationId} onInsertDraft={onInsertDraft} /></TabsContent>
      </Tabs>
    </section>
  );
}

function RecordAvailability({ verified, authorized }: { verified: boolean; authorized?: boolean }) {
  return <p className="text-muted-foreground">{!verified ? 'Verify the customer in Overview to view these records.'
    : authorized ? 'Records are loading. Use Refresh in Overview to retry.' : 'The customer’s grant does not include these records.'}</p>;
}

function Records({ title, rows, empty }: { title?: string; rows: string[]; empty?: string }) {
  if (!rows.length) return empty ? <p className="text-muted-foreground">{empty}</p> : null;
  return <div className="mt-2 space-y-1">
    {title && <h4 className="font-medium">{title} ({rows.length})</h4>}
    <ul className="space-y-1">{rows.map((row, index) => <li key={index} className="break-words rounded bg-muted/50 p-1.5">{row}</li>)}</ul>
  </div>;
}
