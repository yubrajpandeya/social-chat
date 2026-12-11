'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import type { SocialKind } from '@/lib/channels/meta-social';

interface Selection {
  kind: SocialKind;
  assets: { id: string; name: string }[];
}

const errors: Record<string, string> = {
  setup:
    'Meta setup is incomplete. Check BISUP_PUBLIC_URL, META_SOCIAL_APP_ID, META_SOCIAL_APP_SECRET, and META_SOCIAL_VERIFY_TOKEN on the Bisup Chat server.',
  expired: 'The authorization session expired. Start the connection again.',
  denied: 'Meta authorization was canceled.',
  provider:
    'Meta could not complete authorization. Check the app settings and retry.',
  no_assets: 'Meta returned no eligible Pages or linked professional accounts.',
  business_permission:
    'Meta did not grant Business Management access. Reauthorize to find Pages owned by a business portfolio. If Meta does not offer this permission, check App Review and the login configuration.',
  permissions:
    'Meta did not grant all the permissions needed to connect this channel. Reauthorize and grant the Page and messaging permissions shown by Meta.',
  page_access:
    'Meta granted the app permissions but returned no accessible Page. In Meta Business Suite, check your portfolio role and make sure the Page is assigned to you with messaging access. Select that Page when you reauthorize.',
  instagram_linkage:
    'Meta returned a Facebook Page but no linked Instagram professional account. Link the account to the Page in Meta Business Suite and reauthorize.',
  instagram_access:
    'The Facebook Page has a linked Instagram account, but the grant does not cover it. Select the Instagram account when you reauthorize.',
};

export function MetaConnection({
  session,
  errorCode,
  retryKind,
}: {
  session?: string;
  errorCode?: string;
  retryKind?: SocialKind;
}) {
  const router = useRouter();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [asset, setAsset] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const authError =
    errorCode && Object.hasOwn(errors, errorCode) ? errors[errorCode] : '';

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          `/api/channels/meta?session=${encodeURIComponent(session)}`,
          { signal: controller.signal }
        );
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error);
        if (!controller.signal.aborted) setSelection(payload);
      } catch (failure) {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : 'Could not load authorized Meta accounts.'
          );
      }
    })();
    return () => controller.abort();
  }, [session]);

  async function connect() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/channels/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, asset }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      setNotice('Channel connected.');
      router.refresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not connect this channel.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bg-card space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-medium">Meta channels</h2>
        <form
          className="flex flex-wrap gap-2"
          action="/api/channels/meta/oauth"
        >
          <Button type="submit" variant="outline" name="kind" value="messenger">
            Connect Messenger
          </Button>
          <Button type="submit" variant="outline" name="kind" value="instagram">
            Connect Instagram
          </Button>
        </form>
      </div>
      {(error || authError) && (
        <div className="space-y-2 text-sm">
          <p
            role={session && !error ? 'status' : 'alert'}
            className={session && !error ? 'text-muted-foreground' : 'text-destructive'}
          >
            {error || authError}
          </p>
          {retryKind && authError && !error && (
            <a
              className="text-primary font-medium underline underline-offset-4"
              href={`/api/channels/meta/oauth?kind=${retryKind}&rerequest=1`}
            >
              Reauthorize {retryKind === 'instagram' ? 'Instagram' : 'Messenger'}
            </a>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {session && !selection && !error && (
        <p role="status" className="text-muted-foreground text-sm">
          Loading authorized accounts…
        </p>
      )}
      {selection && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="social-asset">
              {selection.kind === 'instagram'
                ? 'Instagram professional account'
                : 'Facebook Page'}
            </Label>
            <select
              id="social-asset"
              className="bg-background h-8 w-full max-w-80 rounded-md border px-2 text-sm"
              value={asset}
              onChange={(event) => setAsset(event.target.value)}
              disabled={busy}
            >
              <option value="">Select an account</option>
              {selection.assets.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
          <Button disabled={!asset || busy} onClick={() => void connect()}>
            {busy ? 'Connecting…' : 'Connect account'}
          </Button>
          <Link
            href="/channels"
            className="hover:bg-muted rounded-md border px-3 py-2 text-sm"
          >
            Done
          </Link>
        </div>
      )}
    </section>
  );
}
