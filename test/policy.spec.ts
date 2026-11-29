import { payloadHash, validateSlot } from '../src/booking/policy';

describe('Booking input policy', () => {
  const base = { slotId: '2099-12-01-dinner', partySize: 4 };

  it('canonicalizes field ordering and omitted defaults', () => {
    expect(payloadHash(base)).toBe(payloadHash({ partySize: 4, note: '', slotId: base.slotId }));
    expect(payloadHash(base)).toHaveLength(64);
  });

  it.each([
    { ...base, partySize: 5 }, { ...base, note: 'Window' },
    { ...base, contactPhone: '0900000000' }, { ...base, slotId: '2099-12-01-lunch' },
  ])('hash changes for a business payload change: %j', changed => {
    expect(payloadHash(changed)).not.toBe(payloadHash(base));
  });

  it.each(['2099-02-29-dinner', '2099-04-31-lunch', '2099-13-01-dinner', '2099-00-01-lunch', 'invalid'])('rejects nonexistent or malformed date %s', slot => {
    expect(() => validateSlot(slot, 'Asia/Ho_Chi_Minh')).toThrow();
  });

  it('accepts a leap day', () => {
    expect(() => validateSlot('2096-02-29-lunch', 'Asia/Ho_Chi_Minh')).not.toThrow();
  });

  it('includes seating preferences in idempotency while canonicalizing table order', () => {
    expect(payloadHash({...base,requestedTableIds:['T01','T02']})).toBe(payloadHash({...base,requestedTableIds:['T02','T01']}));
    expect(payloadHash({...base,requestedTableIds:['T01']})).not.toBe(payloadHash({...base,requestedTableIds:['T02']}));
    expect(payloadHash({...base,requestedTableIds:['T01']})).not.toBe(payloadHash(base));
  });

  it('compares dates in the restaurant timezone at the UTC date boundary', () => {
    const now = new Date('2026-11-15T18:00:00Z');
    expect(() => validateSlot('2026-11-15-dinner', 'Asia/Ho_Chi_Minh', now)).toThrow();
    expect(() => validateSlot('2026-11-16-lunch', 'Asia/Ho_Chi_Minh', now)).not.toThrow();
  });
});
