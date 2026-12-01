#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');

const BYTES_PER_TOKEN = 4;
const DISPOSABLE_KB_PATTERN = /^[A-Za-z]:\\KBs\\[^\\]*teste[^\\]*$/i;
const DEFAULT_KB_PATH = 'C:\\KBs\\KBTeste955';
const DEFAULT_GX_PATH = 'C:\\Program Files (x86)\\GeneXus\\GeneXus18';

function estimateTokens(bytes) {
  return Math.round(bytes / BYTES_PER_TOKEN);
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function assertDisposableKbPath(kbPath, options = {}) {
  if (typeof kbPath !== 'string' || !kbPath.trim()) {
    throw new Error('Refusing empty KB path: only disposable C:\\KBs\\*teste* paths are allowed.');
  }
  const trimmed = kbPath.trim();
  if (trimmed.startsWith('\\\\')) {
    throw new Error(`Refusing UNC KB path '${kbPath}': only disposable local C:\\KBs\\*teste* paths are allowed.`);
  }
  const resolved = path.win32.resolve(trimmed);
  if (!DISPOSABLE_KB_PATTERN.test(resolved)) {
    throw new Error(`Refusing non-disposable KB path '${kbPath}' (resolved '${resolved}'). Only C:\\KBs\\*teste* paths are allowed.`);
  }
  if (options.checkRealPath && fs.existsSync(resolved)) {
    const canonical = fs.realpathSync(resolved);
    if (!DISPOSABLE_KB_PATTERN.test(canonical)) {
      throw new Error(`Refusing symlinked KB path '${kbPath}' -> '${canonical}': only disposable C:\\KBs\\*teste* paths are allowed.`);
    }
    return canonical;
  }
  return resolved;
}

function normalizeNewlines(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function parseNativeHeader(content) {
  const normalized = normalizeNewlines(content);
  const firstNl = normalized.indexOf('\n');
  const header = (firstNl >= 0 ? normalized.slice(0, firstNl) : normalized).trim();
  const match = /^([A-Za-z0-9_]+)\s+(.+)$/.exec(header);
  if (!match) return null;
  return { type: match[1], name: match[2].trim() };
}

function extractNativePart(fileContent, partName) {
  const normalized = normalizeNewlines(fileContent);
  const openBrace = normalized.indexOf('{');
  const closeBrace = normalized.lastIndexOf('}');
  if (openBrace < 0 || closeBrace <= openBrace) return null;
  const body = normalized.slice(openBrace + 1, closeBrace);
  const lines = body.split('\n');

  let hasAnyMarker = false;
  let capturing = false;
  const captured = [];
  const wanted = String(partName || 'Source').trim().toLowerCase();

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#[A-Za-z][A-Za-z0-9_]*$/.test(trimmed)) {
      hasAnyMarker = true;
      const marker = trimmed.slice(1).toLowerCase();
      if (marker === 'end') {
        if (capturing) break;
        capturing = false;
      } else {
        capturing = marker === wanted;
      }
      continue;
    }
    if (capturing) captured.push(line);
  }

  if (hasAnyMarker) {
    if (captured.length === 0) return null;
    while (captured.length > 0 && captured[captured.length - 1] === '') captured.pop();
    return captured.join('\n');
  }

  if (wanted === 'source') {
    const trimmedBody = body.replace(/^\n+/, '').replace(/\n+$/, '');
    return trimmedBody;
  }
  return null;
}

function walkGxFiles(rootDir) {
  const srcRoot = fs.existsSync(path.join(rootDir, 'src')) ? path.join(rootDir, 'src') : rootDir;
  const results = [];
  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.gx')) {
        const relPath = path.relative(srcRoot, fullPath).split(path.sep).join('/');
        results.push({ fullPath, relPath, fileName: entry.name });
      }
    }
  }
  visit(srcRoot);
  return { srcRoot, files: results };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findObjectFileInMirror(files, objectName, objectType) {
  const targetLower = objectName.toLowerCase();
  const stemMatches = files.filter((f) => path.basename(f.fileName, '.gx').toLowerCase() === targetLower);
  if (stemMatches.length === 1) return stemMatches[0];
  if (stemMatches.length > 1 && objectType) {
    for (const candidate of stemMatches) {
      const header = parseNativeHeader(fs.readFileSync(candidate.fullPath, 'utf8'));
      if (header && header.type.toLowerCase() === objectType.toLowerCase()) return candidate;
    }
    return stemMatches[0];
  }
  for (const file of files) {
    const header = parseNativeHeader(fs.readFileSync(file.fullPath, 'utf8'));
    if (
      header &&
      header.name.toLowerCase() === targetLower &&
      (!objectType || header.type.toLowerCase() === objectType.toLowerCase())
    ) {
      return file;
    }
  }
  return null;
}

