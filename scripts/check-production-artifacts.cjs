const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

for (const entry of readdirSync('build', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;

  const path = join(entry.parentPath, entry.name);
  if (/\.map$/i.test(entry.name)) {
    throw new Error(`Unexpected source map in the production build: ${path}`);
  }
  if (/\.(?:js|css|html)$/i.test(entry.name)) {
    const content = readFileSync(path, 'utf8');
    if (/[#@]\s*sourceMappingURL\s*=/.test(content)) {
      throw new Error(`Unexpected source map reference in the production build: ${path}`);
    }
    if (/\.js$/i.test(entry.name) && /firebase\/auth|rxfire/i.test(content)) {
      throw new Error(`Unexpected legacy Firebase/RxFire reference in the production build: ${path}`);
    }
  }
}
