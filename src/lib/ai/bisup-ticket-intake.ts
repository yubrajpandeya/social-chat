import type { SupabaseClient } from '@supabase/supabase-js'
import {
  cleanTicketDraft, containsSupportSecret, getWhmcsConfig, TICKET_DEPARTMENTS, ticketDepartmentId,
  ticketWritesEnabled, validateTicketTarget, whmcsId, whmcsServices, type TicketDepartment, type TicketDraft, type WhmcsGrant,
} from '@/lib/integrations/whmcs'
import type { BisupLanguage } from './bisup-language'

type Step = 'subject' | 'description' | 'department' | 'service'
type Intake = {
  id: string
  session_id: string
  intake_step: Step
  payload: { subject?: string; description?: string; department?: TicketDepartment } | null
}
type Context = {
  db: SupabaseClient
  accountId: string
  conversationId: string
  config: NonNullable<ReturnType<typeof getWhmcsConfig>>
  grant: WhmcsGrant
  language: BisupLanguage
}
type Prepared = { requestId: string; draft: TicketDraft }

const copy = {
  en: {
    subject: 'What’s a short title for the issue?',
    description: 'What happened? Include the error and when it started, if you know.',
    department: 'Which team should handle the ticket?',
    service: 'Choose a service by sending Service # followed by its ID, or send Skip.',
    pending: 'A ticket request is already open. Use the confirmation message above, or send /cancel-ticket to discard your draft.',
    cancelled: 'I discarded the ticket draft.',
    nothingToCancel: 'There’s no open ticket draft to cancel.',
  },
  ne: {
    subject: 'समस्याको छोटो शीर्षक के राखौँ?',
    description: 'के समस्या भयो? देखिएको त्रुटि र समस्या सुरु भएको समय थाहा भए लेख्नुहोस्।',
    department: 'यो टिकट कुन टोलीलाई पठाउने?',
    service: 'सेवा छान्न Service # पछि ID पठाउनुहोस्। सेवा जोड्नु पर्दैन भने Skip पठाउनुहोस्।',
    pending: 'एउटा टिकट अनुरोध खुला छ। माथिको पुष्टि सन्देश प्रयोग गर्नुहोस् वा मस्यौदा हटाउन /cancel-ticket पठाउनुहोस्।',
    cancelled: 'टिकटको मस्यौदा हटाइयो।',
    nothingToCancel: 'हटाउन मिल्ने टिकट मस्यौदा छैन।',
  },
  'roman-ne': {
    subject: 'Hajur, samasyako chhoto shirshak ke rakhau?',
    description: 'Ke samasya bhayo? Kun error dekhiyo ra kahile dekhi bhayo, tha chha bhane lekhidinus.',
    department: 'Yo ticket kun team lai pathaune?',
    service: 'Service chhanna Service # pachhi ID pathaidinus. Service jodnu pardaina bhane Skip pathaidinus.',
    pending: 'Euta ticket request khula chha. Mathiko confirmation message pathaidinus, wa draft hatauna /cancel-ticket pathaidinus.',
    cancelled: 'Ticketko draft hataiyo.',
    nothingToCancel: 'Hatauna milne ticket draft chhaina.',
  },
  mixed: {
    subject: 'Ticket ko lagi short title pathaidinus.',
    description: 'What happened? Error message ra issue kahile suru bhayo, tha chha bhane pathaidinus.',
    department: 'Which team should handle this ticket?',
    service: 'Service chhanna Service # pachhi ID pathaidinus, or send Skip.',
    pending: 'Euta ticket request khula chha. Follow the confirmation message above, or send /cancel-ticket to discard it.',
    cancelled: 'Ticket draft hataiyo.',
    nothingToCancel: 'Cancel garna milne ticket draft chhaina.',
  },
}

const aliases: Record<TicketDepartment, string[]> = {
  technical: ['technical support', 'प्राविधिक', 'प्राविधिक सहायता'],
  billing: ['billing support', 'बिलिङ', 'भुक्तानी'],
  sales: ['sales support', 'बिक्री'],
  general: ['general support', 'सामान्य', 'सामान्य सहायता'],
}

export async function activeWhmcsTicketIntake(db: SupabaseClient, conversationId: string) {
  const { data, error } = await db.from('whmcs_action_requests').select('id,session_id,intake_step,payload')
    .eq('conversation_id', conversationId).eq('state', 'collecting').gt('expires_at', new Date().toISOString()).maybeSingle<Intake>()
  if (error) throw error
  return data
}

