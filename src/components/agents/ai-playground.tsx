'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Bot, RotateCcw, Send, Loader2, UserCircle2, ArrowRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { SUPPORT_LANGUAGES, type SupportDepartment } from '@/lib/ai/support-profile';
import type { AiUsage } from '@/lib/ai/types';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  /** assistant-only: the agent signalled a human handoff on this turn. */
  handoff?: boolean;
  simulation?: { available: boolean; department: SupportDepartment; target: string | null } | null;
  latencyMs?: number;
  usage?: AiUsage | null;
  knowledgeCount?: number;
}

interface ModelDetails {
  name: string;
  provider: string;
  maxOutputTokens: number;
  thinkingDisabled: boolean;
  contextMessages: number;
}

export function AiPlayground({ onGoToSetup }: { onGoToSetup?: () => void }) {
  const t = useTranslations('Agents.playground');
  const supportT = useTranslations('Settings.supportProfile');
  const { accountRole } = useAuth();
  const admin = Boolean(accountRole && canEditSettings(accountRole));
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [language, setLanguage] = useState('');
  const [useKnowledge, setUseKnowledge] = useState(true);
  const [includePreview, setIncludePreview] = useState(false);
  const [promptPreview, setPromptPreview] = useState('');
  const [model, setModel] = useState<ModelDetails | null>(null);
  const [error, setError] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const transferred = turns.at(-1)?.simulation?.available === true;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [turns, sending]);

  const send = async () => {
    const text = input.trim();
    if (!text || sending || transferred) return;

    const next: Turn[] = [...turns, { role: 'user', content: text }];
    setTurns(next);
    setInput('');
    setSending(true);
    setError('');
    setPromptPreview('');
    try {
      const res = await fetch('/api/ai/playground', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Send only role+content — the server ignores anything else.
        body: JSON.stringify({
          messages: next.map((t) => ({ role: t.role, content: t.content })),
          language, use_knowledge: useKnowledge, preview: admin && includePreview,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.code === 'ai_not_configured' ? t('notConfigured') : data.error ?? t('noReply'));
        // Roll the unsent user turn back so the transcript stays clean.
        setTurns(turns);
        setInput(text);
        return;
      }
      setTurns([
        ...next,
        {
          role: 'assistant',
          content:
            typeof data.reply === 'string' && data.reply.trim()
              ? data.reply
              : '',
          handoff: Boolean(data.handoff),
          simulation: data.simulation,
          latencyMs: data.latencyMs,
          usage: data.usage,
          knowledgeCount: data.knowledgeCount,
        },
      ]);
      setModel(data.model ?? null);
      setPromptPreview(admin && typeof data.promptPreview === 'string' ? data.promptPreview : '');
    } catch {
      setError(t('unreachable'));
      setTurns(turns);
      setInput(text);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="flex h-[60vh] min-h-[420px] flex-col rounded-xl border border-border bg-card">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-primary" />
          <span className="text-sm font-medium text-foreground">{t('title')}</span>
          <span className="text-xs text-muted-foreground">
            {t('subtitle')}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => { setTurns([]); setInput(''); setError(''); setPromptPreview(''); }}
          disabled={(!turns.length && !input && !error) || sending}
          className="text-muted-foreground"
        >
          <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> {t('reset')}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 text-xs">
        <label className="flex items-center gap-2">
          {t('testLanguage')}
          <select className="rounded border bg-background px-2 py-1" value={language} disabled={sending}
            onChange={event => setLanguage(event.target.value)}>
            <option value="">{t('automatic')}</option>
            {SUPPORT_LANGUAGES.map(lang => <option key={lang} value={lang}>{supportT(lang)}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={useKnowledge} disabled={sending} onChange={event => setUseKnowledge(event.target.checked)} />
          {t('useKnowledge')}
        </label>
        {admin && <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={includePreview} disabled={sending} onChange={event => {
            setIncludePreview(event.target.checked);
            if (!event.target.checked) setPromptPreview('');
          }} />
          {t('previewPrompt')}
        </label>}
        {model && <p className="w-full text-muted-foreground">{t('modelDetails', {
          name: model.name, provider: model.provider, tokens: model.maxOutputTokens, context: model.contextMessages,
        })}{model.thinkingDisabled && ` · ${t('thinkingOff')}`}</p>}
      </div>

      {/* Transcript */}
      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto p-4">
        {turns.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center text-sm text-muted-foreground">
            <Bot className="mb-2 h-8 w-8 text-muted-foreground/60" />
            <p>{t('emptyTitle')}</p>
            <p className="mt-1 text-xs">
              {t('emptyDesc')}
            </p>
            {onGoToSetup && (
              <Button
                variant="link"
                size="sm"
                onClick={onGoToSetup}
                className="mt-1 h-auto p-0 text-xs"
              >
                {t('goToSetup')} <ArrowRight className="ml-1 h-3 w-3" />
              </Button>
            )}
          </div>
        )}

        {turns.map((turn, i) => (
          <div
            key={i}
            className={cn(
              'flex gap-2',
              turn.role === 'user' ? 'justify-end' : 'justify-start',
            )}
          >
            {turn.role === 'assistant' && (
              <Bot className="mt-1 h-5 w-5 shrink-0 text-primary" />
            )}
            <div
              className={cn(
                'max-w-[80%] rounded-2xl px-3.5 py-2 text-sm',
                turn.role === 'user'
                  ? 'rounded-br-sm bg-primary text-primary-foreground'
                  : 'rounded-bl-sm bg-muted text-foreground',
              )}
            >
              {turn.content && <p className="whitespace-pre-wrap">{turn.content}</p>}
              {turn.role === 'assistant' && turn.handoff && (
                <p
                  className={cn(
                    'flex items-center gap-1 text-xs text-amber-500',
                    turn.content && 'mt-1.5 border-t border-border/50 pt-1.5',
                  )}
                >
                  <UserCircle2 className="h-3.5 w-3.5" />
                  {turn.simulation?.available === false ? t('handoffUnavailable') : turn.simulation?.target
                    ? t('handoffTarget', { target: turn.simulation.target }) : t('handoff')}
                </p>
              )}
              {turn.latencyMs !== undefined && <p className="mt-1.5 text-xs text-muted-foreground">
                {t('latency', { ms: turn.latencyMs })} · {t('knowledgeCount', { count: turn.knowledgeCount ?? 0 })}
                {turn.usage && ` · ${t('usage', { input: turn.usage.promptTokens, output: turn.usage.completionTokens })}`}
              </p>}
            </div>
            {turn.role === 'user' && (
              <UserCircle2 className="mt-1 h-5 w-5 shrink-0 text-muted-foreground" />
            )}
          </div>
        ))}

        {sending && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Bot className="h-5 w-5 text-primary" />
            <Loader2 className="h-4 w-4 animate-spin" /> {t('thinking')}
          </div>
        )}
        {admin && promptPreview && <details className="rounded-md border p-3 text-xs">
          <summary className="cursor-pointer">{t('previewPrompt')}</summary>
          <pre className="mt-2 whitespace-pre-wrap break-words">{promptPreview}</pre>
        </details>}
      </div>

      {error && <p role="alert" className="border-t px-4 py-2 text-sm text-destructive">{error}</p>}

      {/* Composer */}
      <div className="flex items-end gap-2 border-t border-border p-3">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={transferred ? t('transferComplete') : t('placeholder')}
          disabled={transferred}
          rows={1}
          className="flex-1 resize-none rounded-xl border border-border bg-muted px-4 py-2.5 text-sm text-foreground placeholder-muted-foreground outline-none focus:border-primary/50"
        />
        <Button
          size="sm"
          onClick={send}
          disabled={!input.trim() || sending || transferred}
          className="h-9 w-9 shrink-0 p-0"
        >
          {sending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
        </Button>
      </div>
    </div>
  );
}
