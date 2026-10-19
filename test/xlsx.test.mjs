/**
 * xlsx 读取测试：XML 解码为纯函数直接测；readXlsxRows 用「store 方式」的合成 ZIP 端到端跑一遍
 * （不依赖真实 xlsx 文件，也不依赖 DecompressionStream——store 条目直接返回原始字节）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { unescapeXml, colIndex, decodeSharedStrings, decodeSheet, readXlsxRows } from '../extension/lib/xlsx.js';

test('unescapeXml：五类实体与数字实体', () => {
  assert.equal(unescapeXml('a&amp;b&lt;c&gt;d&quot;e&apos;f'), 'a&b<c>d"e\'f');
  assert.equal(unescapeXml('&#65;&#x42;'), 'AB');
  assert.equal(unescapeXml('原样&unknown;保留'), '原样&unknown;保留');
});

test('colIndex：单字母与多字母列名', () => {
  assert.equal(colIndex('A'), 0);
  assert.equal(colIndex('B'), 1);
  assert.equal(colIndex('Z'), 25);
  assert.equal(colIndex('AA'), 26);
  assert.equal(colIndex('AB'), 27);
});

test('decodeSharedStrings：每个 si 的全部 t 拼接（含富文本分片）', () => {
  const xml = '<sst><si><t>Hello</t></si><si><r><t>富</t></r><r><t>文本</t></r></si><si><t xml:space="preserve"> 空格 </t></si></sst>';
  assert.deepEqual(decodeSharedStrings(xml), ['Hello', '富文本', ' 空格 ']);
  assert.deepEqual(decodeSharedStrings(''), []);
});

test('decodeSheet：共享串/内联串/数字/稀疏列补齐', () => {
  const shared = ['B 列', 'C 列'];
  const xml = '<sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="inlineStr"><is><t>内联</t></is></c><c r="B2"><v>42</v></c></row>'
    + '</sheetData>';
  assert.deepEqual(decodeSheet(shared, xml), [
    ['B 列', '', 'C 列'],
    ['内联', '42'],
  ]);
});

// ---- 合成一个 store 方式的 ZIP，端到端验证 readXlsxRows 的 ZIP 解析 ----

function crc32(buf) {
  return zlib.crc32 ? zlib.crc32(buf) : 0; // Node 22.2+ 提供 zlib.crc32
}

function makeZip(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = enc.encode(name);
    const data = enc.encode(content);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0, true);
    local.setUint16(8, 0, true); // method 0 = store
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBuf.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBuf, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0, true);
    cd.setUint16(10, 0, true); // method 0
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBuf.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdSize = central.reduce((n, a) => n + a.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, Object.keys(files).length, true);
  eocd.setUint16(10, Object.keys(files).length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, offset, true);
  const parts = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const total = parts.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of parts) { out.set(a, p); p += a.length; }
  return out.buffer;
}

test('readXlsxRows：解析合成 xlsx（含 sharedStrings 与 inlineStr），过滤空行', async () => {
  const shared = '<sst><si><t>Type</t></si><si><t>URL</t></si><si><t>profile</t></si><si><t>https://a.com/x</t></si></sst>';
  const sheet = '<sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>'
    + '<row r="3"></row>'
    + '</sheetData>';
  const buf = makeZip({
    'xl/sharedStrings.xml': shared,
    'xl/worksheets/sheet1.xml': sheet,
    '[Content_Types].xml': '<Types/>',
  });
  const rows = await readXlsxRows(buf);
  assert.deepEqual(rows, [['Type', 'URL'], ['profile', 'https://a.com/x']]);
});

test('readXlsxRows：非 ZIP 字节报错', async () => {
  await assert.rejects(() => readXlsxRows(new ArrayBuffer(64)), /不是有效的 xlsx/);
});
