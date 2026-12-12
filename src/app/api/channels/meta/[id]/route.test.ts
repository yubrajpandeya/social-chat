import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { DELETE, GET, PATCH } from './route';

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: vi.fn(),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: vi.fn() }));

const id = '17a42812-dede-412f-8af1-313219b8bed5';
const accountId = '9b50d60d-ec27-4ee8-8a49-7c7e4efa2969';
const context = { params: Promise.resolve({ id }) };
const url = `https://chat.example.test/api/channels/meta/${id}`;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Meta channel management authorization', () => {
  it('checks workspace administrator authorization before using the service-role client', async () => {
    vi.mocked(requireRole).mockRejectedValue(new ForbiddenError());
    expect((await GET(new Request(url), context)).status).toBe(403);
    expect(
      (
        await PATCH(
          new Request(url, { method: 'PATCH', body: '{"action":"pause"}' }),
          context
        )
      ).status
    ).toBe(403);
    expect(
      (
        await DELETE(
          new Request(url, {
            method: 'DELETE',
            body: '{"confirmation":"Support"}',
          }),
          context
        )
      ).status
    ).toBe(403);
    expect(requireRole).toHaveBeenCalledWith('admin');
    expect(supabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns a scoped 404 for a channel outside the selected workspace', async () => {
    vi.mocked(requireRole).mockResolvedValue({
      accountId,
      userId: 'admin',
    } as Awaited<ReturnType<typeof requireRole>>);
    const query = {
      select: () => query,
      in: () => query,
      eq: vi.fn(() => query),
      maybeSingle: async () => ({ data: null, error: null }),
    };
    vi.mocked(supabaseAdmin).mockReturnValue({
      from: () => query,
    } as unknown as ReturnType<typeof supabaseAdmin>);
    expect((await GET(new Request(url), context)).status).toBe(404);
    expect(query.eq).toHaveBeenCalledWith('id', id);
    expect(query.eq).toHaveBeenCalledWith('account_id', accountId);
  });
});
