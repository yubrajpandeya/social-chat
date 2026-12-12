'use client';

import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import type { Contact } from '@/types';

export function RefreshMetaProfile({
  contact,
  iconOnly = false,
}: {
  contact: Contact;
  iconOnly?: boolean;
}) {
  const { accountRole } = useAuth();
  const [busy, setBusy] = useState(false);
  if (
    !contact.channel_id ||
    !contact.channel_recipient_id ||
    (accountRole !== 'owner' && accountRole !== 'admin')
  )
    return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      title="Refresh profile"
      aria-label="Refresh profile"
      onClick={async () => {
        setBusy(true);
        try {
          const response = await fetch(
            `/api/channels/meta/${contact.channel_id}/profile`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contactId: contact.id }),
            }
          );
          if (!response.ok) throw new Error((await response.json()).error);
          toast.success('Profile refresh queued.');
        } catch (error) {
          toast.error(
            error instanceof Error
              ? error.message
              : 'Could not queue profile refresh.'
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <RefreshCw className={busy ? 'size-4 animate-spin' : 'size-4'} />
      {!iconOnly && 'Refresh profile'}
    </Button>
  );
}
