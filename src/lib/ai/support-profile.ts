export const SUPPORT_LANGUAGES = ['en', 'ne', 'roman-ne'] as const
export const SUPPORT_DEPARTMENTS = ['technical', 'billing', 'sales', 'general'] as const
export const SUPPORT_CHANNELS = ['website_chat', 'telegram', 'messenger', 'instagram'] as const

export type SupportLanguage = typeof SUPPORT_LANGUAGES[number]
export type SupportDepartment = typeof SUPPORT_DEPARTMENTS[number]
export type SupportChannel = typeof SUPPORT_CHANNELS[number]

export interface SupportRoute {
  name: string
  memberIds: string[]
  replies: Partial<Record<SupportLanguage, string>>
}

export const SUPPORT_FIELDS = {
  assistantName: 100,
  companyName: 150,
  legalName: 150,
  description: 1200,
  website: 500,
  clientPortal: 500,
  services: 1500,
  tone: 400,
  escalationInstructions: 1200,
} as const

export type SupportField = keyof typeof SUPPORT_FIELDS

export type SupportProfile = Partial<Record<SupportField, string>> & {
  defaultLanguage?: SupportLanguage
  bisupResolution?: 'close' | 'leave_open'
  routes?: Partial<Record<SupportDepartment, SupportRoute>>
  autoReplyChannels?: SupportChannel[]
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const record = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}

export function cleanSupportProfile(value: unknown): SupportProfile {
  const input = record(value)
  const profile: SupportProfile = {}
  for (const key of Object.keys(SUPPORT_FIELDS) as SupportField[]) {
    const raw = input[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const text = raw.trim().slice(0, SUPPORT_FIELDS[key])
    if (key === 'website' || key === 'clientPortal') {
      try {
        const url = new URL(text)
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue
      } catch {
        continue
      }
    }
    profile[key] = text
  }
  const language = SUPPORT_LANGUAGES.find((lang) => lang === input.defaultLanguage)
  if (language) profile.defaultLanguage = language
  if (input.bisupResolution === 'close' || input.bisupResolution === 'leave_open') profile.bisupResolution = input.bisupResolution
  if (Array.isArray(input.autoReplyChannels)) {
    const channels: unknown[] = input.autoReplyChannels
    profile.autoReplyChannels = SUPPORT_CHANNELS.filter(channel => channels.includes(channel))
  }

  const routes = record(input.routes)
  for (const department of SUPPORT_DEPARTMENTS) {
    const route = record(routes[department])
    const name = typeof route.name === 'string' ? route.name.trim().slice(0, 100) : ''
    const memberIds = Array.isArray(route.memberIds)
      ? [...new Set(route.memberIds.filter((id): id is string => typeof id === 'string' && UUID.test(id)).map(id => id.toLowerCase()))].slice(0, 25)
      : []
    const replies: SupportRoute['replies'] = {}
    for (const lang of SUPPORT_LANGUAGES) {
      const reply = record(route.replies)[lang]
      if (typeof reply === 'string' && reply.trim()) replies[lang] = reply.trim().slice(0, 500)
    }
    if (name || memberIds.length || Object.keys(replies).length) {
      const output = profile.routes ??= {}
      output[department] = { name, memberIds, replies }
    }
  }
  return profile
}
