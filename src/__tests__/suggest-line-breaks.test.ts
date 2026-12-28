import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { formatSuggestionReport } from '../suggest';
import type { AskGroup } from '../audit-analyze';

function group(overrides: Partial<AskGroup>): AskGroup {
  return {
    command: 'foo',
    argShape: '',
    count: 1,
    firstSeen: '2026-06-01T00:00:00Z',
    lastSeen: '2026-06-01T00:00:00Z',
    sampleReason: 'unknown command',
    decisionSample: 'ask',
    ...overrides,
  };
}

function snippetFor(overrides: Partial<AskGroup>): string {
  return JSON.parse(formatSuggestionReport([group(overrides)], { json: true })).snippet;
}

describe('suggest_snippet_keeps_a_line_break_inside_its_comment', () => {
  const breaks = ['\n', '\r', '\r\n', '\u0085', '\u2028', '\u2029'];

  it.each(breaks)('prints no active line for a name that holds %j', (br) => {
    const evil = `foo${br}alwaysAllow: [sudo]${br}#`;
    const cases: Partial<AskGroup>[] = [
      { command: evil, flagFirst: true },
      { command: evil },
      { command: evil, argShape: 'sync' },
      { argShape: evil },
      { command: evil, decisionSample: 'deny' },
      { argShape: evil, decisionSample: 'deny' },
      { sampleReason: evil, decisionSample: 'deny' },
      { command: evil, matchedRuleSample: 'project-cli' },
    ];
    for (const overrides of cases) {
      const snippet = snippetFor(overrides);
      for (const line of snippet.split(/\r\n|[\n\r\u0085\u2028\u2029]/)) {
        expect(line).toMatch(/^#/);
      }
      expect(parse(snippet)).toBeNull();
    }
  });

  it('keeps the rule of another command beside a name with a line break', () => {
    const groups = [group({ command: 'foo\nbar' }), group({ command: 'mkdocs', argShape: 'build' })];
    const { snippet } = JSON.parse(formatSuggestionReport(groups, { json: true }));
    expect(snippet).toContain('# review manually: foo\\nbar');
    expect(parse(snippet).rules.map((r: { command: string }) => r.command)).toEqual(['mkdocs']);
  });
});
