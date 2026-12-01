'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BYTES_PER_TOKEN,
  assertDisposableKbPath,
  compareTaskRuns,
  estimateTokens,
  extractNativePart,
  formatMarkdownTable,
  runLocalMirrorTasks,
  runMcpTasks,
} = require('./mirror-vs-mcp-tokens');

function makeFixtureMirror() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gxmcp-mirror-bench-test-'));
  const srcDir = path.join(root, 'src', 'Core');
  fs.mkdirSync(srcDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'CalcTotal.gx'),
    [
      'Procedure CalcTotal',
      '{',
      '#Source',
      '// Calculate order total',
      '&Total = HelperTax(&Amount)',
      '#End',
      '#Rules',
      'parm(in:&Amount, out:&Total);',
      '#End',
      '#Variables',
      'Amount Numeric(10.2)',
      'Total Numeric(10.2)',
      '#End',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(srcDir, 'HelperTax.gx'),
    [
      'Procedure HelperTax',
      '{',
      '#Source',
      '&Result = &Value * 1.1',
      '#End',
      '#Rules',
      'parm(in:&Value, out:&Result);',
      '#End',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(srcDir, 'OrderEntry.gx'),
    [
      'WebPanel OrderEntry',
      '{',
      '#Events',
      "Event 'Confirm'",
      '    &Out = CalcTotal(&In)',
      'EndEvent',
      '#End',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  return root;
}

test('assertDisposableKbPath allows C:\\KBs\\*teste* and rejects non-disposable or traversal paths', () => {
  assert.equal(assertDisposableKbPath('C:\\KBs\\KBTeste955'), path.resolve('C:\\KBs\\KBTeste955'));
  assert.equal(assertDisposableKbPath('C:\\KBs\\KBCreateteste1008a'), path.resolve('C:\\KBs\\KBCreateteste1008a'));

  for (const bad of [
    '',
    null,
    'C:\\KBs\\ProdERP',
    'C:\\KBs\\KBTeste\\..\\ProdERP',
    'C:\\KBs\\KBTeste\\sub',
    '\\\\server\\KBs\\KBTeste',
    'C:\\Temp\\KBTeste',
  ]) {
    assert.throws(() => assertDisposableKbPath(bad), /disposable/i, `Expected rejection for ${String(bad)}`);
  }
});

test('extractNativePart extracts a named #Part section and falls back to body for single-part documents', () => {
  const multi = 'Procedure Foo\n{\n#Source\nmsg("hi")\n#End\n#Rules\nparm();\n#End\n}\n';
  assert.equal(extractNativePart(multi, 'Source'), 'msg("hi")');
  assert.equal(extractNativePart(multi, 'Rules'), 'parm();');
  assert.equal(extractNativePart(multi, 'Events'), null);

  const single = 'Procedure Bar\n{\nmsg("only")\n}\n';
  assert.equal(extractNativePart(single, 'Source'), 'msg("only")');
});

test('runLocalMirrorTasks and runMcpTasks execute the 5 benchmark tasks and produce comparable metrics', async () => {
  const mirrorRoot = makeFixtureMirror();
  try {
    const spec = {
      kbAlias: 'kb0',
      objectName: 'CalcTotal',
      objectType: 'Procedure',
      objectPart: 'Source',
      calleeName: 'HelperTax',
      callerTarget: 'CalcTotal',
      editMarker: '// bench-1091-dryrun-probe',
    };

    const mcpCalls = [];
    const stubCallTool = async (name, args) => {
      mcpCalls.push({ name, args });
      if (name === 'genexus_query') {
        const text = JSON.stringify({
          status: 'ok',
          results: [{ name: 'CalcTotal', type: 'Procedure', path: 'Core/CalcTotal', guid: '1111' }],
          _meta: { tokens: 120, compact: true },
        });
        return { text, elapsedMs: 5, isError: false };
      }
      if (name === 'genexus_read') {
        if (Array.isArray(args.targets)) {
          const text = JSON.stringify({
            status: 'ok',
            results: [
              { name: 'CalcTotal', part: 'Source', content: '// Calculate order total\n&Total = HelperTax(&Amount)' },
              { name: 'HelperTax', part: 'Source', content: '&Result = &Value * 1.1' },
            ],
            _meta: { tokens: 200 },
          });
          return { text, elapsedMs: 12, isError: false };
        }
        const text = JSON.stringify({
          status: 'ok',
          object: { name: args.name, type: 'Procedure', path: 'Core/' + args.name },
          part: args.part || 'Source',
          content:
            args.name === 'CalcTotal'
              ? '// Calculate order total\n&Total = HelperTax(&Amount)'
              : '&Result = &Value * 1.1',
          pagination: { offset: 0, limit: 200, hasMore: false },
          _meta: { tokens: 150 },
        });
        return { text, elapsedMs: 8, isError: false };
      }
      if (name === 'genexus_search_source') {
        const text = JSON.stringify({
          status: 'ok',
          hits: [{ object: 'OrderEntry', type: 'WebPanel', part: 'Events', line: 2, snippet: '&Out = CalcTotal(&In)' }],
          _meta: { tokens: 140 },
        });
        return { text, elapsedMs: 9, isError: false };
      }
      if (name === 'genexus_edit') {
        assert.equal(args.dryRun, true, 'edit-plan must always run with dryRun=true');
        const text = JSON.stringify({
          status: 'ok',
          _meta: { dryRun: true, schemaVersion: 1 },
          plan: { touchedObjects: ['CalcTotal'], xmlDiff: '+// bench-1091-dryrun-probe', brokenRefs: [], warnings: [] },
        });
        return { text, elapsedMs: 15, isError: false };
      }
      throw new Error(`Unexpected tool call: ${name}`);
    };

    const mcp = await runMcpTasks(stubCallTool, spec);
    const mirror = await runLocalMirrorTasks(mirrorRoot, spec, { callTool: stubCallTool });

    assert.equal(mcp.tasks.length, 5);
    assert.equal(mirror.tasks.length, 5);
    assert.deepEqual(
      mcp.tasks.map((t) => t.id),
      ['find-object', 'read-source', 'find-callers', 'trace-flow', 'edit-plan']
    );
    assert.deepEqual(
      mirror.tasks.map((t) => t.id),
      ['find-object', 'read-source', 'find-callers', 'trace-flow', 'edit-plan']
    );

    for (const task of [...mcp.tasks, ...mirror.tasks]) {
      assert.equal(task.verified, true, `Task ${task.id} should be verified`);
      assert.ok(task.totalBytes > 0, `Task ${task.id} should record bytes`);
      assert.equal(task.estTokens, estimateTokens(task.totalBytes));
      assert.ok(task.calls >= 1);
    }

    const mirrorFindCallers = mirror.tasks.find((t) => t.id === 'find-callers');
    assert.deepEqual(mirrorFindCallers.evidence.callers, ['OrderEntry']);

    const comparison = compareTaskRuns(mcp, mirror);
    assert.equal(comparison.rows.length, 5);
    assert.equal(comparison.totals.mcpBytes, mcp.tasks.reduce((s, t) => s + t.totalBytes, 0));
    assert.equal(comparison.totals.mirrorBytes, mirror.tasks.reduce((s, t) => s + t.totalBytes, 0));
    assert.equal(BYTES_PER_TOKEN, 4);

    const md = formatMarkdownTable(comparison);
    assert.match(md, /\| Tarefa \|/);
    assert.match(md, /find-object/);
    assert.match(md, /edit-plan/);
    assert.match(md, /\*\*Total\*\*/);
  } finally {
    fs.rmSync(mirrorRoot, { recursive: true, force: true });
  }
});