function discoverSpecFromMirror(mirrorRoot, overrides = {}) {
  const { files } = walkGxFiles(mirrorRoot);
  const objects = [];
  for (const file of files) {
    const content = fs.readFileSync(file.fullPath, 'utf8');
    const header = parseNativeHeader(content);
    if (!header) continue;
    const source = extractNativePart(content, 'Source');
    const events = extractNativePart(content, 'Events');
    const primaryPart = source !== null ? 'Source' : events !== null ? 'Events' : null;
    const primaryText = primaryPart === 'Source' ? source : primaryPart === 'Events' ? events : '';
    objects.push({
      ...file,
      type: header.type,
      name: header.name,
      content,
      primaryPart,
      primaryText: primaryText || '',
      lineCount: primaryText ? primaryText.split('\n').length : 0,
    });
  }

  const byName = new Map();
  for (const obj of objects) {
    const key = obj.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, obj);
  }

  // Count callers for each Procedure/WebPanel/DataProvider across all .gx files
  const callable = objects.filter((o) =>
    ['Procedure', 'WebPanel', 'DataProvider'].includes(o.type) && o.name.length >= 4
  );
  const callerIndex = new Map();
  const calleeIndex = new Map();
  for (const obj of callable) {
    callerIndex.set(obj.name, []);
    calleeIndex.set(obj.name, []);
  }

  const callRegex = /\b([A-Za-z][A-Za-z0-9_]{3,})\s*(?:\.\s*(?:Call|Udp|Link)\s*)?\(/g;
  for (const obj of objects) {
    const text = obj.primaryText;
    if (!text) continue;
    const seen = new Set();
    let match;
    callRegex.lastIndex = 0;
    while ((match = callRegex.exec(text)) !== null) {
      const candidate = byName.get(match[1].toLowerCase());
      if (!candidate) continue;
      if (candidate.name.toLowerCase() === obj.name.toLowerCase()) continue;
      if (!callerIndex.has(candidate.name)) continue;
      if (seen.has(candidate.name)) continue;
      seen.add(candidate.name);
      callerIndex.get(candidate.name).push(obj.name);
      if (calleeIndex.has(obj.name)) calleeIndex.get(obj.name).push(candidate.name);
    }
  }

  const proceduresWithSource = objects
    .filter((o) => o.type === 'Procedure' && o.primaryPart === 'Source' && o.primaryText.trim().length > 0)
    .sort((a, b) => {
      const scoreA = (calleeIndex.get(a.name)?.length > 0 ? 1000 : 0) + Math.min(a.lineCount, 120);
      const scoreB = (calleeIndex.get(b.name)?.length > 0 ? 1000 : 0) + Math.min(b.lineCount, 120);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.name.localeCompare(b.name);
    });

  const pickedObj = overrides.objectName
    ? byName.get(overrides.objectName.toLowerCase()) || { name: overrides.objectName, type: 'Procedure', primaryPart: 'Source' }
    : proceduresWithSource[0] || objects.find((o) => o.primaryPart) || objects[0];

  if (!pickedObj) {
    throw new Error(`No exportable .gx objects found under '${mirrorRoot}'.`);
  }

  const calleesOfPicked = calleeIndex.get(pickedObj.name) || [];
  let pickedCallee = overrides.calleeName
    ? byName.get(overrides.calleeName.toLowerCase()) || { name: overrides.calleeName, primaryPart: 'Source' }
    : calleesOfPicked.length > 0
      ? byName.get(calleesOfPicked[0].toLowerCase())
      : proceduresWithSource.find((o) => o.name !== pickedObj.name) || objects.find((o) => o.name !== pickedObj.name && o.primaryPart);

  const rankedCallTargets = [...callerIndex.entries()]
    .filter(([, callers]) => callers.length > 0)
    .sort((a, b) => {
      // Prefer a target with 2..15 callers (realistic focused blast radius)
      const inRangeA = a[1].length >= 2 && a[1].length <= 15 ? 1 : 0;
      const inRangeB = b[1].length >= 2 && b[1].length <= 15 ? 1 : 0;
      if (inRangeB !== inRangeA) return inRangeB - inRangeA;
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    });

  const pickedCallerTarget = overrides.callerTarget
    || (rankedCallTargets.length > 0 ? rankedCallTargets[0][0] : pickedObj.name);

  return {
    kbAlias: overrides.kbAlias || 'kb0',
    objectName: pickedObj.name,
    objectType: pickedObj.type || 'Procedure',
    objectPart: pickedObj.primaryPart || 'Source',
    calleeName: pickedCallee ? pickedCallee.name : pickedObj.name,
    calleeType: pickedCallee ? pickedCallee.type || 'Procedure' : 'Procedure',
    calleePart: pickedCallee ? pickedCallee.primaryPart || 'Source' : 'Source',
    callerTarget: pickedCallerTarget,
    editMarker: overrides.editMarker || '// bench-1091-dryrun-probe',
  };
}

