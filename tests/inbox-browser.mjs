import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { chromium } from 'playwright'

const require = createRequire(import.meta.url)
const userId = '10000000-0000-4000-8000-000000000001'
const accountId = '10000000-0000-4000-8000-000000000002'
const conversationId = '10000000-0000-4000-8000-000000000003'
const contactId = '10000000-0000-4000-8000-000000000004'
const channelId = '10000000-0000-4000-8000-000000000005'
const now = new Date().toISOString()
const expires = Math.floor(Date.now() / 1000) + 3600
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'test@example.test',
  app_metadata: { provider: 'email' }, user_metadata: {}, created_at: now }
const account = { id: accountId, name: 'Fixture support', default_currency: 'NPR' }
const profile = { id: userId, user_id: userId, full_name: 'Fixture agent', email: user.email, role: 'admin', account_role: 'owner', account_id: accountId, beta_features: [] }
const contact = { id: contactId, account_id: accountId, channel_id: channelId, name: 'Fixture customer', phone: '', contact_tags: [], created_at: now }
const channel = { id: channelId, account_id: accountId, name: 'Fixture channel', kind: 'website_chat', connected: true }
const conversation = { id: conversationId, account_id: accountId, channel_id: channelId, contact_id: contactId, status: 'open',
  unread_count: 0, last_message_at: now, last_inbound_at: now, created_at: now, contact, channel }
const seed = { id: '10000000-0000-4000-8000-000000000006', conversation_id: conversationId, sender_type: 'customer', content_type: 'text',
  content_text: 'Fixture customer asks for help', message_id: 'web:inbound', status: 'read', created_at: now }
const echo = { ...seed, id: '10000000-0000-4000-8000-000000000007', sender_type: 'bot', ai_generated: true,
  content_text: 'This support reply must appear once', message_id: 'messenger:fixture-echo' }
const rows = { profiles: [profile], accounts: [account], contacts: [contact], channels: [channel], conversations: [conversation], messages: [seed] }

const database = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  response.setHeader('Content-Type', 'application/json')
  response.setHeader('Access-Control-Allow-Origin', request.headers.origin || '*')
  response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] || '*')
  if (request.method === 'OPTIONS') return response.end()
  if (url.pathname === '/auth/v1/user') return response.end(JSON.stringify(user))
  if (url.pathname.startsWith('/rest/v1/rpc/')) return response.end('null')
  const table = url.pathname.split('/').at(-1)
  const values = rows[table] ?? []
  response.setHeader('Content-Range', values.length ? `0-${values.length - 1}/${values.length}` : '*/0')
  if (request.method === 'HEAD') return response.end()
  if (request.headers.accept?.includes('pgrst.object')) return response.end(JSON.stringify(values[0] ?? null))
  return response.end(JSON.stringify(values))
})

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

const dbPort = await listen(database)
const reservation = createServer()
const appPort = await listen(reservation)
await new Promise(resolve => reservation.close(resolve))
const address = `http://127.0.0.1:${appPort}`
const nextOptions = {
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${dbPort}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture-anon-key',
    ENCRYPTION_KEY: '20'.repeat(32), META_APP_SECRET: 'fixture-secret', NEXT_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
}
let serverOutput = ''
function startNext(args) {
  const processHandle = spawn(process.execPath, [require.resolve('next/dist/bin/next'), ...args], nextOptions)
  for (const stream of [processHandle.stdout, processHandle.stderr]) {
    stream.on('data', data => { serverOutput = (serverOutput + data).slice(-6000) })
  }
  return processHandle
}

