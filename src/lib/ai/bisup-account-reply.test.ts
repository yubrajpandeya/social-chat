import { describe, expect, it } from 'vitest'
import { accountIntent } from './bisup-account-reply'
import { bisupLanguage } from './bisup-language'

describe('local account request detection', () => {
  it.each(['ma lai hosting chayo','wordpress website ho','How much is shared hosting?','मलाई होस्टिङ चाहिएको छ।'])('allows public support input %s', message => {
    expect(accountIntent(message)).toBeNull()
  })
  it.each([
    ['Could you check invoice 123?', 'invoices', '123'],
    ['mero domain kahile expire huncha?', 'domains', undefined],
    ['मेरो खाता', 'account', undefined],
    ['My PIN is 123456', 'secret', undefined],
    ['123456', 'secret', undefined],
    ['https://my.example.test/verify?challenge=abcd', 'secret', undefined],
    ['/ticket-reply 123 | Issue persists', 'ticket.reply', undefined],
    ['refund my invoice', 'staff', undefined],
    ['ticket kholnu paryo', 'ticket.create', undefined],
    ['टिकट दर्ता गर्नुपर्‍यो।', 'ticket.create', undefined],
    ['/cancel-ticket', 'cancel-ticket', undefined],
  ])('keeps %s local', (message, intent, id) => {
    expect(accountIntent(message)).toEqual({ intent, id })
  })
})

describe('language for deterministic account templates', () => {
  it('recognizes Roman Nepali, Unicode, English and mixed customer messages', () => {
    expect(bisupLanguage('ma lai hosting chayo')).toBe('roman-ne')
    expect(bisupLanguage('मेरो वेबसाइट खुलेको छैन।')).toBe('ne')
    expect(bisupLanguage('Can you check my invoice?', 'ne')).toBe('en')
    expect(bisupLanguage('mero WordPress site is down, can you help?')).toBe('mixed')
  })
  it('preserves established language across short ambiguous turns', () => {
    for (const text of ['hi', 'ok', 'huss', 'k xa']) expect(bisupLanguage(text, 'roman-ne')).toBe('roman-ne')
  })
})