function measureCall(name, args, responseText, elapsedMs) {
  const requestBytes = byteLength({ name, arguments: args });
  const responseBytes = byteLength(responseText);
  const totalBytes = requestBytes + responseBytes;
  return {
    name,
    requestBytes,
    responseBytes,
    totalBytes,
    elapsedMs: Math.round((elapsedMs || 0) * 100) / 100,
  };
}

function aggregateTask(id, label, callRecords, verified, evidence = {}, extra = {}) {
  const requestBytes = callRecords.reduce((sum, c) => sum + c.requestBytes, 0);
  const responseBytes = callRecords.reduce((sum, c) => sum + c.responseBytes, 0);
  const totalBytes = requestBytes + responseBytes;
  const elapsedMs = Math.round(callRecords.reduce((sum, c) => sum + c.elapsedMs, 0) * 100) / 100;
  return {
    id,
    label,
    calls: callRecords.length,
    requestBytes,
    responseBytes,
    totalBytes,
    estTokens: estimateTokens(totalBytes),
    responseEstTokens: estimateTokens(responseBytes),
    elapsedMs,
    verified: Boolean(verified),
    evidence,
    ...extra,
  };
}

function parseJsonPayload(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function extractMcpReadContent(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  if (typeof parsed.content === 'string') return parsed.content;
  if (typeof parsed.source === 'string') return parsed.source;
  if (parsed.result && typeof parsed.result.content === 'string') return parsed.result.content;
  if (parsed.data && typeof parsed.data.content === 'string') return parsed.data.content;
  return '';
}

function buildEditPreviewSource(sourceText, editMarker) {
  const clean = normalizeNewlines(sourceText || '');
  return `${editMarker}\n${clean}`;
}

async function readFullMcpPart(callTool, kbAlias, objectName, partName) {
  const calls = [];
  const chunks = [];
  let offset = 0;
  const limit = 400;
  for (let page = 0; page < 20; page++) {
    const args = { kb: kbAlias, name: objectName, part: partName };
    if (page > 0) {
      args.offset = offset;
      args.limit = limit;
    }
    const res = await callTool('genexus_read', args);
    calls.push(measureCall('genexus_read', args, res.text, res.elapsedMs));
    const parsed = parseJsonPayload(res.text);
    const content = extractMcpReadContent(parsed);
    if (content) chunks.push(content);
    const pagination = parsed?.pagination || parsed?.result?.pagination || parsed?._meta?.pagination;
    const hasMore = Boolean(pagination?.hasMore);
    if (!hasMore) break;
    const nextOffset = Number(pagination?.nextOffset ?? pagination?.offset + pagination?.limit);
    if (!Number.isFinite(nextOffset) || nextOffset <= offset) break;
    offset = nextOffset;
  }
  return { calls, content: chunks.join('\n') };
}

async function runMcpTasks(callTool, spec) {
  const tasks = [];

  // 1. find-object
  {
    const args = { kb: spec.kbAlias, query: spec.objectName, limit: 10 };
    const res = await callTool('genexus_query', args);
    const parsed = parseJsonPayload(res.text);
    const matches = parsed?.results || parsed?.items || parsed?.result?.results || [];
    const found =
      !res.isError &&
      (res.text.toLowerCase().includes(spec.objectName.toLowerCase()) ||
        (Array.isArray(matches) && matches.length > 0));
    tasks.push(
      aggregateTask(
        'find-object',
        'Encontrar objeto por nome',
        [measureCall('genexus_query', args, res.text, res.elapsedMs)],
        found,
        { resultCount: Array.isArray(matches) ? matches.length : undefined }
      )
    );
  }

  // 2. read-source
  let mcpSourceText;
  {
    const readRes = await readFullMcpPart(callTool, spec.kbAlias, spec.objectName, spec.objectPart);
    mcpSourceText = readRes.content;
    tasks.push(
      aggregateTask(
        'read-source',
        'Ler fonte do objeto',
        readRes.calls,
        mcpSourceText.length > 0,
        { sourceBytes: byteLength(mcpSourceText) }
      )
    );
  }

  // 3. find-callers
  {
    const calls = [];
    const args = { kb: spec.kbAlias, callee: spec.callerTarget };
    let res = await callTool('genexus_search_source', args);
    calls.push(measureCall('genexus_search_source', args, res.text, res.elapsedMs));
    let parsed = parseJsonPayload(res.text);
    let hits = parsed?.hits || parsed?.results || parsed?.matches || parsed?.result?.hits || [];
    if (!Array.isArray(hits) || hits.length === 0) {
      const fallbackArgs = { kb: spec.kbAlias, pattern: spec.callerTarget };
      res = await callTool('genexus_search_source', fallbackArgs);
      calls.push(measureCall('genexus_search_source', fallbackArgs, res.text, res.elapsedMs));
      parsed = parseJsonPayload(res.text);
      hits = parsed?.hits || parsed?.results || parsed?.matches || parsed?.result?.hits || [];
    }
    const callers = [...new Set(
      (Array.isArray(hits) ? hits : [])
        .map((h) => h.object || h.name || h.objectName)
        .filter((n) => n && n.toLowerCase() !== spec.callerTarget.toLowerCase())
    )].sort();
    tasks.push(
      aggregateTask(
        'find-callers',
        'Encontrar chamadores/referências',
        calls,
        !res.isError,
        { hitCount: Array.isArray(hits) ? hits.length : 0, callers }
      )
    );
  }

  // 4. trace-flow (object + callee in one batched targets[] read)
  {
    const targets = [
      { name: spec.objectName, part: spec.objectPart },
      { name: spec.calleeName, part: spec.calleePart || 'Source' },
    ];
    const args = { kb: spec.kbAlias, targets };
    const res = await callTool('genexus_read', args);
    const verified =
      !res.isError &&
      res.text.toLowerCase().includes(spec.objectName.toLowerCase()) &&
      res.text.toLowerCase().includes(spec.calleeName.toLowerCase());
    tasks.push(
      aggregateTask(
        'trace-flow',
        'Ler objeto + dependência (2 objetos)',
        [measureCall('genexus_read', args, res.text, res.elapsedMs)],
        verified,
        { objects: [spec.objectName, spec.calleeName] }
      )
    );
  }

  // 5. edit-plan (read + dryRun edit preview; zero KB writes)
  {
    const readRes = await readFullMcpPart(callTool, spec.kbAlias, spec.objectName, spec.objectPart);
    const modified = buildEditPreviewSource(readRes.content || mcpSourceText, spec.editMarker);
    const editArgs = {
      kb: spec.kbAlias,
      name: spec.objectName,
      part: spec.objectPart,
      mode: 'full',
      content: modified,
      dryRun: true,
    };
    const editRes = await callTool('genexus_edit', editArgs);
    const editCalls = [...readRes.calls, measureCall('genexus_edit', editArgs, editRes.text, editRes.elapsedMs)];
    const parsed = parseJsonPayload(editRes.text);
    const isDryRunOk = !editRes.isError && (parsed?._meta?.dryRun === true || parsed?.dryRun === true || /dry.?run|preview|plan/i.test(editRes.text));
    tasks.push(
      aggregateTask(
        'edit-plan',
        'Plano de edição (leitura + dryRun)',
        editCalls,
        isDryRunOk,
        { dryRun: true, target: spec.objectName }
      )
    );
  }

  return { mode: 'mcp', tasks };
}

async function runLocalMirrorTasks(mirrorRoot, spec, options = {}) {
  const { files } = walkGxFiles(mirrorRoot);
  const tasks = [];

  // 1. find-object (local glob/path lookup in mirror)
  {
    const t0 = process.hrtime.bigint();
    const needle = spec.objectName.toLowerCase();
    const matched = files.filter((f) => f.relPath.toLowerCase().includes(needle)).map((f) => f.relPath);
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const responseText = matched.join('\n');
    const args = { root: 'src', pattern: `*${spec.objectName}*.gx` };
    tasks.push(
      aggregateTask(
        'find-object',
        'Encontrar objeto por nome',
        [measureCall('local_glob', args, responseText, elapsedMs)],
        matched.length > 0,
        { matches: matched }
      )
    );
  }

  // 2. read-source (local read_file of .gx; also measure #Source-only slice)
  const targetFile = findObjectFileInMirror(files, spec.objectName, spec.objectType);
  {
    const t0 = process.hrtime.bigint();
    const targetFileContent = targetFile ? fs.readFileSync(targetFile.fullPath, 'utf8') : '';
    const targetPartText = targetFileContent ? extractNativePart(targetFileContent, spec.objectPart) || '' : '';
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const args = { path: targetFile ? `src/${targetFile.relPath}` : '' };
    const slicedCall = measureCall('local_read_slice', { ...args, section: `#${spec.objectPart}` }, targetPartText, elapsedMs);
    tasks.push(
      aggregateTask(
        'read-source',
        'Ler fonte do objeto',
        [measureCall('local_read_file', args, targetFileContent, elapsedMs)],
        targetPartText.length > 0,
        {
          file: targetFile ? targetFile.relPath : null,
          sourceBytes: byteLength(targetPartText),
          wholeFileBytes: byteLength(targetFileContent),
        },
        {
          sliceBytes: slicedCall.totalBytes,
          sliceEstTokens: estimateTokens(slicedCall.totalBytes),
        }
      )
    );
  }

  // 3. find-callers (local grep over mirror .gx files)
  {
    const t0 = process.hrtime.bigint();
    const re = new RegExp(`\\b${escapeRegExp(spec.callerTarget)}\\b`, 'i');
    const hitLines = [];
    const callers = new Set();
    for (const file of files) {
      const content = fs.readFileSync(file.fullPath, 'utf8');
      const header = parseNativeHeader(content);
      if (header && header.name.toLowerCase() === spec.callerTarget.toLowerCase()) continue;
      const lines = normalizeNewlines(content).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hitLines.push(`${file.relPath}:${i + 1}:${lines[i].trim()}`);
          if (header) callers.add(header.name);
        }
      }
    }
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const responseText = hitLines.join('\n');
    const args = { root: 'src', pattern: `\\b${spec.callerTarget}\\b` };
    tasks.push(
      aggregateTask(
        'find-callers',
        'Encontrar chamadores/referências',
        [measureCall('local_grep', args, responseText, elapsedMs)],
        true,
        { hitCount: hitLines.length, callers: [...callers].sort() }
      )
    );
  }

  // 4. trace-flow (2 local read_file calls: object + callee)
  {
    const calleeFile = findObjectFileInMirror(files, spec.calleeName, spec.calleeType);
    const callRecords = [];
    let ok = true;
    for (const entry of [
      { file: targetFile, name: spec.objectName },
      { file: calleeFile, name: spec.calleeName },
    ]) {
      const t0 = process.hrtime.bigint();
      const content = entry.file ? fs.readFileSync(entry.file.fullPath, 'utf8') : '';
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      if (!content) ok = false;
      callRecords.push(
        measureCall('local_read_file', { path: entry.file ? `src/${entry.file.relPath}` : '' }, content, elapsedMs)
      );
    }
    tasks.push(
      aggregateTask(
        'trace-flow',
        'Ler objeto + dependência (2 objetos)',
        callRecords,
        ok,
        { objects: [spec.objectName, spec.calleeName] }
      )
    );
  }

  // 5. edit-plan (local read_file + equivalent MCP genexus_edit dryRun=true)
  {
    const t0 = process.hrtime.bigint();
    const content = targetFile ? fs.readFileSync(targetFile.fullPath, 'utf8') : '';
    const partText = content ? extractNativePart(content, spec.objectPart) || '' : '';
    const readMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const callRecords = [
      measureCall('local_read_file', { path: targetFile ? `src/${targetFile.relPath}` : '' }, content, readMs),
    ];

    let verified = false;
    if (options.callTool) {
      const modified = buildEditPreviewSource(partText, spec.editMarker);
      const editArgs = {
        kb: spec.kbAlias,
        name: spec.objectName,
        part: spec.objectPart,
        mode: 'full',
        content: modified,
        dryRun: true,
      };
      const editRes = await options.callTool('genexus_edit', editArgs);
      callRecords.push(measureCall('genexus_edit', editArgs, editRes.text, editRes.elapsedMs));
      const parsed = parseJsonPayload(editRes.text);
      verified = !editRes.isError && (parsed?._meta?.dryRun === true || parsed?.dryRun === true || /dry.?run|preview|plan/i.test(editRes.text));
    }

    tasks.push(
      aggregateTask(
        'edit-plan',
        'Plano de edição (leitura + dryRun)',
        callRecords,
        verified,
        { dryRun: true, target: spec.objectName, hybridWrite: true }
      )
    );
  }

  return { mode: 'mirror', tasks };
}

