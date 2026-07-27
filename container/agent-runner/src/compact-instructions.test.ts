import { describe, expect, it } from 'bun:test';

import { buildCompactInstructions } from './compact-instructions.js';

describe('compaction delivery reminder', () => {
  it('preserves transport-neutral reply routing in chat sessions', () => {
    const instructions = buildCompactInstructions(['family'], null);

    expect(instructions).toContain('plain final response automatically replies');
    expect(instructions).toContain('transport and addressing are handled by the runtime');
    expect(instructions).toContain('`family`');
  });

  it('preserves explicit-tool delivery in task sessions without teaching final-output blocks', () => {
    const instructions = buildCompactInstructions(['family'], 'daily-digest-a1b2');

    expect(instructions).toContain('send_message');
    expect(instructions).toContain('explicit to destination');
    expect(instructions).toContain('tasks/daily-digest-a1b2.md');
    expect(instructions).not.toContain('<message to="name">');
  });
});
