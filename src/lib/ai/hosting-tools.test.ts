import { describe, expect, it } from 'vitest'
import { parseHostingProposal } from './hosting-tools'

describe('hosting tool proposals', () => {
  it('permits a public diagnostic only for a domain supplied by the customer', () => {
    const proposal = '{"tool":"website_status","hostname":"example.com"}'
    expect(parseHostingProposal(proposal, ['Mero website chalena', 'example.com'], true)).toEqual({ tool: 'website_status', hostname: 'example.com' })
    expect(parseHostingProposal(proposal, ['Send to user@example.com'], true)).toBeNull()
    expect(parseHostingProposal(proposal, ['my-business.com'], true)).toBeNull()
  })

  it('only permits private read proposals when the account integration is configured', () => {
    const proposal = '{"tool":"invoices","recordId":"451"}'
    expect(parseHostingProposal(proposal, ['Invoice 451 kati tirna baki xa?'], true)).toEqual({ tool: 'invoices', recordId: '451' })
    expect(parseHostingProposal(proposal, ['Invoice 451 kati tirna baki xa?'], false)).toBeNull()
    expect(parseHostingProposal(proposal, ['Invoice 112 kati tirna baki xa?'], true)).toBeNull()
    expect(parseHostingProposal('{"tool":"domain_transfer","recordId":"451"}', ['Transfer domain 451'], true)).toBeNull()
  })
})
