/**
 * M-Pesa confirmation-code helpers used at the till.
 *
 * A Safaricom Buy Goods payment produces a 10-character alphanumeric
 * confirmation code (e.g. QGH7X2M9NP) in the SMS / Daraja callback. We never
 * accept a phone number as a "reference": the books must carry the code that
 * ties a sale to the M-Pesa statement. Input is normalised (spaces/hyphens
 * removed, uppercased) so a code copied from an SMS with spacing still works.
 */

export function normalizeMpesaReference(input: string): string {
  return input.replace(/[\s-]+/g, '').toUpperCase();
}

export function isValidMpesaReference(reference: string): boolean {
  // 10 alphanumeric characters and must include a letter: this rejects a
  // 10-digit phone number typed in place of the SMS confirmation code.
  return /^(?=.*[A-Z])[A-Z0-9]{10}$/.test(reference);
}

/** Validate + normalise a manual or Daraja-supplied M-Pesa confirmation code. */
export function validateMpesaReference(input: string | undefined): string {
  const normalized = normalizeMpesaReference(input ?? '');
  if (!normalized) throw new Error('M-Pesa reference is required for M-Pesa sales');
  if (!isValidMpesaReference(normalized)) {
    throw new Error('M-Pesa confirmation code must be the 10-letter/number code from the M-Pesa SMS');
  }
  return normalized;
}

/** Normalise a Kenyan phone number to the 2547XXXXXXXX / 2541XXXXXXXX form Daraja expects. */
export function normalizeKenyanPhone(input: string): string | null {
  const digits = input.replace(/[^\d+]/g, '').replace(/^\+/, '');
  let local = digits;
  if (local.startsWith('254')) local = local.slice(3);
  else if (local.startsWith('0')) local = local.slice(1);
  if (!/^[17]\d{8}$/.test(local)) return null;
  return `254${local}`;
}
