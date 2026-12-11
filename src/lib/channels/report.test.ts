import { describe, expect, it } from 'vitest';
import { utcDateRange } from './report';

describe('channel activity date range', () => {
  it('translates inclusive UTC date fields into a half-open interval', () => {
    expect(utcDateRange('2024-02-28', '2024-02-29')).toEqual({
      start: '2024-02-28T00:00:00.000Z',
      end: '2024-03-01T00:00:00.000Z',
    });
  });

  it('rejects invalid, reversed and excessive periods', () => {
    expect(utcDateRange('2026-02-30', '2026-03-02')).toBeNull();
    expect(utcDateRange('2026-03-02', '2026-03-01')).toBeNull();
    expect(utcDateRange('2025-01-01', '2026-01-02')).toBeNull();
  });
});
