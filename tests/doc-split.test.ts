import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const docs = join(__dirname, '..', 'docs');
const headings = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'doc-split-headings.json'), 'utf8')) as Record<string, string[]>;

function headingsOf(text: string): string[] {
  let fence = false;
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) fence = !fence;
    else if (!fence && /^#{1,3} /.test(line)) out.push(line);
  }
  return out;
}

describe.each(Object.keys(headings))('docs/%s split into topic files', (name) => {
  const dir = join(docs, name);
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'));

  it('has a README and short topic files', () => {
    expect(files).toContain('README.md');
    for (const f of files) {
      expect(readFileSync(join(dir, f), 'utf8').split('\n').length, f).toBeLessThanOrEqual(170);
    }
  });

  it('keeps every old heading in exactly one new file', () => {
    const all = files.filter((f) => f !== 'README.md').flatMap((f) => headingsOf(readFileSync(join(dir, f), 'utf8')));
    for (const h of headings[name]) expect(all.filter((x) => x === h), h).toHaveLength(1);
    expect(all.length).toBe(headings[name].length);
  });

  it('links every topic file from the README and keeps a short stub', () => {
    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    for (const f of files.filter((x) => x !== 'README.md')) expect(readme).toContain(`(${f})`);
    const stub = readFileSync(join(docs, `${name}.md`), 'utf8');
    expect(stub.split('\n').length).toBeLessThan(15);
    expect(stub).toContain(`${name}/README.md`);
  });

  it('has no broken relative links', () => {
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      for (const m of text.matchAll(/\]\(([^)\s#]+\.md)(?:#[^)]*)?\)/g)) {
        if (/^https?:/.test(m[1])) continue;
        expect(existsSync(join(dir, m[1])), `${f} -> ${m[1]}`).toBe(true);
      }
    }
  });
});
