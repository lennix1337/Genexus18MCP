const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

function requiredNodeMajor() {
    const range = JSON.parse(read('package.json')).engines.node;
    const match = range.match(/>=([0-9]+)/);
    assert.ok(match, `Unable to determine Node.js minimum from engines.node: ${range}`);
    return match[1];
}

test('onboarding docs stay aligned with package prerequisites', () => {
    const nodeMajor = requiredNodeMajor();
    const readme = read('README.md');
    const spanish = read('docs/GETTING_STARTED.es.md');
    const portuguese = read('docs/GETTING_STARTED.pt-br.md');

    assert.match(readme, new RegExp(`Node\\.js ${nodeMajor}\\+`));
    assert.match(spanish, new RegExp(`Node\\.js ${nodeMajor} o superior`));
    assert.match(portuguese, new RegExp(`Node\\.js ${nodeMajor} ou superior`));
    assert.doesNotMatch(readme, /setup\.bat/);
    assert.match(readme, /`\.\\build\.ps1`/);
    assert.match(readme, /\*\*Windows\*\* \(GeneXus is Windows-only\)/);
    assert.match(readme, /GeneXus 18.*installed locally/);
});

test('every relative link of the README and the agent guides resolves', () => {
    const broken = [];
    for (const document of ['README.md', 'AGENTS.md', 'CODING_STANDARDS.md', 'src/gx-engine/README.md', 'docs/engine_backend.md']) {
        for (const [, target] of read(document).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
            if (/^[a-z]+:/i.test(target)) continue;
            if (!fs.existsSync(path.join(repoRoot, path.dirname(document), target))) broken.push(`${document} -> ${target}`);
        }
    }
    assert.deepEqual(broken, []);
});

test('the docs index lists every top-level document and every link resolves', () => {
    const docsDir = path.join(repoRoot, 'docs');
    const index = read('docs/README.md');
    const targets = new Set(
        [...index.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
            .map((match) => match[1])
            .filter((target) => !/^[a-z]+:/i.test(target))
    );

    const unlisted = fs.readdirSync(docsDir)
        .filter((name) => name.endsWith('.md') && name !== 'README.md')
        .filter((name) => !targets.has(name));
    assert.deepEqual(unlisted, [], 'Add these documents to docs/README.md');

    const broken = [...targets].filter((target) => !fs.existsSync(path.join(docsDir, target)));
    assert.deepEqual(broken, [], 'docs/README.md links to missing files');

    assert.match(read('README.md'), /\]\(docs\/README\.md\)/);
    assert.match(read('AGENTS.md'), /\]\(docs\/README\.md\)/);
});

// Antigravity `agy` truncates a project AGENTS.md above 24,000 bytes, silently dropping the
// rules at its end. Keep headroom for edits; move details to docs/agent-operations.md.
test('AGENTS.md stays under the agent truncation limit and links its operations reference', () => {
    const bytes = fs.statSync(path.join(repoRoot, 'AGENTS.md')).size;
    assert.ok(bytes < 23000, `AGENTS.md is ${bytes} bytes; agy truncates at 24000`);
    const guide = read('AGENTS.md');
    const reference = read('docs/agent-operations.md');
    for (const [, anchor] of guide.matchAll(/\]\(docs\/agent-operations\.md#([a-z0-9-]+)\)/g)) {
        const heading = reference.split('\n').some((line) => line.startsWith('## ')
            && line.slice(3).toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-') === anchor);
        assert.ok(heading, `docs/agent-operations.md has no section for #${anchor}`);
    }
});
