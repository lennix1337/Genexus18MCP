'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const manifest = path.join(__dirname, '../src/nexus-ide/package.json');

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_LENGTH = 0xffff;
const CD_HEADER_SIZE = 46;

function listZipEntries(zipPath) {
  let buf;
  try {
    buf = fs.readFileSync(zipPath);
  } catch (err) {
    throw new Error(`Unable to read ZIP archive '${zipPath}': ${err.message}`, { cause: err });
  }
  if (buf.length < EOCD_MIN_SIZE) {
    throw new Error(`Invalid ZIP archive '${zipPath}': file is too small (${buf.length} bytes).`);
  }

  const minOffset = Math.max(0, buf.length - EOCD_MIN_SIZE - MAX_COMMENT_LENGTH);
  let eocdOffset = -1;
  for (let offset = buf.length - EOCD_MIN_SIZE; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + EOCD_MIN_SIZE + commentLen === buf.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Invalid ZIP archive '${zipPath}': End of Central Directory record not found.`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error(`Invalid ZIP archive '${zipPath}': ZIP64 archives are not supported.`);
  }
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOffset) {
    throw new Error(`Invalid ZIP archive '${zipPath}': Central Directory exceeds archive bounds.`);
  }

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + CD_HEADER_SIZE > cdEnd) {
      throw new Error(`Invalid ZIP archive '${zipPath}': truncated Central Directory header at entry ${i}.`);
    }
    if (buf.readUInt32LE(pos) !== CD_SIGNATURE) {
      throw new Error(`Invalid ZIP archive '${zipPath}': invalid Central Directory signature at entry ${i}.`);
    }
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const nameStart = pos + CD_HEADER_SIZE;
    const nextPos = nameStart + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) {
      throw new Error(`Invalid ZIP archive '${zipPath}': truncated Central Directory metadata at entry ${i}.`);
    }
    entries.push(buf.subarray(nameStart, nameStart + nameLen).toString('utf8').replace(/\\/g, '/'));
    pos = nextPos;
  }
  return entries;
}

function buildMinimalZip(entryNames, comment = '') {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);
    localParts.push(localHeader);

    const cdHeader = Buffer.alloc(CD_HEADER_SIZE + nameBuf.length);
    cdHeader.writeUInt32LE(CD_SIGNATURE, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, CD_HEADER_SIZE);
    cdParts.push(cdHeader);

    offset += localHeader.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const commentBuf = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(EOCD_MIN_SIZE + commentBuf.length);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  commentBuf.copy(eocd, EOCD_MIN_SIZE);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function checkManifest(pkg) {
  assert.equal(Object.hasOwn(pkg, 'dependencies'), false);
  assert.equal(Object.hasOwn(pkg, 'optionalDependencies'), false);
}
function checkFiles(files) {
  for (const file of ['extension/resources/mermaid.min.js', 'extension/resources/THIRD-PARTY-NOTICES.txt']) assert.ok(files.includes(file), `missing ${file}`);
  assert.equal(files.some(file => /^extension\/vendor\//.test(file)), false);
  assert.equal(files.some(file => /(^|\/)node_modules(\/|$)/.test(file)), false);
}
test('extension has no unpackaged runtime dependencies', () => {
  checkManifest(JSON.parse(fs.readFileSync(manifest, 'utf8')));
  for (const key of ['dependencies', 'optionalDependencies']) assert.throws(() => checkManifest({ [key]: {} }));
});
test('VSIX content guard rejects missing and forbidden entries', () => {
  const files = ['extension/resources/mermaid.min.js', 'extension/resources/THIRD-PARTY-NOTICES.txt'];
  checkFiles(files);
  for (const file of files) assert.throws(() => checkFiles(files.filter(f => f !== file)));
  for (const file of ['extension/vendor/x', 'extension/node_modules/x']) assert.throws(() => checkFiles([...files, file]));
});
test('ZIP reader lists normalized entries with archive comments and rejects invalid archives', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-vsix-zip-'));
  try {
    const validZip = path.join(tmpDir, 'valid.vsix');
    const rawEntries = [
      'extension\\resources\\mermaid.min.js',
      'extension/resources/THIRD-PARTY-NOTICES.txt',
      'extension/package.json',
    ];
    fs.writeFileSync(validZip, buildMinimalZip(rawEntries, 'packaged archive comment'));
    const listed = listZipEntries(validZip);
    assert.deepEqual(listed, [
      'extension/resources/mermaid.min.js',
      'extension/resources/THIRD-PARTY-NOTICES.txt',
      'extension/package.json',
    ]);
    checkFiles(listed);

    const missingZip = path.join(tmpDir, 'does-not-exist.vsix');
    assert.throws(() => listZipEntries(missingZip), /Unable to read ZIP archive/);

    const notZip = path.join(tmpDir, 'not-a-zip.vsix');
    fs.writeFileSync(notZip, Buffer.from('not a valid zip archive payload'));
    assert.throws(() => listZipEntries(notZip), /End of Central Directory record not found/);

    const truncatedZip = path.join(tmpDir, 'truncated.vsix');
    const validBuf = buildMinimalZip(rawEntries);
    fs.writeFileSync(truncatedZip, validBuf.subarray(0, 10));
    assert.throws(() => listZipEntries(truncatedZip), /file is too small/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('VSIX contains vendored resources and no dependencies', { skip: !process.env.NEXUS_VSIX }, () => {
  checkFiles(listZipEntries(process.env.NEXUS_VSIX));
});
