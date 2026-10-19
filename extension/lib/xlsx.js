/**
 * 极简 xlsx 读取（零依赖，只读「第一个工作表」的单元格文本）。
 * xlsx 本质是一个 ZIP：本地解析出 xl/sharedStrings.xml 与 xl/worksheets/sheet1.xml，
 * 用 DecompressionStream('deflate-raw') 解压后用正则读 XML。
 * 运行环境要求 DecompressionStream（Chrome 103+ / Node 18+）：只在扩展页面（侧边栏）调用，
 * service worker 不引入本模块。ZIP 解析是 I/O 胶水；XML 解码拆成纯函数便于单测。
 */

function u16(dv, off) { return dv.getUint16(off, true); }
function u32(dv, off) { return dv.getUint32(off, true); }

const ENTITY = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** 解码 XML 实体（含数字实体），未知实体原样保留 */
export function unescapeXml(s) {
  return String(s ?? '').replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, (m, g) => {
    if (ENTITY[g]) return ENTITY[g];
    const hex = g[1] === 'x' || g[1] === 'X';
    const code = parseInt(g.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });
}

/** 列名（A/AA/BC）→ 0 基列号 */
export function colIndex(ref) {
  let n = 0;
  for (const c of String(ref || '')) n = n * 26 + (c.toUpperCase().charCodeAt(0) - 64);
  return n - 1;
}

/** sharedStrings.xml → 字符串数组（每个 <si> 里的全部 <t> 拼接） */
export function decodeSharedStrings(xml) {
  const out = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml || ''))) {
    const texts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unescapeXml(x[1]));
    out.push(texts.join(''));
  }
  return out;
}

/** 工作表 XML → 二维数组（按单元格 r="B3" 的列号定位，缺列补空串） */
export function decodeSheet(sharedStrings, xml) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let m;
  while ((m = rowRe.exec(xml || ''))) {
    const cells = [];
    const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cRe.exec(m[1]))) {
      const attrs = cm[1];
      const inner = cm[2] || '';
      const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const idx = refM ? colIndex(refM[1]) : cells.length;
      const tM = /\bt="([^"]+)"/.exec(attrs);
      const t = tM ? tM[1] : '';
      let val = '';
      if (t === 'inlineStr') {
        val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unescapeXml(x[1])).join('');
      } else {
        const vM = /<v>([\s\S]*?)<\/v>/.exec(inner);
        if (vM) val = t === 's' ? (sharedStrings[Number(vM[1])] || '') : unescapeXml(vM[1]);
      }
      if (idx >= 0) cells[idx] = val;
    }
    const arr = [];
    for (let i = 0; i < cells.length; i++) arr.push(cells[i] == null ? '' : cells[i]);
    rows.push(arr);
  }
  return rows;
}

/** 解压单个 ZIP 条目（method 0=store / 8=deflate-raw） */
async function inflate(entry) {
  if (entry.method === 0) return entry.data;
  if (entry.method !== 8) throw new Error(`xlsx 内含不支持的压缩方式（method=${entry.method}）`);
  const stream = new Response(entry.data).body.pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function entryText(entry) {
  return new TextDecoder().decode(await inflate(entry));
}

/** 扫中央目录，返回 { 文件名: { method, data } }；entry.data 为压缩后的原始字节 */
async function readZipEntries(buf) {
  const dv = new DataView(buf);
  const len = buf.byteLength;
  let eocd = -1;
  for (let i = len - 22; i >= Math.max(0, len - 22 - 65535); i--) {
    if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（未找到 ZIP 目录）');
  const count = u16(dv, eocd + 10);
  let off = u32(dv, eocd + 16);
  const entries = {};
  for (let n = 0; n < count && off + 46 <= len; n++) {
    if (u32(dv, off) !== 0x02014b50) break;
    const method = u16(dv, off + 10);
    const compSize = u32(dv, off + 20);
    const nameLen = u16(dv, off + 28);
    const extraLen = u16(dv, off + 30);
    const commentLen = u16(dv, off + 32);
    const localOff = u32(dv, off + 42);
    const name = new TextDecoder().decode(new Uint8Array(buf, off + 46, nameLen));
    // 本地头的文件名/扩展区长度可能与中央目录不同，必须按本地头计算数据起点
    const lNameLen = u16(dv, localOff + 26);
    const lExtraLen = u16(dv, localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    entries[name] = { method, data: new Uint8Array(buf, dataStart, compSize) };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * 读 xlsx → 二维数组（只取第一个工作表）。
 * @param {ArrayBuffer} arrayBuffer 文件原始字节
 */
export async function readXlsxRows(arrayBuffer) {
  const entries = await readZipEntries(arrayBuffer);
  const sheetName = Object.keys(entries)
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)/)[1]))[0];
  if (!sheetName) throw new Error('xlsx 中没有找到工作表');
  const shared = entries['xl/sharedStrings.xml']
    ? decodeSharedStrings(await entryText(entries['xl/sharedStrings.xml']))
    : [];
  const rows = decodeSheet(shared, await entryText(entries[sheetName]));
  return rows.filter((r) => r.some((v) => v !== ''));
}