async function until(check, message, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

let browser
let next
try {
  const build = startNext(['build'])
  const [exit] = await once(build, 'exit')
  assert.equal(exit, 0, 'Browser fixture build failed')
  next = startNext(['start', '-H', '127.0.0.1', '-p', String(appPort)])
  await until(async () => {
    try { return (await fetch(address + '/login', { signal: AbortSignal.timeout(1200) })).ok } catch { return false }
  }, 'Next.js did not start', 90_000)
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1360, height: 650 } })
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const token = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: userId, exp: expires, aud: 'authenticated', role: 'authenticated' })}.fixture`
  await page.context().addCookies([{ name: 'sb-127-auth-token', url: address, value: `base64-${encode({
    access_token: token, refresh_token: 'fixture-refresh', expires_at: expires, expires_in: 3600, token_type: 'bearer', user,
  })}` }])
  const services = Array.from({ length: 65 }, (_, index) => ({ id: String(index + 1), name: `Hosting service ${index + 1}`, status: 'Active', renewal: '2027-02-15' }))
  await page.route('**/api/integrations/whmcs/conversations/**', route => route.fulfill({ json: {
    configured: true, available: true, state: 'verified', verifiedAt: now, expiresAt: new Date(expires * 1000).toISOString(),
    clientId: '314', recordScopes: ['services'], customer: route.request().url().endsWith('?details')
      ? { account: null, services, domains: [], invoices: [], tickets: [] } : undefined,
  } }))

  let replayEcho
  await page.routeWebSocket('**/realtime/v1/websocket**', socket => {
    socket.onMessage(raw => {
      const input = JSON.parse(String(raw));
      const isArray = Array.isArray(input)
      const [joinRef, ref, topic, event, payload] = isArray ? input : [null, input.ref, input.topic, input.event, input.payload]
      const send = (name, response) => socket.send(JSON.stringify(isArray
        ? [joinRef, ref, topic, name, response] : { topic, ref, event: name, payload: response }))
      if (event === 'phx_join') {
        const filters = (payload.config?.postgres_changes ?? []).map((filter, index) => ({ ...filter, id: index + 1 }))
        send('phx_reply', { status: 'ok', response: { postgres_changes: filters } })
        const filter = filters.find(value => value.table === 'messages')
        if (filter) replayEcho = (record = echo) => send('postgres_changes', { ids: [filter.id], data: { schema: 'public', table: 'messages', type: 'INSERT',
          commit_timestamp: now, record, old_record: {}, errors: null, columns: [] } })
      } else if (event === 'heartbeat') {
        send('phx_reply', { status: 'ok', response: {} })
      }
    })
  })

  await page.goto(`${address}/inbox?c=${conversationId}`, { timeout: 60_000 })
  await page.getByText(seed.content_text, { exact: true }).first().waitFor({ timeout: 30_000 })
  const sidebar = page.getByRole('complementary', { name: 'Customer information' })
  await sidebar.getByRole('tab', { name: 'Services' }).click()
  await sidebar.getByText(/Hosting service 65/).waitFor({ state: 'attached' })
  const header = page.getByRole('heading', { name: 'Fixture customer' }).first()
  const composer = page.locator('textarea').first()
  const initialHeader = await header.boundingBox()
  const initialComposer = await composer.boundingBox()
  assert(initialHeader && initialComposer, 'Thread header and composer must be visible')
  const scroll = sidebar.locator('[data-slot=scroll-area-viewport]').first()
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
  assert(await scroll.evaluate(el => el.scrollTop) > 0, 'The sidebar must own its vertical scroll')
  assert.equal((await header.boundingBox())?.y, initialHeader.y)
  assert.equal((await composer.boundingBox())?.y, initialComposer.y)
  console.log('PASS desktop sidebar scrolls while the thread header and composer stay in place')

  await until(() => Boolean(replayEcho), 'Realtime did not subscribe to messages')
  replayEcho()
  const bubble = page.getByText(echo.content_text, { exact: true })
  await bubble.waitFor()
  const subsequent = { ...seed, id: '10000000-0000-4000-8000-000000000008', content_text: 'Next message after the replay', message_id: 'web:next' }
  replayEcho()
  replayEcho(subsequent)
  await page.getByText(subsequent.content_text, { exact: true }).waitFor()
  assert.equal(await bubble.count(), 1)
  console.log('PASS duplicate Realtime delivery renders one visible canonical message')

  await page.setViewportSize({ width: 390, height: 740 })
  await sidebar.waitFor({ state: 'hidden' })
  await page.locator('[data-inbox-contact-toggle]').click()
  const drawer = page.getByRole('dialog', { name: 'Customer information' })
  await drawer.getByRole('tab', { name: 'Diagnostics' }).click()
  await drawer.getByRole('textbox', { name: 'Website domain' }).waitFor()
  console.log('PASS the mobile inbox opens the customer drawer and its diagnostics tab')
} catch (error) {
  console.error(serverOutput)
  throw error
} finally {
  await browser?.close()
  next?.kill()
  database.close()
}
