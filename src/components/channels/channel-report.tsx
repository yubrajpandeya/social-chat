'use client';

import { useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { ChannelActivity } from '@/lib/channels/report';

interface Option {
  id: string;
  name: string;
}
interface Dates {
  from: string;
  through: string;
}

const columns = [
  ['new_conversations', 'New threads'],
  ['resolved_conversations', 'Resolved'],
  ['inbound_messages', 'Inbound'],
  ['outbound_messages', 'Outbound'],
  ['failed_outbound', 'Failed'],
  ['average_first_reply_seconds', 'Avg. first reply'],
  ['average_resolution_seconds', 'Avg. resolution'],
] as const;
const totals = columns.slice(0, 5);

function csvCell(value: string | number | null) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  const safe = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function ChannelReport({
  dates,
  channels,
  agents,
  initialRows,
  initialError,
}: {
  dates: Dates;
  channels: Option[];
  agents: Option[];
  initialRows: ChannelActivity[];
  initialError: string;
}) {
  const [rows, setRows] = useState(initialRows);
  const [range, setRange] = useState(dates);
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState(false);

  async function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setError('');
    setBusy(true);
    try {
      const response = await fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || 'Could not load the report.');
      setRows(result.rows);
      setRange({ from: String(fields.from), through: String(fields.through) });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not load the report.'
      );
    } finally {
      setBusy(false);
    }
  }

  function download() {
    const heading = [
      'Channel',
      ...columns.map(([key, label]) =>
        key.startsWith('average_') ? `${label} (seconds)` : label
      ),
    ];
    const table = [
      heading,
      ...rows.map((row) => [
        row.channel_name,
        ...columns.map(([key]) => row[key]),
      ]),
    ];
    const url = URL.createObjectURL(
      new Blob([table.map((row) => row.map(csvCell).join(',')).join('\r\n')], {
        type: 'text/csv;charset=utf-8',
      })
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `bisup-channels-${range.from}-${range.through}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <>
      <form
        onSubmit={filter}
        className="bg-card flex flex-wrap items-end gap-3 rounded-lg border p-4"
      >
        <div className="space-y-1.5">
          <Label htmlFor="report-start">From (UTC)</Label>
          <Input
            type="date"
            id="report-start"
            name="from"
            defaultValue={dates.from}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="report-end">Through (UTC)</Label>
          <Input
            type="date"
            id="report-end"
            name="through"
            defaultValue={dates.through}
            required
          />
        </div>
        <ReportSelect label="Channel" name="channelId" options={channels} />
        <ReportSelect label="Assigned agent" name="agentId" options={agents} />
        <Button type="submit" disabled={busy}>
          {busy ? 'Loading…' : 'Apply'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={download}
          disabled={busy || !rows.length}
        >
          <Download className="size-4" /> CSV
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      {!rows.length ? (
        <p className="text-muted-foreground rounded-lg border border-dashed p-6 text-sm">
          No activity for this period and these filters.
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
            {totals.map(([key, label]) => (
              <div key={key} className="bg-card rounded-lg border p-4">
                <dt className="text-muted-foreground text-xs">{label}</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums">
                  {rows
                    .reduce((sum, row) => sum + (row[key] ?? 0), 0)
                    .toLocaleString()}
                </dd>
              </div>
            ))}
          </dl>
          <div className="bg-card overflow-x-auto rounded-lg border">
            <table className="w-full border-collapse text-left text-sm">
              <caption className="sr-only">
                Conversation and message activity by channel
              </caption>
              <thead className="bg-muted/30 border-b">
                <tr>
                  <th scope="col" className="p-3">
                    Channel
                  </th>
                  {columns.map(([key, label]) => (
                    <th
                      scope="col"
                      key={key}
                      className="p-3 text-right whitespace-nowrap"
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((row) => (
                  <tr key={row.channel_id ?? 'unassigned'}>
                    <th scope="row" className="min-w-40 p-3 font-medium">
                      {row.channel_name}
                    </th>
                    {columns.map(([key]) => (
                      <td
                        key={key}
                        className="p-3 text-right whitespace-nowrap tabular-nums"
                      >
                        {row[key] == null
                          ? '—'
                          : key.startsWith('average_')
                            ? `${(row[key] / 60).toFixed(1)} min`
                            : row[key].toLocaleString()}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <p className="text-muted-foreground max-w-3xl text-xs leading-relaxed">
        First reply measures time from the first inbound message to the first
        human reply in the selected period. Resolution measures time from thread
        creation to its recorded close. The agent filter uses the current
        assignee.
      </p>
    </>
  );
}

function ReportSelect({
  label,
  name,
  options,
}: {
  label: string;
  name: string;
  options: Option[];
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={name}>{label}</Label>
      <select
        id={name}
        name={name}
        className="bg-background h-8 w-full rounded-lg border px-2 text-sm"
      >
        <option value="">All</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    </div>
  );
}
