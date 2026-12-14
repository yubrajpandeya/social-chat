import type { SupabaseClient } from '@supabase/supabase-js'
import { cleanTicketDraft, containsSupportSecret, getWhmcsConfig, whmcsAccount, whmcsDomains, whmcsInvoices,
  whmcsServices, whmcsTickets, ticketWritesEnabled, type AccountScope, type TicketDraft, type WhmcsConfig, type WhmcsGrant, type WhmcsScope } from '@/lib/integrations/whmcs'
import { disconnectVerification, issueVerification, verificationState } from '@/lib/integrations/whmcs-verification'
import { confirmTicket, stageTicket } from '@/lib/integrations/whmcs-tickets'
import { supportCopy, type BisupLanguage } from './bisup-language'
import { activeWhmcsTicketIntake, advanceTicketIntake, cancelTicketDraft, startTicketIntake } from './bisup-ticket-intake'
import { gatewayInvoice, gatewayReadsEnabled } from '@/lib/integrations/whmcs-gateway'

type Intent = 'secret' | 'verify' | 'staff' | 'confirm' | 'cancel-ticket' | WhmcsScope
export function accountIntent(text: string): { intent: Intent; id?: string } | null {
  if (containsSupportSecret(text)) return { intent: 'secret' }
  const confirm = /^confirm ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(text)
  if (confirm) return { intent: 'confirm', id: confirm[1].toLowerCase() }
  if (/^confirm\b/i.test(text)) return { intent: 'staff' }
  if (/^\/cancel-ticket$/i.test(text)) return { intent: 'cancel-ticket' }
  if (/^\/(verify|account)(?:\s|$)/i.test(text)) return { intent: /^\/verify/i.test(text) ? 'verify' : 'account' }
  if (/\b(refund|terminate|termination|unsuspend|reset|registrar|two.factor|2fa|nameserver change|change.*email|pay.*invoice)\b|खारेज|रकम फिर्ता/iu.test(text)) return { intent: 'staff' }
  if (/^\/ticket-reply\b|\b(reply to|reply on) (my |the )?ticket\b/i.test(text)) return { intent: 'ticket.reply' }
  if (/^\/ticket(?:\s|$)|\b(create|open|raise).*\bticket\b|\bticket\b.*\b(banau|banauna|kholna|kholnu|khola|darta)\b|टिकट.*(खोल|बना|दर्ता)/iu.test(text)) return { intent: 'ticket.create' }
  const direct = /^\/(services?|domains?|invoices?|tickets?)(?:\s+(?:#?([1-9][0-9]{0,15})))?\s*$/i.exec(text)
  if (direct) {
    const name = direct[1].toLowerCase()
    return { intent: (name.endsWith('s') ? name : name + 's') as WhmcsScope, id: direct[2] }
  }
  const id = /(?:#|\b(?:invoice|ticket|service|domain)\s+)([1-9][0-9]{0,15})\b/i.exec(text)?.[1]
  if (/\b(invoice|invoices|unpaid|overdue|payment status|billing balance)\b|बिल|भुक्तानीको स्थिति/iu.test(text)) return { intent: 'invoices', id }
  if (/\b(ticket|tickets)\b|टिकट/iu.test(text)) return { intent: 'tickets', id }
  if (/\b(domain|domains)\b|डोमेन/iu.test(text)) {
    if (/\b(expiry|expire[ds]?|expiration|renewal date|my domains|mero domain|registered domains)\b|म्याद|मेरो डोमेन/iu.test(text)) return { intent: 'domains', id }
  }
  if (/\b(my services|service status|service id|my hosting|hosting renewal|hosting renew|renewal date|mero hosting|suspended service)\b|मेरो होस्टिङ|सेवाको स्थिति/iu.test(text)) return { intent: 'services', id }
  if (/\b(my account|account summary|account status|mero account|private billing)\b|मेरो खाता|खाताको स्थिति/iu.test(text)) return { intent: 'account' }
  return null
}

function parseTicket(text: string, action: 'ticket.create' | 'ticket.reply'): TicketDraft | null {
  if (action === 'ticket.reply' && /^\/ticket-reply\s/i.test(text)) {
    const [ticketId, ...description] = text.replace(/^\/ticket-reply\s+/i, '').split('|').map(value => value.trim())
    return cleanTicketDraft({ action, ticketId, description: description.join(' | ') })
  }
  if (action === 'ticket.create' && /^\/ticket\s/i.test(text)) {
    const [department, subject, description, serviceId, ...extra] = text.replace(/^\/ticket\s+/i, '').split('|').map(value => value.trim())
    if (!extra.length) return cleanTicketDraft({ action, department: department.toLowerCase(), subject, description, serviceId })
  }
  return null
}

export function ticketPreview(draft: TicketDraft, requestId: string, language: BisupLanguage) {
  const copy = supportCopy(language)
  const details = draft.action === 'ticket.reply' ? ['#' + draft.ticketId, draft.description]
    : [draft.subject, draft.department, draft.serviceId ? 'Service #' + draft.serviceId : '', draft.description]
  return [copy.confirm + ' CONFIRM ' + requestId, '', ...details].filter(Boolean).join('\n')
}

export async function bisupAccountReply(db: SupabaseClient, args: {
  accountId: string; conversationId: string; messageId: string; message: string; language: BisupLanguage; receivedAt: string
  proposal?: { intent: AccountScope; id?: string }
}): Promise<{ reply: string | null; grantId?: string } | null> {
  const { accountId, conversationId, messageId, message, language, receivedAt } = args
  const legacy = accountIntent(message)
  const target = legacy?.intent === 'secret' ? legacy : args.proposal ?? legacy
  const copy = supportCopy(language)
  const { intent, id } = target ?? {}
  if (intent === 'secret') return { reply: copy.secret }
  const config = getWhmcsConfig(accountId)
  if (!config) return intent ? { reply: copy.unavailable } : null

  const intake = !/^(?:\/|confirm\b)/i.test(message) || intent === 'ticket.create' && !message.includes('|')
    ? await activeWhmcsTicketIntake(db, conversationId) : null
  if (!intent && !intake) return null
  if (intent === 'staff' && !intake) return { reply: copy.unavailable }

  if ((intent === 'ticket.create' || intent === 'ticket.reply' || intent === 'confirm') && !ticketWritesEnabled(config)) {
    return { reply: copy.ticketUnavailable }
  }
  const { grant, state, retryableChallenge } = await verificationState(db, accountId, conversationId)
  if (!grant || intent === 'verify') {
    if (state === 'unavailable' && !retryableChallenge) return { reply: copy.unavailable }
    if (grant && !await disconnectVerification(db, config, conversationId)) return { reply: copy.unavailable }
    const inquiry = intent === 'account' || intent === 'services' || intent === 'domains' ||
      intent === 'invoices' || intent === 'tickets' || intent === 'ticket.create' || intent === 'ticket.reply' ? intent : undefined
    const result = await issueVerification(db, config, { conversationId, inboundAt: receivedAt, language, inquiry, recordId: id })
    return { reply: result.state === 'unavailable' && !result.linkDelivery ? copy.unavailable : null }
  }
  const grantId = grant.id
  const context = { db, accountId, conversationId, config, grant, language }
  if (intent === 'cancel-ticket') return { grantId, reply: await cancelTicketDraft(context) }
  if (intake) {
    const result = await advanceTicketIntake(context, intake, message, intent === 'ticket.create')
    const reply = typeof result === 'string' ? result : result ? ticketPreview(result.draft, result.requestId, language) : copy.ticketUnavailable
    return { grantId, reply }
  }
  if (intent === 'confirm' && id) {
    const result = await confirmTicket(db, accountId, conversationId, id, messageId, true)
    return result ? { grantId, reply: (result.action === 'ticket.create' ? copy.ticketCreated : copy.ticketReplied) + ' #' + result.number + '\n' + result.url }
      : { reply: copy.ticketUnavailable }
  }
  if (!intent || intent === 'confirm' || intent === 'staff' || !grant.scopes.includes(intent)) return { reply: copy.unavailable }
  if (intent === 'ticket.create' || intent === 'ticket.reply') {
    const draft = parseTicket(message, intent)
    if (!draft) {
      if (intent === 'ticket.reply') return { reply: copy.replyFormat }
      if (message.includes('|')) return { reply: copy.ticketFormat }
      return { grantId, reply: await startTicketIntake(context) ?? copy.ticketUnavailable }
    }
    const requestId = await stageTicket(db, accountId, conversationId, draft)
    return requestId ? { grantId, reply: ticketPreview(draft, requestId, language) } : { reply: copy.ticketUnavailable }
  }

  return { grantId, reply: await answerVerifiedInquiry(config, grant, intent, id, language) }
}

export async function answerVerifiedInquiry(config: WhmcsConfig, grant: WhmcsGrant, intent: AccountScope, id: string | undefined, language: BisupLanguage) {
  const copy = supportCopy(language)
  if (intent === 'invoices' && id && gatewayReadsEnabled()) {
    const invoice = await gatewayInvoice(config, grant, id)
    if (!invoice) return copy.noRecords
    const balance = { en: 'Outstanding balance', ne: 'तिर्न बाँकी', 'roman-ne': 'Tirna baki', mixed: 'Outstanding balance' }[language]
    return [`${copy.invoices} #${invoice.number || invoice.id} · ${invoice.status}`, `${balance} ${invoice.balance} ${invoice.currency}`,
      invoice.balance.replace(/[-.0]/g, '') && !invoice.balance.startsWith('-') ? invoice.url : null].filter(Boolean).join('\n')
  }
  if (intent === 'account') {
    const account = await whmcsAccount(config, grant)
    return `${copy.summary} · ${account.status}`
  }
  const lines = (await (async () => {
    switch (intent) {
      case 'services': return (await whmcsServices(config, grant, id)).map(item =>
        [`#${item.id} ${item.name}`, item.status, item.renewal && `${copy.renews} ${item.renewal}`])
      case 'domains': return (await whmcsDomains(config, grant, id)).map(item =>
        [`#${item.id} ${item.name}`, item.status, item.renewal && `${copy.expires} ${item.renewal}`])
      case 'invoices': return (await whmcsInvoices(config, grant, id)).map(item => {
        const overdue = item.status === 'Unpaid' && item.due && item.due < new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kathmandu' })
        const total = { en: 'Invoice total', ne: 'बिलको कुल रकम', 'roman-ne': 'Invoice ko total', mixed: 'Invoice total' }[language]
        return [`#${item.id}`, item.total && item.currency && `${total} ${item.total} ${item.currency}`, overdue ? copy.overdue : item.status, item.due && `${copy.due} ${item.due}`]
      })
      case 'tickets': return (await whmcsTickets(config, grant, id)).map(item => [`#${item.id}`, item.status])
    }
  })()).slice(0, 5).map(parts => parts.filter(Boolean).join(' · '))
  return lines.length ? [copy[intent], ...lines].join('\n') : copy.noRecords
}
