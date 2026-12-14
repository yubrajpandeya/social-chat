export const gatewayReadScopes = {
  services: ['services:provisioning:read'],
  domains: ['domains:nameservers:read', 'domains:lock:read'],
  invoices: ['credits:read', 'transactions:read'],
} as const

export const extraGatewayReadScopes: readonly string[] = Object.values(gatewayReadScopes).flat()
