// Phone numbers as E.164 — an explicitly selected country code plus
// the national number, never a bare 10-digit number silently treated
// as Indian. India (+91) is the pre-selected country, shown in the
// picker the user can change; the selection is visible on the form,
// not a hidden default.
//
// L10: one physical number, one account. The same digits under +91
// vs +1 used to yield different derived emails (different accounts
// for one number). Canonicalization now: a leading trunk 0 is
// stripped; digits that already carry the SELECTED dial code are
// not double-prefixed; digits carrying a DIFFERENT known dial code
// are rejected with a clear message (pick that country instead).
// No libphonenumber — deliberately: it would be a new dependency
// for a check this small, and the per-country rules below cover the
// two countries the app actually serves plus a 7–15 digit fallback.
// Residual (honest): other countries are length-checked only, so a
// mistyped dial code outside IN/US can still split an identity.
export interface CountryOption {
  code: string;
  name: string;
  dial: string;
}

export const COUNTRY_OPTIONS: CountryOption[] = [
  { code: 'IN', name: 'India', dial: '+91' },
  { code: 'US', name: 'United States', dial: '+1' },
  { code: 'GB', name: 'United Kingdom', dial: '+44' },
  { code: 'CA', name: 'Canada', dial: '+1' },
  { code: 'AU', name: 'Australia', dial: '+61' },
  { code: 'AE', name: 'UAE', dial: '+971' },
  { code: 'SG', name: 'Singapore', dial: '+65' },
  { code: 'DE', name: 'Germany', dial: '+49' },
];

/** Pre-selected country — India, shown in the picker, changeable. */
export const DEFAULT_COUNTRY: CountryOption = COUNTRY_OPTIONS[0];

const KNOWN_DIAL_CODES = COUNTRY_OPTIONS.map((c) => c.dial.replace(/\D/g, ''));

const digitsOnly = (value: string): string => value.replace(/\D/g, '');

/** National digits after canonicalization, or null when the input
 * cannot belong to the selected country. Strips a leading trunk 0
 * and an already-present selected dial code; rejects digits that
 * start with a different known dial code. */
const canonicalNationalDigits = (dial: string, national: string): string | null => {
  const dialDigits = digitsOnly(dial);
  let digits = digitsOnly(national).replace(/^0+/, '');
  if (!digits) return null;
  // Already carries the selected dial code (pasted a full +91… or
  // +1… number): strip it once instead of prefixing again — but
  // only when the remainder is a plausible national number for
  // this country. A 10-digit US number starting in 1 is not a +1
  // prefix, it is a mistyped number, and must not be shortened.
  if (digits.startsWith(dialDigits) && digits.length > dialDigits.length) {
    const rest = digits.slice(dialDigits.length).replace(/^0+/, '');
    const plausible =
      dial === '+91' || dial === '+1' ? rest.length === 10 : rest.length >= 7 && rest.length <= 15;
    if (plausible) digits = rest;
  } else {
    // Carries a DIFFERENT known dial code: this number belongs to
    // another country selection, not this one — reject rather than
    // silently building a second account for the same number.
    const foreign = KNOWN_DIAL_CODES.filter((code) => code !== dialDigits).find(
      (code) => digits.startsWith(code) && digits.length > code.length
    );
    if (foreign) return null;
  }
  return digits;
};

export type PhoneValidation =
  | { ok: true; e164: string }
  | { ok: false; error: string };

/** Validates + canonicalizes a typed number for the selected
 * country. IN: exactly 10 digits starting 6–9. US: exactly 10
 * digits. Anything else: 7–15 digits (E.164 cap). */
export const canonicalizePhone = (dial: string, national: string): PhoneValidation => {
  const digits = canonicalNationalDigits(dial, national);
  if (digits === null) {
    const foreign = KNOWN_DIAL_CODES.filter((code) => code !== digitsOnly(dial)).find((code) =>
      digitsOnly(national).startsWith(code)
    );
    return {
      ok: false,
      error: foreign
        ? `That number looks like a +${foreign} number — please select the +${foreign} country instead.`
        : 'Please enter a valid mobile number for the selected country.',
    };
  }
  if (dial === '+91') {
    if (digits.length !== 10 || !/^[6-9]/.test(digits)) {
      return { ok: false, error: 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8 or 9.' };
    }
  } else if (dial === '+1') {
    if (digits.length !== 10) {
      return { ok: false, error: 'Please enter a valid 10-digit US mobile number.' };
    }
  } else if (digits.length < 7 || digits.length > 15) {
    return { ok: false, error: 'Please enter a valid mobile number for the selected country.' };
  }
  return { ok: true, e164: `${dial}${digits}` };
};

/** National digits only, leading trunk 0 stripped, prefixed with the dial code.
 * A number that already carries the selected dial code is not
 * double-prefixed. Prefer canonicalizePhone — it can say WHY a
 * number is invalid; this stays for callers that already validated. */
export const toE164 = (dial: string, national: string): string => {
  const digits = canonicalNationalDigits(dial, national);
  return `${dial}${digits ?? digitsOnly(national).replace(/^0+/, '')}`;
};

/** India needs exactly 10 national digits starting 6–9; US exactly
 * 10; other countries 7–15 (E.164 cap). A foreign dial code or a
 * double prefix fails. */
export const nationalDigitsValid = (dial: string, national: string): boolean =>
  canonicalizePhone(dial, national).ok;

/** Human-readable reason a number is invalid for the selected
 * country, or null when it is fine. */
export const phoneValidationError = (dial: string, national: string): string | null => {
  const result = canonicalizePhone(dial, national);
  return result.ok ? null : result.error;
};
