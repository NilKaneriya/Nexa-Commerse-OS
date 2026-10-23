/**
 * Contact normalisation used for duplicate detection. Two leads are duplicates when they share a
 * normalised phone number or a normalised email address within the same workspace.
 */
export class ContactError extends Error {}

/** Lower-cases and trims. Returns null for blank input; throws ContactError when it is not an email address. */
export function normalizeEmail(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return null;
  if (v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) throw new ContactError('is not a valid email address');
  return v;
}

/**
 * Returns an E.164-style string ("+971501234567") or null for blank input. Throws ContactError if the number
 * cannot be a real phone number. UAE conventions are understood:
 *   0501234567, 050 123 4567, 501234567, 00971501234567, +971 50 123 4567, 971501234567, (04) 123 4567
 * Numbers from other countries must include the country code ("+44..." or "0044...").
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  const input = (raw ?? '').trim();
  if (input === '') return null;
  if (/[a-z]/i.test(input)) throw new ContactError('must contain only digits and the usual separators');
  const hasPlus = input.startsWith('+');
  let digits = input.replace(/\D/g, '');
  if (digits === '') throw new ContactError('must contain digits');

  if (hasPlus) {
    // already international
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    // UAE national format: 0 + 8 digits (landline) or 0 + 9 digits (mobile)
    if (digits.length !== 9 && digits.length !== 10) throw new ContactError('local numbers must be UAE format (for example 050 123 4567); add the country code for other countries');
    digits = '971' + digits.slice(1);
  } else if (digits.length === 9 && digits.startsWith('5')) {
    digits = '971' + digits; // mobile written without the leading 0
  }
  if (digits.startsWith('0') || digits.length < 8 || digits.length > 15) throw new ContactError('is not a valid phone number');
  return `+${digits}`;
}