function pctDelta(before, after) {
  if (!before) return 0;
  return Math.round(((after - before) / before) * 1000) / 10;
}

function compareTaskRuns(mcpRun, mirrorRun) {
  const mirrorById = new Map(mirrorRun.tasks.map((t) => [t.id, t]));
  const rows = mcpRun.tasks.map((mcpTask) => {
    const mirrorTask = mirrorById.get(mcpTask.id);
    const deltaBytes = mirrorTask.totalBytes - mcpTask.totalBytes;
    const deltaTokens = mirrorTask.estTokens - mcpTask.estTokens;
    const deltaPct = pctDelta(mcpTask.totalBytes, mirrorTask.totalBytes);
    return {
      id: mcpTask.id,
      label: mcpTask.label,
      mcpCalls: mcpTask.calls,
      mcpBytes: mcpTask.totalBytes,
      mcpTokens: mcpTask.estTokens,
      mcpMs: mcpTask.elapsedMs,
      mcpVerified: mcpTask.verified,
      mirrorCalls: mirrorTask.calls,
      mirrorBytes: mirrorTask.totalBytes,
      mirrorTokens: mirrorTask.estTokens,
      mirrorMs: mirrorTask.elapsedMs,
      mirrorVerified: mirrorTask.verified,
      sliceBytes: mirrorTask.sliceBytes ?? null,
      sliceTokens: mirrorTask.sliceEstTokens ?? null,
      deltaBytes,
      deltaTokens,
      deltaPct,
    };
  });

  const totals = {
    mcpCalls: rows.reduce((s, r) => s + r.mcpCalls, 0),
    mcpBytes: rows.reduce((s, r) => s + r.mcpBytes, 0),
    mcpTokens: rows.reduce((s, r) => s + r.mcpTokens, 0),
    mirrorCalls: rows.reduce((s, r) => s + r.mirrorCalls, 0),
    mirrorBytes: rows.reduce((s, r) => s + r.mirrorBytes, 0),
    mirrorTokens: rows.reduce((s, r) => s + r.mirrorTokens, 0),
  };
  totals.deltaBytes = totals.mirrorBytes - totals.mcpBytes;
  totals.deltaTokens = totals.mirrorTokens - totals.mcpTokens;
  totals.deltaPct = pctDelta(totals.mcpBytes, totals.mirrorBytes);

  return { rows, totals };
}

