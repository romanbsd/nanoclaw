const API_VERSION = /^[A-Za-z0-9._~-]{1,64}$/;
const OPAQUE_IDENTIFIER = /^[A-Za-z0-9._~-]{22,128}$/;

export function isApiVersion(value: string): boolean {
  return API_VERSION.test(value);
}

export function isOpaqueIdentifier(value: string): boolean {
  return OPAQUE_IDENTIFIER.test(value);
}

export function isXml10Text(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (
      codePoint !== 0x09 &&
      codePoint !== 0x0a &&
      codePoint !== 0x0d &&
      (codePoint < 0x20 ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
        codePoint === 0xfffe ||
        codePoint === 0xffff ||
        codePoint > 0x10ffff)
    ) {
      return false;
    }
  }
  return true;
}

export function isToolName(value: string): boolean {
  return value.length > 0 && isXml10Text(value);
}
