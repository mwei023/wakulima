/**
 * UUID v4 generation that survives insecure origins.
 *
 * `crypto.randomUUID()` only exists in a *secure context* (https, localhost).
 * The shop runs this app over plain http on a LAN address, where the method is
 * undefined and every record creation (products, sales, customers, sync
 * envelopes) throws `crypto.randomUUID is not a function`.
 * `crypto.getRandomValues()` has no such restriction, so we build the UUID from
 * it instead.
 */
export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }

  // RFC 4122 version 4 + variant bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
