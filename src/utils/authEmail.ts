// One mailbox, never a display name or a recipient list. Keep aliases and
// apostrophes intact. Firebase still owns authentication and identity.
export function validAuthEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 320 || /[\s\p{Cc}\p{Cf}]/u.test(value)) return false;
  const [local, domain, extra] = value.split('@');
  if (!local || !domain || extra !== undefined || local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      /[<>(),;:"\\[\]]/.test(local)) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every(label =>
    label.length > 0 && label.length <= 63 && !label.startsWith('-') &&
    !label.endsWith('-') && /^[\p{L}\p{M}\p{N}-]+$/u.test(label));
}
