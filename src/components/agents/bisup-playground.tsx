'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const samples = {
  automatic: ['My website is down.', 'It’s a WordPress site. What did I say the problem was?'],
  english: ['I need hosting for a WordPress site.', 'Can I migrate my existing website?'],
  nepali: ['मलाई होस्टिङ चाहिएको छ।', 'मेरो साइट WordPress मा बनेको छ।'],
  roman: ['ma lai hosting chayo', 'wordpress website ho'],
  mixed: ['mero WordPress site is down, can you help?', 'DNS change gareko thiyo'],
};
const languageLabels = { automatic: 'Automatic', english: 'English', nepali: 'Nepali Unicode', roman: 'Roman Nepali', mixed: 'Mixed Nepali and English' };
const languageCodes = { automatic: null, english: 'en', nepali: 'ne', roman: 'roman-ne', mixed: 'mixed' };
type Turn = { message: string; reply: string | null; latencyMs: number; status: string; sources: { title: string; url?: string }[]; reviewToken?: string };

export function BisupPlayground() {
  const [session, setSession] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [message, setMessage] = useState('');
  const [language, setLanguage] = useState<keyof typeof samples>('automatic');
  const [error, setError] = useState('');
  const [diagnostics, setDiagnostics] = useState('');
  const [busy, setBusy] = useState(false);
  const [simulation, setSimulation] = useState<'unverified' | 'pending' | 'verified' | 'preview' | 'created'>('unverified');
  const last = turns.at(-1);
  const ended = last && last.status !== 'open';

  async function run(operation?: 'health' | 'handoff') {
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/ai/bisup/playground', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(operation ? { operation } : { message: message.trim(), session, expectedLanguage: languageCodes[language] }) });
      const data = await res.json();
      if (!res.ok) {
        if (!operation && res.status >= 500) {
          setSession(null);
          setTurns(current => current.map((turn, index) => index === current.length - 1 ? { ...turn, status: 'interrupted' } : turn));
        }
        if (operation) setDiagnostics('');
        throw new Error(data.error ?? 'Bisup Support request failed.');
      }
      if (operation === 'health') setDiagnostics('API reachable');
      else if (operation === 'handoff') setDiagnostics(data.handoff
        ? `Simulation · An eligible agent from ${data.target} would receive the chat.`
        : `Simulation · ${data.target} has no eligible agent.`);
      else {
        setTurns(current => [...current, { message: message.trim(), reply: data.reply, status: data.status, latencyMs: data.latencyMs,
          sources: data.sources, reviewToken: data.reviewToken }]);
        setSession(data.session);
        setMessage('');
      }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Bisup Support is unavailable.');
    } finally {
      setBusy(false);
    }
  }

  async function review(passed: boolean) {
    if (!last?.reviewToken) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/ai/bisup/playground', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'review', reviewToken: last.reviewToken, passed }) });
      if (!res.ok) throw new Error('Could not save the language review.');
      setTurns(current => current.map(turn => turn === last ? { ...turn, reviewToken: undefined } : turn));
      setDiagnostics('Language review saved.');
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not save the language review.');
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setTurns([]);
    setMessage('');
    setSession(null);
    setError('');
  }

  return <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_19rem]">
    <section aria-label="Bisup Support test conversation" className="min-w-0 space-y-4 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Bisup Support playground</h2>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={reset} disabled={busy}>New conversation</Button>
          <Button size="sm" variant="ghost" onClick={reset} disabled={busy || !turns.length}>Clear</Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="bisup-language" className="text-sm">Language test</label>
        <select id="bisup-language" className="rounded-md border bg-background p-2 text-sm" value={language}
          onChange={event => setLanguage(event.target.value as keyof typeof samples)}>
          {Object.entries(languageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <Button variant="outline" size="sm" disabled={busy || ended} onClick={() => setMessage(samples[language][0])}>Insert sample</Button>
        <Button variant="ghost" size="sm" disabled={busy || ended || !turns.length} onClick={() => setMessage(samples[language][1])}>Test memory</Button>
      </div>
      <div className="max-h-[32rem] min-h-40 space-y-3 overflow-auto rounded-md bg-muted/30 p-3" role="log">
        {!turns.length && <p className="text-sm text-muted-foreground">Send a sample or enter a public hosting question.</p>}
        {turns.map((turn, index) => <article key={index} className="space-y-2">
          <p className="ml-auto w-fit max-w-[88%] rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground">{turn.message}</p>
          <div className="max-w-[92%] space-y-2 rounded-md border bg-card px-3 py-2 text-sm">
            {turn.reply && <p className="whitespace-pre-wrap">{turn.reply}</p>}
            <p className="text-xs text-muted-foreground">{turn.status} · {turn.latencyMs} ms</p>
            {!!turn.sources.length && <details className="text-xs">
              <summary className="cursor-pointer">Sources ({turn.sources.length})</summary>
              <ul className="mt-1 space-y-1">
                {turn.sources.map((source, pos) => <li key={pos}>{source.url
                  ? <a href={source.url} target="_blank" rel="noreferrer" className="underline">{source.title}</a> : source.title}</li>)}
              </ul>
            </details>}
          </div>
        </article>)}
      </div>
      {last?.reviewToken && <div className="flex flex-wrap items-center gap-2" aria-label="Review response language">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void review(true)}>Language is accurate</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void review(false)}>Language needs correction</Button>
      </div>}
      <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void run(); }}>
        <Input value={message} onChange={event => setMessage(event.target.value)} aria-label="Test message" maxLength={2048}
          placeholder={ended ? 'Start a new conversation to continue' : 'Enter a test message'} disabled={busy || ended} />
        <Button disabled={busy || ended || !message.trim()}>Send</Button>
      </form>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </section>
    <aside className="space-y-4">
      <section className="space-y-3 rounded-lg border bg-card p-4">
        <h2 className="font-semibold">Integration diagnostics</h2>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run('health')}>Check API</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run('handoff')}>Simulate handoff</Button>
        </div>
        {diagnostics && <p role="status" className="text-sm text-muted-foreground">{diagnostics}</p>}
      </section>
      <section className="space-y-3 rounded-lg border bg-card p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold">WHMCS simulation</h2>
          <Button variant="ghost" size="sm" onClick={() => setSimulation('unverified')}>Reset</Button>
        </div>
        <p className="text-sm">Mock client · Demo Hosting · {simulation}</p>
        {simulation === 'unverified' && <Button size="sm" variant="outline" onClick={() => setSimulation('pending')}>Request verification</Button>}
        {simulation === 'pending' && <Button size="sm" variant="outline" onClick={() => setSimulation('verified')}>Simulate portal confirmation</Button>}
        {simulation === 'verified' && <><p className="text-sm text-muted-foreground">Active shared hosting · one unpaid invoice</p>
          <Button size="sm" variant="outline" onClick={() => setSimulation('preview')}>Preview ticket</Button></>}
        {simulation === 'preview' && <><p className="text-sm">Website returns 503 · Technical support · Demo Hosting</p>
          <Button size="sm" onClick={() => setSimulation('created')}>Confirm mock ticket</Button></>}
        {simulation === 'created' && <p role="status" className="text-sm">Mock ticket #DEMO-503 created.</p>}
      </section>
    </aside>
  </div>;
}
