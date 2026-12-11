'use client';

import { useState } from 'react';
import { Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { WhmcsCustomer } from '@/lib/integrations/whmcs';

export function WhmcsCustomerPanel({ contactId }: { contactId: string }) {
  const [busy, setBusy] = useState(false);
  const [customer, setCustomer] = useState<WhmcsCustomer | null>(null);
  const [notice, setNotice] = useState('');

  async function lookup() {
    setBusy(true);
    setNotice('');
    setCustomer(null);
    try {
      const response = await fetch(
        `/api/integrations/whmcs/contacts/${contactId}`
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (!data.configured)
        setNotice('WHMCS is unavailable for this workspace.');
      else if (!data.customer)
        setNotice('No WHMCS client matches this contact’s email.');
      else setCustomer(data.customer);
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : 'Could not load the WHMCS client.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-4 space-y-2 rounded-md border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-medium">
          <Server className="size-3.5" aria-hidden="true" /> WHMCS
        </h3>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void lookup()}
        >
          {busy ? 'Loading…' : 'Look up'}
        </Button>
      </div>
      {notice && (
        <p className="text-muted-foreground" role="status">
          {notice}
        </p>
      )}
      {customer && (
        <div className="space-y-3">
          <p className="font-medium break-words">
            {customer.name}{' '}
            <span className="text-muted-foreground">
              #{customer.id} · {customer.status}
            </span>
          </p>
          <WhmcsRecords
            heading="Services"
            records={customer.services.map((row) => ({
              id: row.id,
              name: row.domain ? `${row.name} · ${row.domain}` : row.name,
              details: displayDetails(row.status, row.renewal, 'Renews'),
            }))}
          />
          <WhmcsRecords
            heading="Domains"
            records={customer.domains.map((row) => ({
              id: row.id,
              name: row.name,
              details: displayDetails(row.status, row.renewal, 'Expires'),
            }))}
          />
          <WhmcsRecords
            heading="Invoices"
            records={customer.invoices.map((row) => ({
              id: row.id,
              name: `Invoice #${row.id} · ${row.total} ${row.currency}`,
              details: displayDetails(row.status, row.due, 'Due'),
            }))}
          />
        </div>
      )}
    </section>
  );
}

function displayDetails(status: string, date: string, label: string) {
  return [status, date && date !== '0000-00-00' ? `${label} ${date}` : '']
    .filter(Boolean)
    .join(' · ');
}

function WhmcsRecords({
  heading,
  records,
}: {
  heading: string;
  records: { id: string; name: string; details: string }[];
}) {
  if (!records.length) return null;
  return (
    <div className="space-y-1">
      <h4 className="font-medium">{heading}</h4>
      <ul className="space-y-1">
        {records.map((item) => (
          <li
            key={item.id}
            className="bg-muted/50 rounded px-2 py-1 break-words"
          >
            <p>{item.name}</p>
            <p className="text-muted-foreground">{item.details}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
