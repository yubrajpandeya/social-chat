import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { isTelegramToken, telegramRequest } from '@/lib/channels/telegram';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`channel-config:${userId}`, {
      limit: 8,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!name || name.length > 100 || !isTelegramToken(token)) {
      return NextResponse.json(
        { error: 'Enter a channel name and a valid BotFather token.' },
        { status: 400 }
      );
    }
    const publicUrl = URL.parse(process.env.BISUP_PUBLIC_URL ?? '');
    if (
      !publicUrl ||
      publicUrl.protocol !== 'https:' ||
      publicUrl.username ||
      publicUrl.password
    ) {
      return NextResponse.json(
        { error: 'Configure BISUP_PUBLIC_URL with the public HTTPS app URL.' },
        { status: 503 }
      );
    }

    let bot: { id: number; is_bot: boolean };
    try {
      bot = await telegramRequest(token, 'getMe');
    } catch {
      return NextResponse.json(
        { error: 'Telegram could not verify the bot token.' },
        { status: 502 }
      );
    }
    if (!bot.is_bot || !Number.isSafeInteger(bot.id) || bot.id < 1) {
      return NextResponse.json(
        { error: 'Telegram did not return a valid bot.' },
        { status: 502 }
      );
    }

    const db = supabaseAdmin();
    const botId = String(bot.id);
    const { error: reserveError } = await db.from('channels').upsert(
      {
        account_id: accountId,
        kind: 'telegram',
        external_id: botId,
        name,
      },
      { onConflict: 'account_id,kind,external_id', ignoreDuplicates: true }
    );
    if (reserveError?.code === '23505') {
      return NextResponse.json(
        {
          error: 'This Telegram bot is already connected to another workspace.',
        },
        { status: 409 }
      );
    }
    if (reserveError) return toErrorResponse(reserveError);
    const { data: channel, error: channelError } = await db
      .from('channels')
      .select('id')
      .eq('account_id', accountId)
      .eq('kind', 'telegram')
      .eq('external_id', botId)
      .single();
    if (channelError || !channel) return toErrorResponse(channelError);

    const encryptedToken = encrypt(token);
    const { error: createError } = await db.from('channel_credentials').upsert(
      {
        channel_id: channel.id,
        access_token: encryptedToken,
        webhook_secret: encrypt(randomBytes(32).toString('base64url')),
      },
      { onConflict: 'channel_id', ignoreDuplicates: true }
    );
    if (createError) return toErrorResponse(createError);
    const { data: secret, error: secretError } = await db
      .from('channel_credentials')
      .select('webhook_secret')
      .eq('channel_id', channel.id)
      .single();
    if (secretError || !secret?.webhook_secret) return toErrorResponse(secretError);
    const url = new URL(
      `/api/channels/telegram/webhook/${channel.id}`,
      publicUrl.origin
    );
    try {
      await telegramRequest(token, 'setWebhook', {
        url: url.href,
        secret_token: decrypt(secret.webhook_secret),
        allowed_updates: ['message'],
      });
    } catch {
      return NextResponse.json(
        {
          error:
            'Telegram could not register the webhook. Check the public URL and retry.',
        },
        { status: 502 }
      );
    }

    const { error: credentialError } = await db
      .from('channel_credentials')
      .update({ access_token: encryptedToken })
      .eq('channel_id', channel.id);
    if (credentialError) return toErrorResponse(credentialError);
    const { error } = await db
      .from('channels')
      .update({ name, connected: true })
      .eq('id', channel.id)
      .eq('account_id', accountId);
    if (error) return toErrorResponse(error);
    return NextResponse.json({ connected: true, id: channel.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
