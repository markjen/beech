import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Electron throws "prompt() is not supported" for window.prompt(), so every
// naming flow in the Steam build (save/rename checkpoint, new/rename beach)
// silently failed (#347, prod client_error logs Jan 1 2027). Naming goes
// through the in-app askName dialog instead; pin that no UI code calls
// window.prompt again.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

describe('naming dialogs (Steam/Electron)', () => {
  it('no src file calls window.prompt', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [],
      );
    for (const file of walk(path.join(ROOT, 'src'))) {
      // strip comments: explaining why prompt is banned may name it
      const src = readFileSync(file, 'utf8').replace(/\/\/.*$/gm, '');
      expect(src, path.relative(ROOT, file)).not.toMatch(/(^|[^\w.])prompt\s*\(/);
    }
  });

  it('checkpoint and beach naming use askName', () => {
    for (const file of ['src/ui/checkpoints.ts', 'src/ui/localCheckpoints.ts', 'src/ui/accountPanel.ts']) {
      expect(read(file), file).toContain('askName(');
    }
  });
});
