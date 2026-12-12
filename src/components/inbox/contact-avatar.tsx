import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import type { Contact } from '@/types';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import {
  Camera,
  Globe,
  Mail,
  MessageCircle,
  MessageCircleMore,
  Send,
} from 'lucide-react';

export const inboxPlatforms = {
  whatsapp: { label: 'WhatsApp', Icon: MessageCircle },
  messenger: { label: 'Messenger', Icon: MessageCircleMore },
  instagram: { label: 'Instagram', Icon: Camera },
  telegram: { label: 'Telegram', Icon: Send },
  website_chat: { label: 'Website chat', Icon: Globe },
  email: { label: 'Email', Icon: Mail },
};

export function platformDetails(kind?: string) {
  return kind && Object.hasOwn(inboxPlatforms, kind)
    ? inboxPlatforms[kind as keyof typeof inboxPlatforms]
    : null;
}

export function customerIdentity(contact?: Contact | null) {
  if (contact?.meta_username) return `@${contact.meta_username}`;
  return contact
    ? contactHandle(contact) || contact.channel_recipient_id || ''
    : '';
}

export function ContactAvatar({
  contact,
  name,
  className,
}: {
  contact?: Contact | null;
  name: string;
  className?: string;
}) {
  const avatar = contact?.avatar_url || contact?.meta_avatar_url;
  return (
    <Avatar className={className}>
      {avatar && <AvatarImage src={avatar} alt="" />}
      <AvatarFallback>
        {name
          .trim()
          .split(/\s+/u)
          .slice(0, 2)
          .map((word) => Array.from(word)[0]?.toUpperCase())
          .join('') || '?'}
      </AvatarFallback>
    </Avatar>
  );
}
