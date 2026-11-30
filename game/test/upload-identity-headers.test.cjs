const assert = require('node:assert/strict');
const { transformSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const { validateHeaderValue } = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const filename = path.join(__dirname, '../server/upload-identity-headers.ts');
const { code } = transformSync(readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs' });
const nameHeader = 'X-Screencapture-Server-Name';
const uploadUrl = 'https://uploads.example.com/capture';

function loadCreateUploadHeaders(convars) {
  const module = { exports: {} };
  runInNewContext(
    code,
    {
      module,
      Headers,
      URL,
      GetConvar: (name, fallback) => convars[name] ?? fallback,
      GetCurrentResourceName: () => 'screencapture',
      GetResourceMetadata: () => '1.0.0',
    },
    { filename },
  );
  return module.exports.createUploadHeaders;
}

test('server names retain ASCII bases and punctuation while stripping non-printable characters', () => {
  const malformed = Buffer.from([0xff, 0x80]).toString('utf8');
  const createUploadHeaders = loadCreateUploadHeaders({
    sv_projectName: `  Caf\u00e9  A\u030angstro\u0308m [RP]! 🎮 東京\r\n\t\x00\x7f\x85\ud800${malformed}  `,
    sv_hostname: 'Unused hostname',
  });
  const headers = createUploadHeaders(uploadUrl);

  assert.equal(headers[nameHeader], 'Cafe Angstrom [RP]!');
  validateHeaderValue(nameHeader, headers[nameHeader]);
});

test('an empty sanitized project name falls back to the sanitized hostname', () => {
  const createUploadHeaders = loadCreateUploadHeaders({ sv_projectName: '🎮', sv_hostname: 'Bla\u030abaer RP' });
  assert.equal(createUploadHeaders(uploadUrl)[nameHeader], 'Blabaer RP');

  const createHeadersWithoutName = loadCreateUploadHeaders({ sv_projectName: '🎮', sv_hostname: '東京' });
  assert.equal(Object.hasOwn(createHeadersWithoutName(uploadUrl), nameHeader), false);
});

test('custom server names override the default case-insensitively and are sanitized', () => {
  const createUploadHeaders = loadCreateUploadHeaders({ sv_projectName: 'Default' });
  const headers = createUploadHeaders(uploadUrl, [
    ['x-screencapture-server-name', 'Montr\u00e9al 🎮'],
    ['X-Custom', ' Keep  spaces '],
  ]);

  assert.equal(headers[nameHeader], 'Montreal');
  assert.equal(Object.hasOwn(headers, 'x-screencapture-server-name'), false);
  assert.equal(headers['X-Custom'], ' Keep  spaces ');
  assert.equal(Object.hasOwn(createUploadHeaders(uploadUrl, { [nameHeader]: '🎮' }), nameHeader), false);
});

test('explicit server names are sanitized with automatic identity headers disabled', () => {
  const createUploadHeaders = loadCreateUploadHeaders({ screencapture_upload_identity_headers: 'false' });
  const customHeaders = new Headers({ [nameHeader]: 'Qu\u00e9bec' });
  const headers = createUploadHeaders(uploadUrl, customHeaders);

  assert.equal(headers[nameHeader], 'Quebec');
  assert.equal(customHeaders.get(nameHeader), 'Qu\u00e9bec');
  assert.deepEqual(Object.keys(headers), [nameHeader]);
  assert.deepEqual(Object.keys(createUploadHeaders(uploadUrl)), []);
});