function availableDepartments() {
  return TICKET_DEPARTMENTS.filter(department => ticketDepartmentId(department) !== null)
}

export async function startTicketIntake(ctx: Context): Promise<string | null> {
  if (!ticketWritesEnabled(ctx.config) || !ctx.grant.scopes.includes('ticket.create') || !availableDepartments().length) return null
  const { data, error } = await ctx.db.rpc('start_whmcs_ticket_intake', {
    p_account: ctx.accountId, p_conversation: ctx.conversationId, p_session: ctx.grant.id,
  })
  if (error) throw error
  return data ? copy[ctx.language].subject : copy[ctx.language].pending
}

export async function cancelTicketDraft(ctx: Context): Promise<string> {
  const { data, error } = await ctx.db.rpc('cancel_whmcs_ticket_draft', {
    p_account: ctx.accountId, p_conversation: ctx.conversationId, p_session: ctx.grant.id,
  })
  if (error) throw error
  const text = copy[ctx.language]
  return data ? text.cancelled : text.nothingToCancel
}

async function intakePrompt(ctx: Context, step: Step) {
  const label = copy[ctx.language][step]
  if (step === 'department') return [label, availableDepartments().join(' · ')].join('\n')
  if (step !== 'service') return label
  const services = await whmcsServices(ctx.config, ctx.grant)
  return [label, ...services.slice(0, 5).map(service => `Service #${service.id} · ${service.name}`)].join('\n')
}

async function saveIntake(ctx: Context, intake: Intake, next: Step | null, values: Intake['payload'] | TicketDraft) {
  const { data, error } = await ctx.db.rpc('advance_whmcs_ticket_intake', {
    p_account: ctx.accountId, p_conversation: ctx.conversationId, p_request: intake.id,
    p_step: intake.intake_step, p_next: next, p_payload: values,
  })
  if (error) throw error
  return data === true
}

async function prepareTicket(ctx: Context, intake: Intake, values: object): Promise<Prepared | null> {
  const draft = cleanTicketDraft({ action: 'ticket.create', ...values })
  if (!draft || !await validateTicketTarget(ctx.config, ctx.grant, draft)) return null
  return await saveIntake(ctx, intake, null, draft) ? { draft, requestId: intake.id } : null
}

export async function advanceTicketIntake(
  ctx: Context, intake: Intake, input: string, repeatPrompt = false,
): Promise<string | Prepared | null> {
  if (!ticketWritesEnabled(ctx.config) || ctx.grant.id !== intake.session_id || !ctx.grant.scopes.includes('ticket.create')) return null
  const step = intake.intake_step
  const values = intake.payload ?? {}
  const text = input.trim()
  const normalized = text.toLowerCase()
  if (repeatPrompt) return intakePrompt(ctx, step)
  if (step === 'subject' || step === 'description') {
    const max = step === 'subject' ? 150 : 650
    if (text.length < 3 || text.length > max || (step === 'subject' && /[\r\n]/.test(text)) || containsSupportSecret(text)) {
      return intakePrompt(ctx, step)
    }
    const next = step === 'subject' ? 'description' : 'department'
    return await saveIntake(ctx, intake, next, { ...values, [step]: text }) ? intakePrompt(ctx, next) : null
  }
  if (step === 'department') {
    const department = availableDepartments().find(option => option === normalized || aliases[option].includes(normalized))
    if (!department) return intakePrompt(ctx, step)
    const nextValues = { ...values, department }
    if (!ctx.grant.scopes.includes('services')) return prepareTicket(ctx, intake, nextValues)
    // Fetch the owned-service choices before advancing so a failed list call leaves the question intact.
    const prompt = await intakePrompt(ctx, 'service')
    return await saveIntake(ctx, intake, 'service', nextValues) ? prompt : null
  }

  const skip = ['skip', 'छोड्नुहोस्', 'chhodnus'].includes(normalized)
  if (skip) return prepareTicket(ctx, intake, values)
  const serviceId = /^(?:service|सेवा)\s*#\s*([1-9][0-9]{0,15})$/iu.exec(normalized)?.[1]
  if (!whmcsId(serviceId)) return intakePrompt(ctx, 'service')
  return await prepareTicket(ctx, intake, { ...values, serviceId }) ?? intakePrompt(ctx, 'service')
}
