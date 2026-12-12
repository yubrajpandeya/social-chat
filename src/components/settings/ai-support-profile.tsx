'use client';

import { useTranslations } from 'next-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { memberLabel } from '@/lib/account/members';
import { SUPPORT_CHANNELS, SUPPORT_DEPARTMENTS, SUPPORT_FIELDS, SUPPORT_LANGUAGES, type SupportProfile, type SupportRoute } from '@/lib/ai/support-profile';
import type { AccountMember } from '@/types';

const emptyRoute: SupportRoute = { name: '', memberIds: [], replies: {} };
const selectClass = 'rounded-md border border-input bg-background px-3 py-2 text-sm';

export function AiSupportProfile({ profile, setProfile, members, disabled }: {
  profile: SupportProfile;
  setProfile: (profile: SupportProfile) => void;
  members: AccountMember[];
  disabled: boolean;
}) {
  const t = useTranslations('Settings.supportProfile');
  const eligibleMembers = members.filter(member => member.role !== 'viewer');
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{t('title')}</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          {Object.entries(SUPPORT_FIELDS).map(([rawKey, maxLength]) => {
            const key = rawKey as keyof typeof SUPPORT_FIELDS;
            const Field = maxLength >= 1000 ? Textarea : Input;
            return (
              <div key={key} className="space-y-2">
                <Label htmlFor={`support-${key}`}>{t(key)}</Label>
                <Field id={`support-${key}`} value={profile[key] ?? ''} maxLength={maxLength}
                  disabled={disabled} onChange={event => setProfile({ ...profile, [key]: event.target.value })} />
              </div>
            );
          })}
          <div className="flex flex-col gap-2">
            <Label htmlFor="support-language">{t('defaultLanguage')}</Label>
            <select id="support-language" className={selectClass} value={profile.defaultLanguage ?? 'en'} disabled={disabled}
              onChange={event => setProfile({ ...profile, defaultLanguage: SUPPORT_LANGUAGES.find(lang => lang === event.target.value) })}>
              {SUPPORT_LANGUAGES.map(lang => <option key={lang} value={lang}>{t(lang)}</option>)}
            </select>
          </div>
        </div>
        <fieldset className="space-y-2" disabled={disabled}>
          <legend className="text-sm font-medium">{t('additionalChannels')}</legend>
          <p className="text-sm text-muted-foreground">{t('additionalChannelsHelp')}</p>
          <div className="flex flex-wrap gap-4">
            {SUPPORT_CHANNELS.map(channel => (
              <label className="flex items-center gap-2 text-sm" key={channel}>
                <input type="checkbox" checked={profile.autoReplyChannels?.includes(channel) ?? false}
                  onChange={event => setProfile({ ...profile, autoReplyChannels: event.target.checked
                    ? [...profile.autoReplyChannels ?? [], channel]
                    : profile.autoReplyChannels?.filter(value => value !== channel) })} />
                {channel === 'website_chat' ? t('websiteChat') : { telegram: 'Telegram', messenger: 'Messenger', instagram: 'Instagram' }[channel]}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={profile.allowWhmcsDrafts ?? false} disabled={disabled}
            onChange={event => setProfile({ ...profile, allowWhmcsDrafts: event.target.checked })} />
          {t('whmcsDrafts')}
        </label>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t('routes')}</h3>
          <p className="text-sm text-muted-foreground">{t('routingHelp')}</p>
          {SUPPORT_DEPARTMENTS.map(department => {
            const route = profile.routes?.[department] ?? emptyRoute;
            const change = (next: SupportRoute) => setProfile({ ...profile, routes: { ...profile.routes, [department]: next } });
            return (
              <details key={department} className="rounded-md border p-3">
                <summary className="cursor-pointer text-sm font-medium">{t(department)}{route.name ? ` · ${route.name}` : ''}</summary>
                <div className="mt-3 space-y-3">
                  <div className="space-y-2">
                    <Label htmlFor={`route-name-${department}`}>{t('teamName')}</Label>
                    <Input id={`route-name-${department}`} value={route.name} maxLength={100} disabled={disabled}
                      onChange={event => change({ ...route, name: event.target.value })} />
                  </div>
                  <fieldset className="space-y-2" disabled={disabled}>
                    <legend className="text-sm font-medium">{t('members')}</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {eligibleMembers.map(member => (
                        <label key={member.user_id} className="flex items-center gap-2 text-sm">
                          <input type="checkbox" checked={route.memberIds.includes(member.user_id)}
                            disabled={route.memberIds.length >= 25 && !route.memberIds.includes(member.user_id)}
                            onChange={event => change({ ...route, memberIds: event.target.checked
                              ? [...route.memberIds, member.user_id]
                              : route.memberIds.filter(id => id !== member.user_id) })} />
                          {memberLabel(member)}
                        </label>
                      ))}
                      {route.memberIds.filter(id => !eligibleMembers.some(member => member.user_id === id)).map(id => (
                        <button key={id} type="button" className="text-left text-sm text-muted-foreground underline"
                          onClick={() => change({ ...route, memberIds: route.memberIds.filter(value => value !== id) })}>
                          {t('removeUnavailableMember')} ({id.slice(0, 8)})
                        </button>
                      ))}
                    </div>
                  </fieldset>
                  {SUPPORT_LANGUAGES.map(lang => (
                    <div key={lang} className="space-y-2">
                      <Label htmlFor={`route-reply-${department}-${lang}`}>{t('reply', { language: t(lang) })}</Label>
                      <Textarea id={`route-reply-${department}-${lang}`} rows={2} value={route.replies[lang] ?? ''} maxLength={500}
                        disabled={disabled} onChange={event => change({ ...route, replies: { ...route.replies, [lang]: event.target.value } })} />
                    </div>
                  ))}
                </div>
              </details>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
