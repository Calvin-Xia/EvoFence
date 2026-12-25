/** Exact repeated source windows. Overlapping windows count separately. No semantic inference. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function sources(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...sources(path));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(path);
  }
  return files;
}

function measure(root) {
  const files = sources(root);
  const sizes = [5, 8, 12];
  const seen = sizes.map(() => new Set());
  const repeated = sizes.map(() => 0);
  let lines = 0, codeLines = 0;
  for (const path of files) {
    const all = readFileSync(path, 'utf8').trimEnd().split(/\r?\n/);
    const code = all.map(line => line.trim()).filter(line => line && !/^(\/\/|\/\*|\*)/.test(line));
    lines += all.length;
    codeLines += code.length;
    sizes.forEach((size, j) => {
      for (let i = 0; i + size <= code.length; i++) {
        const block = code.slice(i, i + size).join('\n');
        if (seen[j].has(block)) repeated[j]++;
        else seen[j].add(block);
      }
    });
  }
  return { root, files: files.length, lines, codeLines,
    repeats: Object.fromEntries(sizes.map((size, i) => [size, repeated[i]])) };
}

const roots = process.argv.slice(2);
for (const root of roots.length ? roots : ['src']) console.log(JSON.stringify(measure(root)));
