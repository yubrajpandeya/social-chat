type RecordData = Record<string, unknown>;

interface WhmcsConfig {
  endpoint: URL;
  identifier: string;
  secret: string;
}

export function getWhmcsConfig(accountId: string): WhmcsConfig | null {
  const {
    WHMCS_WORKSPACE_ID,
    WHMCS_API_IDENTIFIER,
    WHMCS_API_SECRET,
    WHMCS_BASE_URL,
  } = process.env;
  if (
    accountId !== WHMCS_WORKSPACE_ID ||
    !WHMCS_API_IDENTIFIER ||
    !WHMCS_API_SECRET
  )
    return null;
  const url = URL.parse(WHMCS_BASE_URL || 'https://my.bisup.com');
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const endpoint = new URL(
    `${url.pathname.replace(/\/+$/, '')}/includes/api.php`,
    url.origin
  );
  return {
    endpoint,
    identifier: WHMCS_API_IDENTIFIER,
    secret: WHMCS_API_SECRET,
  };
}

async function requestWhmcs(
  config: WhmcsConfig,
  action:
    | 'GetClientsDetails'
    | 'GetClientsProducts'
    | 'GetClientsDomains'
    | 'GetInvoices',
  parameters: Record<string, string>
): Promise<RecordData> {
  const response = await fetch(config.endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      ...parameters,
      action,
      username: config.identifier,
      password: config.secret,
      responsetype: 'json',
    }),
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error('WHMCS returned an HTTP error.');
  const result = await response.json();
  if (!result || typeof result !== 'object')
    throw new Error('WHMCS returned an invalid response.');
  return result as RecordData;
}

function asRecord(value: unknown): RecordData {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordData)
    : {};
}

function stringField(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).slice(0, 300)
    : '';
}

function ownedRows(
  response: RecordData,
  object: string,
  key: string,
  owner: string,
  clientId: string
): RecordData[] {
  const rows = asRecord(response[object])[key];
  if (!Array.isArray(rows)) return [];
  return rows
    .map(asRecord)
    .filter((row) => stringField(row[owner]) === clientId)
    .slice(0, 10);
}

export async function lookupWhmcsCustomer(config: WhmcsConfig, email: string) {
  const result = await requestWhmcs(config, 'GetClientsDetails', { email });
  if (result.result !== 'success') {
    if (
      typeof result.message === 'string' &&
      /^client not found\.?$/i.test(result.message)
    )
      return null;
    throw new Error('WHMCS lookup failed.');
  }
  const client = asRecord(result.client);
  const clientId = stringField(client.id || client.client_id);
  if (
    !/^[1-9]\d*$/.test(clientId) ||
    stringField(client.email).toLowerCase() !== email.toLowerCase()
  )
    return null;

  const [products, domains, invoices] = await Promise.all([
    requestWhmcs(config, 'GetClientsProducts', {
      clientid: clientId,
      limitnum: '10',
    }),
    requestWhmcs(config, 'GetClientsDomains', {
      clientid: clientId,
      limitnum: '10',
    }),
    requestWhmcs(config, 'GetInvoices', {
      userid: clientId,
      limitnum: '10',
      orderby: 'id',
      order: 'desc',
    }),
  ]);
  if ([products, domains, invoices].some((item) => item.result !== 'success'))
    throw new Error('WHMCS records are unavailable.');
  return {
    id: clientId,
    name:
      stringField(client.fullname) ||
      [client.firstname, client.lastname]
        .map(stringField)
        .filter(Boolean)
        .join(' '),
    status: stringField(client.status),
    services: ownedRows(
      products,
      'products',
      'product',
      'clientid',
      clientId
    ).map((row) => ({
      id: stringField(row.id),
      name: stringField(row.name),
      domain: stringField(row.domain),
      status: stringField(row.status),
      renewal: stringField(row.nextduedate),
    })),
    domains: ownedRows(domains, 'domains', 'domain', 'userid', clientId).map(
      (row) => ({
        id: stringField(row.id),
        name: stringField(row.domainname),
        status: stringField(row.status),
        renewal: stringField(row.expirydate),
      })
    ),
    invoices: ownedRows(
      invoices,
      'invoices',
      'invoice',
      'userid',
      clientId
    ).map((row) => ({
      id: stringField(row.id),
      status: stringField(row.status),
      due: stringField(row.duedate),
      total: stringField(row.total),
      currency: stringField(client.currency_code),
    })),
  };
}

export type WhmcsCustomer = NonNullable<
  Awaited<ReturnType<typeof lookupWhmcsCustomer>>
>;
