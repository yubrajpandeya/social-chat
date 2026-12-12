export type BisupLanguage = 'en' | 'ne' | 'roman-ne' | 'mixed'

export function bisupLanguage(message: string, previous: BisupLanguage = 'en'): BisupLanguage {
  if (/^[\s\p{P}\p{S}]*(hi|hey|hello|ok|okay|huss|huncha|k xa|हुन्छ|ठीक छ)[\s\p{P}\p{S}]*$/iu.test(message)) return previous
  const roman = /\b(hajur|malai|ma lai|mero|hamro|chayo|chahiyo|chaiyo|garna|garnu|chha|xa|chaina|chalena|sanga|kati|paryo|bhayo|kahile|herna|dinus|dekhau|ko lagi|tirna|gareko)\b/i.test(message)
  const devanagari = /[\u0900-\u097f]/u.test(message)
  const english = /\b(i need|i want|can you|could you|please|how do|how much|what is|where is|my account|the issue|is it)\b/i.test(message)
  if ((roman || devanagari) && english) return 'mixed'
  if (devanagari) return 'ne'
  if (roman) return 'roman-ne'
  if (english || /\b(my|our|when|what|check|want|need|show|help)\b/i.test(message)) return 'en'
  return previous
}

export const LOCAL_SUPPORT_COPY = {
  en: {
    verify: 'Sign in to your Bisup account and verify this chat using this secure link. It expires in 10 minutes.',
    unavailable: 'Our support team can help with this account request. Please wait for a team member.',
    secret: 'Please keep PINs, passwords and login codes in the Bisup client area.',
    noRecords: 'I couldn’t find a matching record in your verified account.',
    ticketFormat: 'To prepare a ticket, send /ticket technical | issue summary | description | service ID (optional). Departments: technical, billing, sales, general.',
    replyFormat: 'To prepare a ticket reply, send /ticket-reply ticket ID | reply.',
    confirm: 'Review the preview below. To submit it, copy and send',
    ticketCreated: 'Your support ticket was created.',
    ticketReplied: 'Your reply was added to the support ticket.',
    ticketUnavailable: 'This ticket request is unavailable. Please ask our support team to check it.',
    summary: 'Account status', services: 'Services', domains: 'Domains', invoices: 'Invoices', tickets: 'Support tickets',
    renews: 'Renews', expires: 'Expires', due: 'Due', overdue: 'Overdue',
  },
  ne: {
    verify: 'यो सुरक्षित लिङ्कबाट आफ्नो Bisup खातामा लगइन गरेर च्याट प्रमाणित गर्नुहोस्। लिङ्क १० मिनेटसम्म मान्य छ।',
    unavailable: 'यो खातासम्बन्धी अनुरोधमा हाम्रो सहायता टोलीले सहयोग गर्नेछ। कृपया केही समय पर्खनुहोस्।',
    secret: 'कृपया PIN, पासवर्ड र लगइन कोड Bisup ग्राहक पोर्टलमा मात्र प्रयोग गर्नुहोस्।',
    noRecords: 'तपाईंको प्रमाणित खातामा मिल्दो विवरण भेटिएन।',
    ticketFormat: 'टिकट तयार गर्न /ticket technical | समस्याको शीर्षक | विवरण | सेवा ID (वैकल्पिक) पठाउनुहोस्। विभाग: technical, billing, sales, general।',
    replyFormat: 'टिकटको जवाफ तयार गर्न /ticket-reply टिकट ID | जवाफ पठाउनुहोस्।',
    confirm: 'तलको विवरण हेर्नुहोस्। बुझाउन यो सन्देश कपी गरेर पठाउनुहोस्',
    ticketCreated: 'तपाईंको सहायता टिकट दर्ता भयो।',
    ticketReplied: 'तपाईंको जवाफ टिकटमा थपियो।',
    ticketUnavailable: 'यो टिकट अनुरोध अहिले उपलब्ध छैन। कृपया हाम्रो सहायता टोलीलाई जाँच गर्न भन्नुहोस्।',
    summary: 'खाताको स्थिति', services: 'सेवाहरू', domains: 'डोमेनहरू', invoices: 'बिलहरू', tickets: 'सहायता टिकटहरू',
    renews: 'नवीकरण', expires: 'म्याद सकिने मिति', due: 'तिर्ने मिति', overdue: 'तिर्ने मिति नाघेको',
  },
  'roman-ne': {
    verify: 'Hajur, yo secure link bata Bisup account ma login garera yo chat verify garnuhos. Link 10 minute samma matrai chalchha.',
    unavailable: 'Yo account ko request ma hamro support team le sahayog garchha. Ekchhin parkhinus hai.',
    secret: 'Hajur, PIN, password ra login code Bisup client area mai matrai prayog garnuhos.',
    noRecords: 'Hajurko verified account ma milne record bhetiyena.',
    ticketFormat: 'Ticket tayar garna /ticket technical | samasya ko shirshak | bibaran | service ID (optional) pathaidinus. Department: technical, billing, sales, general.',
    replyFormat: 'Ticket ma reply tayar garna /ticket-reply ticket ID | reply pathaidinus.',
    confirm: 'Tala ko bibaran hernus. Submit garna yo message copy garera pathaidinus',
    ticketCreated: 'Hajurko support ticket darta bhayo.',
    ticketReplied: 'Hajurko reply support ticket ma thapiyo.',
    ticketUnavailable: 'Yo ticket request ahile upalabdha chhaina. Hamro support team lai check garna bhannus hai.',
    summary: 'Account ko status', services: 'Services', domains: 'Domains', invoices: 'Invoices', tickets: 'Support tickets',
    renews: 'Renewal', expires: 'Expiry', due: 'Due date', overdue: 'Due date katyo',
  },
  mixed: {
    verify: 'Please sign in to your Bisup account. Yo secure link bata chat verify garnuhos. The link expires in 10 minutes.',
    unavailable: 'Yo account request hamro support team le check garchha. Please wait for a team member.',
    secret: 'Please keep your PIN, password and login codes in the Bisup client area only.',
    noRecords: 'Hajurko verified account ma matching record bhetiyena.',
    ticketFormat: 'To prepare a ticket, /ticket technical | issue summary | description | service ID (optional) pathaidinus. Departments: technical, billing, sales, general.',
    replyFormat: 'To prepare a ticket reply, /ticket-reply ticket ID | reply pathaidinus.',
    confirm: 'Preview hernus. If everything looks right, copy and send',
    ticketCreated: 'Your support ticket is open. Ticket number',
    ticketReplied: 'Your reply was added to ticket',
    ticketUnavailable: 'Yo ticket request unavailable chha. Please ask our support team to check.',
    summary: 'Account status', services: 'Services', domains: 'Domains', invoices: 'Invoices', tickets: 'Support tickets',
    renews: 'Renewal', expires: 'Expiry', due: 'Due date', overdue: 'Overdue',
  },
} as const

export function supportCopy(language: BisupLanguage) {
  return LOCAL_SUPPORT_COPY[language]
}