function formatSignedPct(value) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(1)}%`;
}

function formatMarkdownTable(comparison) {
  const lines = [
    '| Tarefa | MCP chamadas | MCP bytes | MCP tokens (est.) | Espelho chamadas | Espelho bytes | Espelho tokens (est.) | Variação |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const row of comparison.rows) {
    lines.push(
      `| \`${row.id}\` (${row.label}) | ${row.mcpCalls} | ${row.mcpBytes.toLocaleString('en-US')} | ~${row.mcpTokens.toLocaleString('en-US')} | ${row.mirrorCalls} | ${row.mirrorBytes.toLocaleString('en-US')} | ~${row.mirrorTokens.toLocaleString('en-US')} | ${formatSignedPct(row.deltaPct)} |`
    );
  }
  const t = comparison.totals;
  lines.push(
    `| **Total** | **${t.mcpCalls}** | **${t.mcpBytes.toLocaleString('en-US')}** | **~${t.mcpTokens.toLocaleString('en-US')}** | **${t.mirrorCalls}** | **${t.mirrorBytes.toLocaleString('en-US')}** | **~${t.mirrorTokens.toLocaleString('en-US')}** | **${formatSignedPct(t.deltaPct)}** |`
  );
  return lines.join('\n');
}

function startGatewaySession(publishDir, kbPath, tempRoot) {
  const gatewayExe = path.join(publishDir, 'GxMcp.Gateway.exe');
  const workerExe = path.join(publishDir, 'worker', 'GxMcp.Worker.exe');
  if (!fs.existsSync(gatewayExe)) throw new Error(`Gateway executable not found: ${gatewayExe}`);
  if (!fs.existsSync(workerExe)) throw new Error(`Worker executable not found: ${workerExe}`);

  const logDir = path.join(tempRoot, 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const configObj = {
    ConfigSchemaVersion: 2,
    GatewayMode: 'stdio-isolated',
    GeneXus: {
      InstallationPath: process.env.GX_PATH || DEFAULT_GX_PATH,
      WorkerExecutable: workerExe,
    },
    Server: {
      HttpPort: 0,
      McpStdio: true,
      WorkerSharingMode: 'isolated',
      MaxOpenKbs: 2,
      SessionIdleTimeoutMinutes: 10,
      WorkerIdleTimeoutMinutes: 30,
      EmitStructuredContent: false,
      TerseResponses: true,
    },
    Environment: {
      ResolutionPolicy: 'strict',
      KBs: [{ Alias: 'kb0', Path: kbPath }],
      DefaultKb: 'kb0',
    },
  };

  const configPath = path.join(tempRoot, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(configObj, null, 2), 'utf8');

  const child = spawn(gatewayExe, [], {
    cwd: publishDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GX_CONFIG_PATH: configPath,
      GXMCP_LOG_DIR: logDir,
      GENEXUS_MCP_NO_UPDATE_CHECK: '1',
    },
  });

  const pending = new Map();
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  child.on('exit', (code, signal) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Gateway exited unexpectedly (code=${code}, signal=${signal}). stderr:\n${stderrTail}`));
    }
    pending.clear();
  });

  let reqId = 0;
  function sendRpc(method, params, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      reqId += 1;
      const id = reqId;
      const t0 = process.hrtime.bigint();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timed out after ${timeoutMs}ms for ${method} (id=${id}).`));
      }, timeoutMs);
      pending.set(id, {
        timer,
        resolve: (msg) => {
          const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
          resolve({ msg, elapsedMs });
        },
        reject,
      });
      const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      child.stdin.write(frame + '\n');
    });
  }

  async function callTool(name, args, timeoutMs = 90000) {
    const { msg, elapsedMs } = await sendRpc('tools/call', { name, arguments: args }, timeoutMs);
    if (msg.error) {
      throw new Error(`Tool ${name} RPC error: ${JSON.stringify(msg.error)}`);
    }
    const content = msg.result?.content || [];
    const text = content.length > 0 && typeof content[0].text === 'string' ? content[0].text : '';
    const isError = Boolean(msg.result?.isError);
    return { raw: msg, text, isError, elapsedMs };
  }

  function close() {
    rl.close();
    try {
      child.stdin.end();
    } catch {}
    if (child.pid && !child.killed) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }
  }

  return { sendRpc, callTool, close, logDir };
}

