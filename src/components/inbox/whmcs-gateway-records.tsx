'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { gatewayCredit, gatewayDomain, gatewayInvoice, gatewayInvoices, gatewayService, gatewayTransactions } from '@/lib/integrations/whmcs-gateway';

type Lookup<T> = NonNullable<Awaited<ReturnType<T extends (...args: never[]) => unknown ? T : never>>>;
const read = async <T,>(conversationId: string, query: Record<string, string>): Promise<T> => {
  const response = await fetch(`/api/integrations/whmcs/conversations/${conversationId}?${new URLSearchParams(query)}`, { cache: 'no-store' });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'Could not load this WHMCS record.');
  return body.result;
};

export function GatewayRecord({ conversationId, id, kind }: { conversationId: string; id: string; kind: 'domain' | 'service' }) {
  const [record, setRecord] = useState<Lookup<typeof gatewayDomain> | Lookup<typeof gatewayService>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    setError('');
    try { setRecord(await read(conversationId, { record: kind, recordId: id })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Record unavailable.'); }
    finally { setBusy(false); }
  }
  return <div className="space-y-2 pt-1">
    {!record && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void open()}>{busy ? 'Loading…' : 'View details'}</Button>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {record && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t pt-2 [overflow-wrap:anywhere]">
      {'cycle' in record ? <>
        <dt>Billing cycle</dt><dd>{record.cycle}</dd><dt>Registered</dt><dd>{record.registered}</dd>
        <dt>Next due</dt><dd>{record.renewal}</dd>
      </> : <>
        <dt>Expiry</dt><dd>{record.expiry}</dd><dt>Next due</dt><dd>{record.nextDue}</dd>
        <dt>Auto-renew</dt><dd>{record.autoRenew ? 'On' : 'Off'}</dd>
        {record.nameservers && <><dt>Nameservers</dt><dd>{record.nameservers.join(', ')}</dd></>}
        {record.locked !== undefined && <><dt>Registrar lock</dt><dd>{record.locked ? 'Locked' : 'Unlocked'}</dd></>}
      </>}
      <dt>Recurring</dt><dd className="tabular-nums">{record.recurring} {record.currency}</dd>
    </dl>}
  </div>;
}

type InvoicePage = Lookup<typeof gatewayInvoices>;
type Invoice = Lookup<typeof gatewayInvoice>;
type Credit = Lookup<typeof gatewayCredit>;
type Transactions = Lookup<typeof gatewayTransactions>;

export function GatewayBilling({ conversationId }: { conversationId: string }) {
  const [filter, setFilter] = useState('unpaid');
  const [page, setPage] = useState<InvoicePage>();
  const [invoice, setInvoice] = useState<Invoice>();
  const [credit, setCredit] = useState<Credit>();
  const [transactions, setTransactions] = useState<Transactions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load<T>(query: Record<string,string>, accept: (data: T) => void) {
    setBusy(true);
    setError('');
    try { accept(await read<T>(conversationId, query)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Billing details unavailable.'); }
    finally { setBusy(false); }
  }

  return <div className="space-y-3 border-t pt-3 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap gap-2">
      <select aria-label="Invoice status" className="rounded-md border bg-background px-2" value={filter} disabled={busy}
        onChange={event => { setFilter(event.target.value); setPage(undefined); setInvoice(undefined); setError(''); }}>
        <option value="unpaid">Unpaid</option><option value="paid">Paid</option><option value="overdue">Overdue</option><option value="all">All invoices</option>
      </select>
      <Button size="xs" variant="outline" disabled={busy} onClick={() => void load({ record: 'invoices', filter }, setPage)}>Load invoices</Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => void load({ record: 'credit' }, setCredit)}>Credit</Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => void load({ record: 'transactions' }, setTransactions)}>Transactions</Button>
    </div>
    {busy && <p role="status">Loading billing records…</p>}
    {error && <p className="text-destructive" role="alert">{error}</p>}
    {credit && <p>Account credit <strong className="tabular-nums">{credit.credit} {credit.currency}</strong></p>}
    {page && <>
      {page.items.length ? <ul className="divide-y">{page.items.map(item => <li key={item.id} className="flex items-center justify-between gap-2 py-1">
        <span>#{item.number || item.id} · {item.status} · Total {item.total} {item.currency}</span>
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void load({ record: 'invoice', recordId: item.id }, setInvoice)}>Details</Button>
      </li>)}</ul> : <p className="text-muted-foreground">No matching invoices.</p>}
      {page.nextOffset !== null && <Button size="xs" variant="outline" disabled={busy}
        onClick={() => void load({ record: 'invoices', filter, offset: String(page.nextOffset) }, (next: InvoicePage) => setPage({ ...next, items: [...page.items, ...next.items] }))}>More invoices</Button>}
    </>}
    {invoice && <section className="space-y-2 border-y py-2" aria-label="Invoice details">
      <h4 className="font-semibold">Invoice #{invoice.number || invoice.id}</h4>
      <p>Outstanding <strong className="tabular-nums">{invoice.balance} {invoice.currency}</strong></p>
      <p>Applied credit {invoice.credit} {invoice.currency} · {invoice.status}{invoice.paidAt ? ` · Paid ${invoice.paidAt}` : ''}</p>
      <ul className="space-y-1 text-muted-foreground">{invoice.items.map((item, index) => <li key={index}>{item.description} · {item.amount} {invoice.currency}</li>)}</ul>
      <a href={invoice.url} target="_blank" rel="noreferrer" className="text-primary underline">Open invoice in WHMCS</a>
    </section>}
    {transactions && <div className="space-y-2">
      <h4 className="font-semibold">Transactions</h4>
      {transactions.items.map(item => <p key={item.id}>{item.date} · {item.refund ? 'Refund' : 'Payment'} · {item.amountIn} in / {item.amountOut} out {item.currency}</p>)}
      {!transactions.items.length && <p className="text-muted-foreground">No transactions found.</p>}
    </div>}
  </div>;
}
