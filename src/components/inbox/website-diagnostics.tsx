'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { WebsiteReport } from '@/lib/diagnostics/public-website';

export function WebsiteDiagnostics({ conversationId, onInsertDraft }: { conversationId: string; onInsertDraft?: (text: string) => void }) {
  const [hostname, setHostname] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ report: WebsiteReport; summary: string }>();
  const [error, setError] = useState('');

  async function run() {
    if (busy) return;
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const response = await fetch('/api/inbox/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, hostname }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Website diagnostics could not complete.');
      setResult(data);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Website diagnostics could not complete.');
    } finally { setBusy(false); }
  }

  const report = result?.report;
  const last = report?.http.hops.at(-1);
  return <div className="space-y-3">
    <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void run(); }}>
      <Input className="min-w-0" aria-label="Website domain" placeholder="example.com" value={hostname} autoCapitalize="none" autoCorrect="off"
        onChange={event => { setHostname(event.target.value); setResult(undefined); setError(''); }} required maxLength={253} disabled={busy} />
      <Button size="sm" type="submit" disabled={busy}>{busy ? 'Checking…' : 'Check website'}</Button>
    </form>
    {error && <p className="text-destructive" role="alert">{error}</p>}
    {report && <div className="space-y-3 border-t pt-3 [overflow-wrap:anywhere]" aria-live="polite">
      <div><h4 className="font-semibold">{report.hostname}</h4>
        <p className="text-muted-foreground">{new Date(report.checkedAt).toLocaleString()}</p></div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
        <dt className="text-muted-foreground">HTTP</dt><dd>{last ? `HTTP ${last.status}` : 'Unavailable'}{report.http.error ? ` · ${report.http.error}` : ''}</dd>
        <dt className="text-muted-foreground">TLS</dt><dd>{last?.certificate ? `Valid until ${new Date(last.certificate.expiresAt).toLocaleDateString()}` : 'Validity unavailable'}</dd>
        <dt className="text-muted-foreground">Duration</dt><dd>{report.http.totalMs} ms</dd>
        <dt className="text-muted-foreground">DNS</dt><dd>{report.dns.replies.map(row => `${row.resolver} ${row.status}`).join(' · ')}{report.dns.disagreement ? ' · Resolver disagreement' : ''}</dd>
        <dt className="text-muted-foreground">Nameservers</dt><dd>{report.nameservers.records.map(row => row.value).join(', ') || report.nameservers.status}</dd>
        <dt className="text-muted-foreground">Mail (MX)</dt><dd>{report.mail.records.length ? `${report.mail.records.length} records` : report.mail.status}</dd>
      </dl>
      {result && onInsertDraft && <Button size="sm" variant="outline" onClick={() => onInsertDraft(result.summary)}>Insert summary in reply</Button>}
    </div>}
  </div>;
}