async function waitForIndexReady(callTool, kbAlias, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  const t0 = process.hrtime.bigint();
  while (Date.now() < deadline) {
    const res = await callTool('genexus_lifecycle', { action: 'status', wait: 10, kb: kbAlias }, 60000);
    if (
      !/"indexState"\s*:\s*"(cold|reindexing|indexing)"/i.test(res.text) &&
      !/"status"\s*:\s*"(Cold|Indexing|Running)"/i.test(res.text)
    ) {
      return Number(process.hrtime.bigint() - t0) / 1e6;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`KB index on ${kbAlias} did not become Ready within ${timeoutMs}ms.`);
}

async function runLiveBenchmark(options) {
  const kbPath = assertDisposableKbPath(options.kbPath || DEFAULT_KB_PATH, { checkRealPath: true });
  if (!fs.existsSync(kbPath)) {
    throw new Error(`KB directory not found: ${kbPath}`);
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const publishDir = options.publishDir || path.join(repoRoot, 'publish');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gxmcp-bench-1091-'));
  const mirrorRoot = path.join(tempRoot, 'mirror');
  fs.mkdirSync(mirrorRoot, { recursive: true });

  const session = startGatewaySession(publishDir, kbPath, tempRoot);
  try {
    await session.sendRpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gxmcp-bench-1091', version: '1.0.0' },
    });

    const indexWaitMs = await waitForIndexReady(session.callTool, 'kb0');

    // Measure initial native export (read-only on KB, writes to temp mirrorRoot)
    const exportArgs = {
      kb: 'kb0',
      action: 'export_kb_to_text',
      format: 'native',
      mode: 'all',
      outputPath: mirrorRoot,
      overwrite: true,
    };
    const exportRes = await session.callTool('genexus_io', exportArgs, 180000);
    if (exportRes.isError) {
      throw new Error(`Native export failed: ${exportRes.text}`);
    }
    const exportJson = parseJsonPayload(exportRes.text) || {};
    const { files: exportedFiles } = walkGxFiles(mirrorRoot);
    const totalMirrorBytes = exportedFiles.reduce((sum, f) => sum + fs.statSync(f.fullPath).size, 0);

    const spec = discoverSpecFromMirror(mirrorRoot, {
      kbAlias: 'kb0',
      objectName: options.objectName,
      calleeName: options.calleeName,
      callerTarget: options.callerTarget,
    });

    const mcpRun = await runMcpTasks(session.callTool, spec);
    const mirrorRun = await runLocalMirrorTasks(mirrorRoot, spec, { callTool: session.callTool });

    // Optional bonus probe: genexus_wire action=callers over the exported tree
    let wireCallers = null;
    try {
      const wireArgs = { action: 'callers', target: spec.callerTarget, dir: mirrorRoot, format: 'toon' };
      const wireRes = await session.callTool('genexus_wire', wireArgs, 60000);
      if (!wireRes.isError) {
        const m = measureCall('genexus_wire', wireArgs, wireRes.text, wireRes.elapsedMs);
        wireCallers = {
          bytes: m.totalBytes,
          estTokens: estimateTokens(m.totalBytes),
          elapsedMs: m.elapsedMs,
        };
      }
    } catch {
      wireCallers = null;
    }

    // Optional bonus probe: local file edit + validate_kb_text_files (dry validation, zero KB writes)
    let validateRoundTrip = null;
    try {
      const targetFile = findObjectFileInMirror(exportedFiles, spec.objectName, spec.objectType);
      if (targetFile) {
        const stagingRoot = path.join(tempRoot, 'staging');
        const stagedRel = path.join('src', targetFile.relPath);
        const stagedFull = path.join(stagingRoot, stagedRel);
        fs.mkdirSync(path.dirname(stagedFull), { recursive: true });
        const orig = fs.readFileSync(targetFile.fullPath, 'utf8');
        const patched = orig.replace('#Source\n', `#Source\n${spec.editMarker}\n`);
        fs.writeFileSync(stagedFull, patched, 'utf8');
        const valArgs = {
          kb: 'kb0',
          action: 'validate_kb_text_files',
          format: 'native',
          inputPath: stagingRoot,
        };
        const valRes = await session.callTool('genexus_io', valArgs, 60000);
        const readBytes = byteLength({ name: 'local_read_file', arguments: { path: stagedRel } }) + byteLength(orig);
        const valMeasure = measureCall('genexus_io', valArgs, valRes.text, valRes.elapsedMs);
        validateRoundTrip = {
          isError: valRes.isError,
          totalBytes: readBytes + valMeasure.totalBytes,
          estTokens: estimateTokens(readBytes + valMeasure.totalBytes),
          elapsedMs: valMeasure.elapsedMs,
        };
      }
    } catch {
      validateRoundTrip = null;
    }

    const comparison = compareTaskRuns(mcpRun, mirrorRun);

    return {
      kbPath,
      spec,
      setup: {
        indexWaitMs: Math.round(indexWaitMs),
        exportMs: Math.round(exportRes.elapsedMs),
        exportedObjects: exportJson.exported ?? exportJson.summary?.exported ?? exportedFiles.length,
        gxFiles: exportedFiles.length,
        totalMirrorBytes,
        exportResponseBytes: byteLength(exportRes.text),
      },
      mcpRun,
      mirrorRun,
      comparison,
      wireCallers,
      validateRoundTrip,
    };
  } finally {
    session.close();
    if (!options.keepTemp) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {}
    }
  }
}

