import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

describe('@agent-xmpp/core dependency boundary', () => {
  it('does not depend on XMPP, SQLite, or NanoClaw implementation modules', () => {
    const sourceDirectory = dirname(fileURLToPath(import.meta.url));
    const imports = readdirSync(sourceDirectory)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .flatMap((name) =>
        [...readFileSync(join(sourceDirectory, name), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
          ([, specifier]) => specifier,
        ),
      );

    expect(
      imports.filter((specifier) => /^@xmpp\/|^better-sqlite3$|nanoclaw|xmpp-agent-gateway/i.test(specifier)),
    ).toEqual([]);
  });
});
