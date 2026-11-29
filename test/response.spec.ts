import { bookingResponse, BookingRow } from '../src/booking/types';

describe('Booking contact details', () => {
  const row = { id: 'booking', customer_id: 'owner', slot_id: '2035-01-01-dinner', party_size: 4,
    contact_phone: '0912345678', note: 'Peanut allergy', state: 'REQUESTED', aggregate_version: 1,
    created_at: new Date('2035-01-01T00:00:00Z') } as BookingRow;

  it('returns the supplied contact number with guest requests', () => {
    expect(bookingResponse(row)).toMatchObject({ contactPhone: '0912345678', note: 'Peanut allergy' });
  });

  it('does not invent a phone number when none was provided', () => {
    expect(bookingResponse({ ...row, contact_phone: null })).not.toHaveProperty('contactPhone');
  });

  it('preserves the deposit requirement without opting historical requests in', () => {
    expect(bookingResponse({ ...row, deposit_required: true }).depositRequired).toBe(true);
    expect(bookingResponse({ ...row, deposit_required: false }).depositRequired).toBe(false);
  });

  it('keeps requested and allocated seating distinct, with a legacy single-table fallback', () => {
    expect(bookingResponse({...row,requested_table_ids:['T01','T02'],table_ids:['T08','T09']})).toMatchObject({requestedTableIds:['T01','T02'],tableIds:['T08','T09']});
    expect(bookingResponse({...row,table_id:'T01'}).tableIds).toEqual(['T01']);
  });
});
