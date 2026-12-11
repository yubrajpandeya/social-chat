import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWhmcsConfig, lookupWhmcsCustomer } from './whmcs';

const config = {
  endpoint: new URL('https://whmcs.example.test/includes/api.php'),
  identifier: 'test-id',
  secret: 'test-secret',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('WHMCS customer lookup', () => {
  it('resolves credentials only for the configured workspace', () => {
    vi.stubEnv('WHMCS_WORKSPACE_ID', 'workspace-a');
    vi.stubEnv('WHMCS_API_IDENTIFIER', 'identifier');
    vi.stubEnv('WHMCS_API_SECRET', 'secret');
    vi.stubEnv('WHMCS_BASE_URL', 'https://whmcs.example.test/clientarea/');
    expect(getWhmcsConfig('workspace-b')).toBeNull();
    expect(getWhmcsConfig('workspace-a')?.endpoint.href).toBe(
      'https://whmcs.example.test/clientarea/includes/api.php'
    );
  });

  it('omits provider credentials, private fields and any rows owned by another client', async () => {
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_url, options) => {
        const body = options?.body as URLSearchParams;
        expect(options?.redirect).toBe('error');
        const response = {
          GetClientsDetails: {
            client: {
              id: 12,
              email: 'ada@example.test',
              fullname: 'Ada Example',
              status: 'Active',
            },
          },
          GetClientsProducts: {
            products: {
              product: [
                {
                  id: 1,
                  clientid: 12,
                  name: 'Hosting',
                  status: 'Active',
                  password: 'private-password',
                },
                { id: 2, clientid: 13, name: 'Other customer' },
              ],
            },
          },
          GetClientsDomains: { domains: { domain: [] } },
          GetInvoices: {
            invoices: {
              invoice: [{ id: 45, userid: 12, total: '30.00', status: 'Paid' }],
            },
          },
        }[body.get('action') ?? ''];
        return Response.json({ result: 'success', ...response });
      });
    const result = await lookupWhmcsCustomer(config, 'ada@example.test');
    expect(result?.services).toEqual([
      { id: '1', name: 'Hosting', status: 'Active', domain: '', renewal: '' },
    ]);
    expect(result?.invoices[0]).toMatchObject({
      id: '45',
      status: 'Paid',
      total: '30.00',
    });
    expect(JSON.stringify(result)).not.toContain('private-password');
    expect(mock).toHaveBeenCalledTimes(4);
  });

  it('fetches no account records after an inexact email match', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        result: 'success',
        client: { id: 12, email: 'other@example.test' },
      })
    );
    expect(await lookupWhmcsCustomer(config, 'ada@example.test')).toBeNull();
    expect(mock).toHaveBeenCalledTimes(1);
  });
});
