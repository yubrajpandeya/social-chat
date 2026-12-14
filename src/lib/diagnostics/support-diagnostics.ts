import { checkRateLimit } from '@/lib/rate-limit'
import type { BisupLanguage } from '@/lib/ai/bisup-language'
import { inspectPublicWebsite, lookupPublicDns, type DnsType, type WebsiteReport } from './public-website'

const active = new Map<string, number>()
let running = 0

export class DiagnosticBusy extends Error {}

async function runBounded<T>(accountId: string, requesterId: string, run: () => Promise<T>): Promise<T> {
  const inWorkspace = active.get(accountId) ?? 0
  if (running >= 8 || inWorkspace >= 2 ||
      !checkRateLimit(`diagnostics:workspace:${accountId}`, { limit: 20, windowMs: 60_000 }).success ||
      !checkRateLimit(`diagnostics:requester:${accountId}:${requesterId}`, { limit: 5, windowMs: 60_000 }).success) {
    throw new DiagnosticBusy('Diagnostics are busy. Try again in a minute.')
  }
  running++
  active.set(accountId, inWorkspace + 1)
  try {
    return await run()
  } finally {
    running--
    const remaining = (active.get(accountId) ?? 1) - 1
    if (remaining) active.set(accountId, remaining)
    else active.delete(accountId)
  }
}

export const websiteDiagnostic = (accountId: string, requesterId: string, host: string) =>
  runBounded(accountId, requesterId, () => inspectPublicWebsite(host))

export const dnsDiagnostic = (accountId: string, requesterId: string, host: string, type: DnsType) =>
  runBounded(accountId, requesterId, () => lookupPublicDns(host, type))

const wording = {
  en: { observed: 'Website check', noHttp: 'No HTTP response', different: 'The DNS resolvers returned different results.', valid: 'The TLS certificate passed validation.', follow: 'Our support team can investigate further.' },
  ne: { observed: 'वेबसाइट जाँच', noHttp: 'HTTP प्रतिक्रिया प्राप्त भएन', different: 'DNS रिजल्भरका नतिजा फरक छन्।', valid: 'TLS प्रमाणपत्र मान्य छ।', follow: 'हाम्रो सहायता टोलीले थप जाँच गर्न सक्छ।' },
  'roman-ne': { observed: 'Website check', noHttp: 'HTTP response aayena', different: 'DNS resolver haruko natija farak chha.', valid: 'TLS certificate valid chha.', follow: 'Hamro support team le thap janch garna sakchha.' },
  mixed: { observed: 'Website check', noHttp: 'HTTP response aayena', different: 'DNS resolvers ko results farak chhan.', valid: 'TLS certificate valid chha.', follow: 'Hamro support team can investigate further.' },
}

export function websiteSummary(report: WebsiteReport, language: BisupLanguage = 'en') {
  const copy = wording[language]
  const last = report.http.hops.at(-1)
  const detail = last ? `HTTP ${last.status}${report.http.error ? ` (${report.http.error})` : ''}`
    : `${copy.noHttp}${report.http.error ? ` (${report.http.error})` : ''}`
  return [`${copy.observed} · ${report.hostname} · ${detail}.`,
    last?.certificate ? copy.valid : null, report.dns.disagreement ? copy.different : null,
    !last || last.status >= 400 || report.http.error ? copy.follow : null].filter(Boolean).join(' ')
}
