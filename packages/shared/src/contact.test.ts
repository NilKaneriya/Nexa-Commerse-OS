import { describe, expect, it } from 'vitest';
import { ContactError, normalizeEmail, normalizePhone } from './contact.js';

describe('normalizePhone', () => {
  it('turns every common UAE format into the same value', () => {
    for (const input of ['0501234567', '050 123 4567', '050-123-4567', '501234567', '00971501234567', '+971 50 123 4567', '971501234567', '(+971) 50-123-4567']) {
      expect(normalizePhone(input), input).toBe('+971501234567');
    }
  });

  it('handles UAE landlines with the national 0', () => {
    expect(normalizePhone('04 123 4567')).toBe('+97141234567');
  });

  it('keeps other countries when the country code is given', () => {
    expect(normalizePhone('+44 7700 900123')).toBe('+447700900123');
    expect(normalizePhone('0044 7700 900123')).toBe('+447700900123');
  });

  it('returns null for blank input', () => {
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('   ')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });

  it('rejects things that cannot be phone numbers', () => {
    for (const bad of ['abc', '12', '+0123456', '0123', '12345678901234567890', '050 CALL ME', '+']) {
      expect(() => normalizePhone(bad), bad).toThrow(ContactError);
    }
  });
});

describe('normalizeEmail', () => {
  it('trims and lower-cases', () => {
    expect(normalizeEmail('  Sara@Example.COM ')).toBe('sara@example.com');
  });
  it('returns null for blank and throws for invalid', () => {
    expect(normalizeEmail('')).toBeNull();
    expect(normalizeEmail(undefined)).toBeNull();
    for (const bad of ['nope', 'a@b', 'a @b.com', '@b.com', 'a@b.c']) expect(() => normalizeEmail(bad), bad).toThrow(ContactError);
  });
});
