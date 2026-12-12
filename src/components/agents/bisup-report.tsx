'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import Link from 'next/link';

type Report = {
  workerHeartbeat: string | null;
  jobs: { responses: number; delivered: number; apiFailures: number; needsReview: number; queued: number;
    avgLatencyMs: number | null; p95LatencyMs: number | null; withSources: number; handoffRequested: number; handoffRouted: number };
  customerFeedback: { count: number; average: number | null };
  language: Record<string, { reviews: number; passed: number }>;
  events: Record<string, number>;
  review: { id: string; conversation_id: string; issue_code: string; finished_at: string }[];
};
const rate = (part: number, total: number) => total ? `${part} of ${total} (${Math.round(100 * part / total)}%)` : '—';
const latency = (value: number | null) => value === null ? '—' : `${value.toLocaleString()} ms`;
const languageLabels: Record<string, string> = { en: 'English', ne: 'Nepali Unicode', 'roman-ne': 'Roman Nepali', mixed: 'Mixed Nepali and English' };
const reviewReasons: Record<string, string> = {
  delivery_review: 'Delivery requires reconciliation', inbound_out_of_order: 'Late inbound message',
  handoff_roster_unavailable: 'General roster unavailable', handoff_routing_failed: 'Handoff routing failed',
  flow_decision_review: 'WhatsApp flow outcome unavailable', worker_lease_expired: 'Worker interrupted',
  bisup_history_review: 'Uncertain provider result · history reachable', bisup_rate_limited: 'Provider rate limit exhausted',
  bisup_transport_unknown: 'Provider request interrupted', bisup_upstream_unknown: 'Provider returned an uncertain result',
  bisup_invalid_response: 'Provider response could not be validated', bisup_rejected: 'Provider rejected the message',
};

export function BisupReport() {
  const [report, setReport] = useState<Report>();
  const [status, setStatus] = useState('Loading…');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    setStatus('Loading…');
    try {
      const response = await fetch('/api/ai/bisup/report', { cache: 'no-store', signal });
      if (!response.ok) throw new Error();
      setReport(await response.json());
      setStatus('');
    } catch {
      if (!signal?.aborted) setStatus('Could not load the integration report.');
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const data = report?.jobs;
  const events = report?.events ?? {};
  const metrics: [string, string | number][] = data && report ? [
    ['AI responses processed', data.responses], ['Replies delivered', data.delivered],
    ['API failures requiring review', data.apiFailures], ['Jobs awaiting review', data.needsReview], ['Queued jobs', data.queued],
    ['Average API latency', latency(data.avgLatencyMs)], ['p95 API latency', latency(data.p95LatencyMs)],
    ['Responses with sources', data.withSources], ['Handoffs routed', rate(data.handoffRouted, data.handoffRequested)],
    ['Verifications confirmed', rate(events.verification_confirmed ?? 0, events.verification_requested ?? 0)],
    ['Failed verification attempts', (events.verification_failed ?? 0) + (events.verification_rejected ?? 0)],
    ['Ticket operations confirmed', rate(events.ticket_confirmed ?? 0, (events.ticket_confirmed ?? 0) + (events.ticket_review_required ?? 0))],
    ['Duplicate queue entries prevented', events.duplicate_enqueue_prevented ?? 0],
    ['Customer feedback', report.customerFeedback.count ? `${report.customerFeedback.average}/5 · ${report.customerFeedback.count} ratings` : '—'],
  ] : [];
  return <section className="space-y-4 rounded-lg border bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h2 className="font-semibold">Bisup Support activity</h2><p className="text-sm text-muted-foreground">Last 7 days</p></div>
      <Button size="sm" variant="outline" disabled={status === 'Loading…'} onClick={() => void refresh()}>Refresh</Button>
    </div>
    {status && <p role="status" className="text-sm text-muted-foreground">{status}</p>}
    {report && <>
      <p className="text-sm">Worker heartbeat · {report.workerHeartbeat ? new Date(report.workerHeartbeat).toLocaleString() : 'No heartbeat recorded'}</p>
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{metrics.map(([name, value]) => <div key={name} className="rounded-md border p-3">
        <dt className="text-sm text-muted-foreground">{name}</dt><dd className="text-lg font-medium">{value}</dd>
      </div>)}</dl>
      <div className="space-y-2"><h3 className="text-sm font-medium">Language accuracy from playground reviews</h3>
        <dl className="grid gap-2 sm:grid-cols-2">{Object.entries(languageLabels).map(([id, label]) => <div key={id} className="flex justify-between gap-3 rounded-md border px-3 py-2 text-sm">
          <dt>{label}</dt><dd>{rate(report.language[id]?.passed ?? 0, report.language[id]?.reviews ?? 0)}</dd>
        </div>)}</dl>
      </div>
      {!!report.review.length && <div className="space-y-2">
        <h3 className="text-sm font-medium">Conversations flagged for staff</h3>
        <ul className="space-y-1">{report.review.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
          <span>{reviewReasons[item.issue_code] ?? 'Processing requires review'} · {new Date(item.finished_at).toLocaleString()}</span>
          <Link href={`/inbox?c=${item.conversation_id}`} className="font-medium underline">Open conversation</Link>
        </li>)}</ul>
      </div>}
    </>}
  </section>;
}