function parseCliArgs(argv) {
  const opts = { kbPath: DEFAULT_KB_PATH, json: false, keepTemp: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--kb' && argv[i + 1]) opts.kbPath = argv[++i];
    else if (arg === '--publish' && argv[i + 1]) opts.publishDir = argv[++i];
    else if (arg === '--object' && argv[i + 1]) opts.objectName = argv[++i];
    else if (arg === '--callee' && argv[i + 1]) opts.calleeName = argv[++i];
    else if (arg === '--caller-target' && argv[i + 1]) opts.callerTarget = argv[++i];
    else if (arg === '--out-json' && argv[i + 1]) opts.outJson = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--keep-temp') opts.keepTemp = true;
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = await runLiveBenchmark(opts);
  if (opts.outJson) {
    fs.writeFileSync(opts.outJson, JSON.stringify(report, null, 2), 'utf8');
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`KB: ${report.kbPath}`);
  console.log(
    `Targets: object=${report.spec.objectName} (${report.spec.objectType}/${report.spec.objectPart}), callee=${report.spec.calleeName}, callerTarget=${report.spec.callerTarget}`
  );
  console.log(
    `Native export setup: ${report.setup.gxFiles} .gx files (${report.setup.totalMirrorBytes.toLocaleString('en-US')} bytes) in ${report.setup.exportMs} ms`
  );
  console.log('');
  console.log(formatMarkdownTable(report.comparison));
  if (report.wireCallers) {
    console.log(
      `\nExtra — genexus_wire action=callers (toon): ${report.wireCallers.bytes} bytes (~${report.wireCallers.estTokens} tokens) in ${report.wireCallers.elapsedMs} ms`
    );
  }
  if (report.validateRoundTrip) {
    console.log(
      `Extra — local read + validate_kb_text_files (native): ${report.validateRoundTrip.totalBytes} bytes (~${report.validateRoundTrip.estTokens} tokens, isError=${report.validateRoundTrip.isError}) in ${report.validateRoundTrip.elapsedMs} ms`
    );
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}

module.exports = {
  BYTES_PER_TOKEN,
  assertDisposableKbPath,
  compareTaskRuns,
  discoverSpecFromMirror,
  estimateTokens,
  extractNativePart,
  formatMarkdownTable,
  parseCliArgs,
  runLiveBenchmark,
  runLocalMirrorTasks,
  runMcpTasks,
};
