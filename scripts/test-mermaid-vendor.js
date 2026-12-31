const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const read = (path) => readFileSync(join(root, path));
const json = (path) => JSON.parse(read(path));

test('vendored Mermaid matches its manifest, pin and webview comment', () => {
  const manifest = json('src/nexus-ide/vendor/mermaid.vendor.json');
  const pkg = json('src/nexus-ide/package.json');
  const comment = read('src/nexus-ide/src/webviews/DiagramView.ts').toString();
  const hash = createHash('sha256').update(read('src/nexus-ide/resources/mermaid.min.js')).digest('hex');
  assert.equal(manifest.version, '13.0.0');
  assert.equal(manifest.sha256, 'bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5');
  assert.equal(hash, manifest.sha256);
  assert.equal(pkg.devDependencies.mermaid, manifest.version);
  assert.ok(comment.includes('`mermaid@' + manifest.version + '`'));
});
