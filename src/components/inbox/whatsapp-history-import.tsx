'use client';

import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { History } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  MAX_HISTORY_BYTES,
  parseWhatsAppExport,
  type DateOrder,
} from '@/lib/whatsapp/history-import';

export function WhatsAppHistoryImport({
  conversationId,
  contactName,
  onImported,
}: {
  conversationId: string;
  contactName: string;
  onImported?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState('');
  const [order, setOrder] = useState<DateOrder>('DMY');
  const [offset, setOffset] = useState('+05:45');
  const [sender, setSender] = useState('');
  const [failure, setFailure] = useState('');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [duplicateCheck, setDuplicateCheck] = useState<{
    archive: ReturnType<typeof parseWhatsAppExport>;
    sender: string;
    newMessages: number;
    duplicates: number;
  } | null>(null);
  const loadVersion = useRef(0);
  const preview = useMemo(() => {
    if (!source) return { summary: null, error: '' };
    try {
      return { summary: parseWhatsAppExport(source, order, offset), error: '' };
    } catch (error) {
      return {
        summary: null,
        error:
          error instanceof Error ? error.message : 'Could not read this file.',
      };
    }
  }, [offset, order, source]);
  const canImport =
    !!preview.summary &&
    (sender === 'customer'
      ? preview.summary.senders.length === 1
      : sender !== '' && !!preview.summary.senders[Number(sender)]);
  const verified =
    duplicateCheck?.archive === preview.summary &&
    duplicateCheck?.sender === sender
      ? duplicateCheck
      : null;

  async function load(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    const version = ++loadVersion.current;
    setFailure('');
    setResult('');
    setSender('');
    setSource('');
    if (!file) return;
    if (
      !file.name.toLowerCase().endsWith('.txt') ||
      file.size > MAX_HISTORY_BYTES
    ) {
      setFailure('Choose a WhatsApp .txt export up to 2 MB.');
      return;
    }
    try {
      const text = await file.text();
      if (version === loadVersion.current) setSource(text);
    } catch {
      if (version === loadVersion.current)
        setFailure('Could not read this file.');
    }
  }

  async function submit(checkOnly: boolean) {
    if (!preview.summary || !canImport) return;
    setBusy(true);
    setFailure('');
    setResult('');
    try {
      const response = await fetch('/api/whatsapp/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId,
          source,
          order,
          offset,
          businessSender:
            sender === 'customer'
              ? null
              : preview.summary.senders[Number(sender)],
          preview: checkOnly,
        }),
      });
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error || 'Could not import this chat.');
      if (checkOnly) {
        setDuplicateCheck({
          archive: preview.summary,
          sender,
          newMessages: data.newMessages,
          duplicates: data.duplicates,
        });
        return;
      }
      setResult(
        `${data.imported} imported · ${data.duplicates} already imported · ${data.skipped} skipped`
      );
      onImported?.();
    } catch (error) {
      setFailure(
        error instanceof Error ? error.message : 'Could not import this chat.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(visible) => {
        if (busy) return;
        setOpen(visible);
        if (!visible) {
          loadVersion.current++;
          setSource('');
          setSender('');
          setFailure('');
          setResult('');
          setDuplicateCheck(null);
        }
      }}
    >
      <DialogTrigger
        className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 items-center justify-center rounded-md"
        title="Import WhatsApp history"
        aria-label="Import WhatsApp history"
      >
        <History className="size-4" aria-hidden="true" />
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Import WhatsApp history</DialogTitle>
          <DialogDescription>
            Import a one-to-one text export into the conversation with{' '}
            {contactName}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="history-file">WhatsApp text export</Label>
            <Input
              id="history-file"
              type="file"
              accept=".txt,text/plain"
              disabled={busy}
              onChange={(event) => void load(event)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="history-order">Export date order</Label>
              <select
                id="history-order"
                value={order}
                disabled={busy}
                onChange={(event) => setOrder(event.target.value as DateOrder)}
                className="bg-background h-8 w-full rounded-md border px-2 text-sm"
              >
                <option value="DMY">Day / month / year</option>
                <option value="MDY">Month / day / year</option>
                <option value="YMD">Year / month / day</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="history-offset">Export UTC offset</Label>
              <Input
                id="history-offset"
                value={offset}
                maxLength={6}
                disabled={busy}
                onChange={(event) => setOffset(event.target.value)}
              />
            </div>
          </div>
          {preview.summary && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="history-business">
                  Your name in the export
                </Label>
                <select
                  id="history-business"
                  value={sender}
                  disabled={busy}
                  onChange={(event) => setSender(event.target.value)}
                  className="bg-background h-8 w-full rounded-md border px-2 text-sm"
                >
                  <option value="">Select the business sender</option>
                  {preview.summary.senders.map((name, index) => (
                    <option key={name} value={index}>
                      {name}
                    </option>
                  ))}
                  {preview.summary.senders.length === 1 && (
                    <option value="customer">
                      Only the customer wrote messages
                    </option>
                  )}
                </select>
              </div>
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <p className="text-muted-foreground">
                  {preview.summary.messages.length} text messages ·{' '}
                  {preview.summary.skipped} attachment or system entries skipped
                </p>
                <ul className="space-y-1.5">
                  {preview.summary.messages
                    .slice(0, 4)
                    .map((message, index) => (
                      <li key={index} className="truncate">
                        <strong>{message.sender}</strong> · {message.text}
                      </li>
                    ))}
                </ul>
              </div>
            </>
          )}
          {(failure || preview.error) && (
            <p role="alert" className="text-destructive text-sm">
              {failure || preview.error}
            </p>
          )}
          {result && (
            <p role="status" className="text-sm">
              {result}
            </p>
          )}
          {verified && !result && (
            <p role="status" className="text-sm">
              {verified.newMessages} ready to import · {verified.duplicates}{' '}
              already imported
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            Close
          </Button>
          {verified ? (
            <Button
              disabled={busy || !verified.newMessages || !!result}
              onClick={() => void submit(false)}
            >
              {busy ? 'Importing…' : 'Import messages'}
            </Button>
          ) : (
            <Button
              disabled={busy || !canImport}
              onClick={() => void submit(true)}
            >
              {busy ? 'Checking…' : 'Check duplicates'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
