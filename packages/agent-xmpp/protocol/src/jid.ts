import { domainToASCII, domainToUnicode } from 'node:url';

/** Return the addressable bare JID, stripping any resource suffix. */
export function bareJid(jid: string): string {
  return jid.split('/')[0] ?? jid;
}

const LOCALPART_EXCLUDED = /[\u0000-\u0020\u007f"&'/:<>@]/u;
const DOMAINPART_EXCLUDED = /[\u0000-\u0020\u007f/@]/u;

/**
 * Prepare the endpoint subset of RFC 7622 bare JIDs used by the ProtoXEP.
 * This covers UsernameCaseMapped-style NFC/case mapping and normalized
 * domain labels while deliberately rejecting resourceparts and domain JIDs.
 */
export function normalizeEndpointJid(value: string): string | null {
  if (value.includes('/') || value.indexOf('@') <= 0 || value.indexOf('@') !== value.lastIndexOf('@')) return null;
  const [rawLocal, rawDomain] = value.split('@');
  const local = rawLocal!.normalize('NFKC').toLowerCase().normalize('NFC');
  const domain = normalizeDomain(rawDomain!);
  if (!local || !domain || LOCALPART_EXCLUDED.test(local) || utf8Length(local) > 1023 || utf8Length(domain) > 1023) {
    return null;
  }
  return `${local}@${domain}`;
}

export function isNormalizedEndpointJid(value: string): boolean {
  return normalizeEndpointJid(value) === value;
}

export function sameEndpointJid(left: string, right: string): boolean {
  const preparedLeft = normalizeEndpointJid(left);
  return preparedLeft !== null && preparedLeft === normalizeEndpointJid(right);
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function normalizeDomain(value: string): string | null {
  const unicode = value.normalize('NFC').toLowerCase().normalize('NFC').replace(/\.$/u, '');
  if (!unicode || DOMAINPART_EXCLUDED.test(unicode) || unicode.startsWith('.') || unicode.includes('..')) {
    return null;
  }
  try {
    const ascii = domainToASCII(unicode);
    const labels = ascii.split('.');
    if (!ascii || labels.some((label) => !label || label.length > 63 || !/^[a-z0-9-]+$/.test(label))) return null;
    return domainToUnicode(ascii).normalize('NFC').toLowerCase().normalize('NFC');
  } catch {
    return null;
  }
}
