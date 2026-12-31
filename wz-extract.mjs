#!/usr/bin/env node
/**
 * WZ (PKG1) extractor for MapleStory v83 and for the 64-bit clients (made for v273), pure Node.js (no dependencies).
 * Which of the two a file is, is found out by itself. Both come out in the one shape below.
 *
 * A 64-bit client has a folder for each file (UI/UI.wz, UI/UI_000.wz, ...) and keeps nearly every picture apart, in the
 * folder's _Canvas (UI/_Canvas/_Canvas_000.wz, ...): the canvas itself is one pixel and says where its picture is
 * (_outlink, _inlink). Those are followed here, so a canvas comes out with its own picture and size, as in v83. One
 * whose file isn't there comes out without a picture, with `_missing` saying where it should have been.
 *
 * Output keeps the WZ directory tree, one JSON per .img plus one PNG per canvas:
 *   assets/Character/00002000.img.json
 *   assets/Character/00002000.img/stand1/0/body.png
 *   assets/Map/Map/Map1/100000000.img.json
 *   assets/Sound/Bgm00.img/FloralLife.mp3
 *
 * JSON node shapes:
 *   canvas  -> { "_canvas": "<png path relative to assets/>", "_w", "_h", ...child props }
 *   vector  -> [x, y]
 *   uol     -> { "_uol": "../relative/path" }
 *   sound   -> { "_sound": "<file path relative to assets/>" }
 *   convex  -> [[x,y], ...]
 *   raw     -> { "_raw": "<file path>", ...child props } (64-bit: skeletons and the like; a video has "_video")
 *
 * Usage: node tools/wz-extract.mjs <wzDir> <outDir> [Character Map ...] [--json-only] [--only=sub/path]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- key
function loadKey() {
  const candidates = [
    path.join(__dirname, 'key_gms.bin'),
    path.join(__dirname, '../../NoLifeWzToNx/Keys.cpp'),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    if (p.endsWith('.bin')) return fs.readFileSync(p);
    const src = fs.readFileSync(p, 'utf8');
    const i = src.indexOf('key_gms[');
    const body = src.slice(src.indexOf('{', i) + 1, src.indexOf('}', i));
    const bytes = Buffer.from(body.match(/0x[0-9a-fA-F]{1,2}/g).map((h) => parseInt(h, 16)));
    fs.writeFileSync(path.join(__dirname, 'key_gms.bin'), bytes); // cache for next run
    return bytes;
  }
  throw new Error('key_gms not found (expected tools/key_gms.bin or NoLifeWzToNx/Keys.cpp)');
}
const GMS_KEY = loadKey(), NO_KEY = Buffer.alloc(GMS_KEY.length);
let KEY = GMS_KEY;   // the one the file being read has its texts under (the 64-bit clients: none)

// ---------------------------------------------------------------- PNG / pixel decode
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const c5 = (v) => (v << 3) | (v >> 2);
const c6 = (v) => (v << 2) | (v >> 4);

function rgb565(v, out, o) {
  out[o] = c5((v >> 11) & 31); out[o + 1] = c6((v >> 5) & 63); out[o + 2] = c5(v & 31); out[o + 3] = 255;
}

function decodeDXT(w, h, src, dxt5) {
  const out = Buffer.alloc(w * h * 4);
  const col = new Uint8Array(16), alpha = new Uint8Array(16);
  let p = 0;
  for (let by = 0; by < h; by += 4) {
    for (let bx = 0; bx < w; bx += 4) {
      if (dxt5) {
        const a0 = src[p], a1 = src[p + 1];
        const tbl = [a0, a1];
        if (a0 > a1) for (let i = 1; i < 7; i++) tbl.push(((7 - i) * a0 + i * a1) / 7 | 0);
        else { for (let i = 1; i < 5; i++) tbl.push(((5 - i) * a0 + i * a1) / 5 | 0); tbl.push(0, 255); }
        let bits = 0n;
        for (let i = 0; i < 6; i++) bits |= BigInt(src[p + 2 + i]) << BigInt(8 * i);
        for (let i = 0; i < 16; i++) alpha[i] = tbl[Number((bits >> BigInt(3 * i)) & 7n)];
      } else {
        for (let i = 0; i < 8; i++) {
          alpha[i * 2] = (src[p + i] & 0xf) * 17; alpha[i * 2 + 1] = (src[p + i] >> 4) * 17;
        }
      }
      p += 8;
      const v0 = src[p] | (src[p + 1] << 8), v1 = src[p + 2] | (src[p + 3] << 8);
      const pal = Buffer.alloc(16);
      rgb565(v0, pal, 0); rgb565(v1, pal, 4);
      for (let c = 0; c < 3; c++) {
        pal[8 + c] = (2 * pal[c] + pal[4 + c]) / 3 | 0;
        pal[12 + c] = (pal[c] + 2 * pal[4 + c]) / 3 | 0;
      }
      const idx = src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24);
      p += 8;
      for (let i = 0; i < 16; i++) col[i] = (idx >>> (2 * i)) & 3;
      for (let py = 0; py < 4; py++) for (let px = 0; px < 4; px++) {
        const x = bx + px, y = by + py;
        if (x >= w || y >= h) continue;
        const o = (y * w + x) * 4, i = py * 4 + px, c = col[i] * 4;
        out[o] = pal[c]; out[o + 1] = pal[c + 1]; out[o + 2] = pal[c + 2]; out[o + 3] = alpha[i];
      }
    }
  }
  return out;
}

function decodeDXT1(w, h, src) {
  const out = Buffer.alloc(w * h * 4), pal = Buffer.alloc(16);
  for (let by = 0, p = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += 8) {
    const v0 = src[p] | (src[p + 1] << 8), v1 = src[p + 2] | (src[p + 3] << 8);
    rgb565(v0, pal, 0); rgb565(v1, pal, 4);
    for (let c = 0; c < 3; c++) {
      pal[8 + c] = v0 > v1 ? (2 * pal[c] + pal[4 + c]) / 3 | 0 : (pal[c] + pal[4 + c]) >> 1;
      pal[12 + c] = v0 > v1 ? (pal[c] + 2 * pal[4 + c]) / 3 | 0 : 0;
    }
    pal[11] = 255; pal[15] = v0 > v1 ? 255 : 0;
    const idx = src.readUInt32LE(p + 4);
    for (let i = 0; i < 16; i++) {
      const x = bx + (i & 3), y = by + (i >> 2);
      if (x < w && y < h) pal.copy(out, (y * w + x) * 4, ((idx >>> (2 * i)) & 3) * 4, ((idx >>> (2 * i)) & 3) * 4 + 4);
    }
  }
  return out;
}

// BC7: every block of 4 by 4 says which of eight ways it is packed. [colour sets, partition bits, turn bits, index choice,
// colour bits, solid bits, a last bit each, a last bit shared, index bits, second index bits]
const BC7 = [[3, 4, 0, 0, 4, 0, 1, 0, 3, 0], [2, 6, 0, 0, 6, 0, 0, 1, 3, 0], [3, 6, 0, 0, 5, 0, 0, 0, 2, 0], [2, 6, 0, 0, 7, 0, 1, 0, 2, 0],
  [1, 0, 2, 1, 5, 6, 0, 0, 2, 3], [1, 0, 2, 0, 7, 8, 0, 0, 2, 2], [1, 0, 0, 0, 7, 7, 1, 0, 4, 0], [2, 6, 0, 0, 5, 5, 1, 0, 2, 0]];
const BC7_W = { 2: [0, 21, 43, 64], 3: [0, 9, 18, 27, 37, 46, 55, 64], 4: [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64] };
// which set each of the 16 points takes, for two sets (a bit a point) and for three (two bits a point)
const BC7_P2 = [0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
  0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
  0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a, 0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660,
  0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c, 0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22];
const BC7_P3 = [0xaa685050, 0x6a5a5040, 0x5a5a4200, 0x5450a0a8, 0xa5a50000, 0xa0a05050, 0x5555a0a0, 0x5a5a5050, 0xaa550000, 0xaa555500, 0xaaaa5500, 0x90909090,
  0x94949494, 0xa4a4a4a4, 0xa9a59450, 0x2a0a4250, 0xa5945040, 0x0a425054, 0xa5a5a500, 0x55a0a0a0, 0xa8a85454, 0x6a6a4040, 0xa4a45000, 0x1a1a0500,
  0x0050a4a4, 0xaaa59090, 0x14696914, 0x69691400, 0xa08585a0, 0xaa821414, 0x50a4a450, 0x6a5a0200, 0xa9a58000, 0x5090a0a8, 0xa8a09050, 0x24242424,
  0x00aa5500, 0x24924924, 0x24499224, 0x50a50a50, 0x500aa550, 0xaaaa4444, 0x66660000, 0xa5a0a5a0, 0x50a050a0, 0x69286928, 0x44aaaa44, 0x66666600,
  0xaa444444, 0x54a854a8, 0x95809580, 0x96969600, 0xa85454a8, 0x80959580, 0xaa141414, 0x96960000, 0xaaaa1414, 0xa05050a0, 0xa0a5a5a0, 0x96000000,
  0x40804080, 0xa9a8a9a8, 0xaaaaaa44, 0x2a4a5254];
// the point of the second set (of two), and of the second and third (of three), whose index is a bit shorter
const BC7_A2 = [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
  15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15];
const BC7_A3B = [3, 3, 15, 15, 8, 3, 15, 15, 8, 8, 6, 6, 6, 5, 3, 3, 3, 3, 8, 15, 3, 3, 6, 10, 5, 8, 8, 6, 8, 5, 15, 15,
  8, 15, 3, 5, 6, 10, 8, 15, 15, 3, 15, 5, 15, 15, 15, 15, 3, 15, 5, 5, 5, 8, 5, 10, 5, 10, 8, 13, 15, 12, 3, 3];
const BC7_A3C = [15, 8, 8, 3, 15, 15, 3, 8, 15, 15, 15, 15, 15, 15, 15, 8, 15, 8, 15, 3, 15, 8, 15, 8, 3, 15, 6, 10, 15, 15, 10, 8,
  15, 3, 15, 10, 10, 8, 9, 10, 6, 15, 8, 15, 3, 6, 6, 8, 15, 3, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 3, 15, 15, 8];

function decodeBC7(w, h, src) {
  const out = Buffer.alloc(w * h * 4), e = new Uint8Array(24), idx = new Uint8Array(16), idx2 = new Uint8Array(16);
  let at = 0;
  const bits = (n) => { let v = 0; for (let i = 0; i < n; i++, at++) v |= ((src[at >> 3] >> (at & 7)) & 1) << i; return v; };
  for (let by = 0, p = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += 16) {
    at = p * 8;
    let mode = 0; while (mode < 8 && !bits(1)) mode++;
    if (mode === 8) continue;   // (not a block: nothing is drawn)
    const [sets, pb, rb, sb, cb, ab, each, shared, ib, ib2] = BC7[mode];
    const part = bits(pb), turn = bits(rb), swap = bits(sb), ends = sets * 2;
    for (let c = 0; c < 3; c++) for (let i = 0; i < ends; i++) e[i * 4 + c] = bits(cb);
    for (let i = 0; i < ends; i++) e[i * 4 + 3] = ab ? bits(ab) : 255;
    let c8 = cb, a8 = ab;
    if (each || shared) {
      const last = []; for (let i = 0; i < (each ? ends : sets); i++) last.push(bits(1));
      for (let i = 0; i < ends; i++) { const l = last[each ? i : i >> 1]; for (let c = 0; c < 3; c++) e[i * 4 + c] = (e[i * 4 + c] << 1) | l; if (ab) e[i * 4 + 3] = (e[i * 4 + 3] << 1) | l; }
      c8++; if (ab) a8++;
    }
    for (let i = 0; i < ends; i++) {
      for (let c = 0; c < 3; c++) { const v = e[i * 4 + c] << (8 - c8); e[i * 4 + c] = v | (v >> c8); }
      if (ab) { const v = e[i * 4 + 3] << (8 - a8); e[i * 4 + 3] = v | (v >> a8); }
    }
    const setOf = (i) => (sets === 1 ? 0 : sets === 2 ? (BC7_P2[part] >> i) & 1 : (BC7_P3[part] >>> (2 * i)) & 3);
    const short = (i) => i === 0 || (sets === 2 && i === BC7_A2[part]) || (sets === 3 && (i === BC7_A3B[part] || i === BC7_A3C[part]));
    for (let i = 0; i < 16; i++) idx[i] = bits(short(i) ? ib - 1 : ib);
    if (ib2) for (let i = 0; i < 16; i++) idx2[i] = bits(i ? ib2 : ib2 - 1);
    for (let i = 0; i < 16; i++) {
      const x = bx + (i & 3), y = by + (i >> 2);
      if (x >= w || y >= h) continue;
      const a = setOf(i) * 8, b = a + 4, o = (y * w + x) * 4;
      let wc = BC7_W[ib][idx[i]], wa = wc;
      if (ib2) { wa = BC7_W[ib2][idx2[i]]; if (swap) [wc, wa] = [wa, wc]; }
      for (let c = 0; c < 4; c++) { const t = c === 3 ? wa : wc; out[o + c] = ((64 - t) * e[a + c] + t * e[b + c] + 32) >> 6; }
      if (turn) { const t = out[o + 3]; out[o + 3] = out[o + turn - 1]; out[o + turn - 1] = t; }
    }
  }
  return out;
}

/** Returns RGBA buffer or null. format = fmt + fmt2 as stored in WZ. */
function decodePixels(w, h, fmt, px) {
  const n = w * h;
  const out = Buffer.alloc(n * 4);
  switch (fmt) {
    case 1: // BGRA4444
      for (let i = 0; i < n; i++) {
        const lo = px[i * 2], hi = px[i * 2 + 1];
        out[i * 4] = (hi & 15) * 17; out[i * 4 + 1] = (lo >> 4) * 17; out[i * 4 + 2] = (lo & 15) * 17; out[i * 4 + 3] = (hi >> 4) * 17;
      }
      return out;
    case 2: // BGRA8888
      for (let i = 0; i < n; i++) {
        out[i * 4] = px[i * 4 + 2]; out[i * 4 + 1] = px[i * 4 + 1]; out[i * 4 + 2] = px[i * 4]; out[i * 4 + 3] = px[i * 4 + 3];
      }
      return out;
    case 257: // ARGB1555
      for (let i = 0; i < n; i++) {
        const v = px[i * 2] | (px[i * 2 + 1] << 8);
        out[i * 4] = c5((v >> 10) & 31); out[i * 4 + 1] = c5((v >> 5) & 31); out[i * 4 + 2] = c5(v & 31); out[i * 4 + 3] = v & 0x8000 ? 255 : 0;
      }
      return out;
    case 2304: // A8: how solid each point of a white picture is
      for (let i = 0; i < n; i++) { out.fill(255, i * 4, i * 4 + 3); out[i * 4 + 3] = px[i]; }
      return out;
    case 2562: // RGBA1010102
      for (let i = 0; i < n; i++) {
        const v = px.readUInt32LE(i * 4);
        out[i * 4] = (v & 1023) >> 2; out[i * 4 + 1] = ((v >>> 10) & 1023) >> 2; out[i * 4 + 2] = ((v >>> 20) & 1023) >> 2; out[i * 4 + 3] = (v >>> 30) * 85;
      }
      return out;
    case 4097: return decodeDXT1(w, h, px);
    case 4098: return decodeBC7(w, h, px);
    case 4100: // RGBA, a float each
      for (let i = 0; i < n * 4; i++) out[i] = Math.max(0, Math.min(255, Math.round(px.readFloatLE(i * 4) * 255)));
      return out;
    case 3: // DXT3 grayscale (rare)
    case 1026: return decodeDXT(w, h, px, false);
    case 2050: return decodeDXT(w, h, px, true);
    case 513: // RGB565
      for (let i = 0; i < n; i++) rgb565(px[i * 2] | (px[i * 2 + 1] << 8), out, i * 4);
      return out;
    case 517: { // RGB565, one value per 16x16 block
      const bw = Math.ceil(w / 16);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const b = ((y >> 4) * bw + (x >> 4)) * 2;
        rgb565(px[b] | (px[b + 1] << 8), out, (y * w + x) * 4);
      }
      return out;
    }
    default: return null;
  }
}
const BPP = { 1: 2, 2: 4, 3: 1, 257: 2, 513: 2, 517: 2 / 256, 1026: 1, 2050: 1, 2304: 1, 2562: 4, 4097: 0.5, 4098: 1, 4100: 16 };
const BLOCKS = new Set([3, 1026, 2050, 4097, 4098]);   // (kept in blocks of 4 by 4: a picture's edges are filled up to one)
const sizeOf = (w, h, fmt) => Math.ceil((BLOCKS.has(fmt) ? Math.ceil(w / 4) * Math.ceil(h / 4) * 16 : w * h) * (BPP[fmt] ?? 4));

// ---------------------------------------------------------------- WZ reader
class Reader {
  constructor(buf, start) { this.b = buf; this.pos = 0; this.start = start; }
  u8() { return this.b[this.pos++]; }
  i8() { return this.b.readInt8(this.pos++); }
  u16() { const v = this.b.readUInt16LE(this.pos); this.pos += 2; return v; }
  i16() { const v = this.b.readInt16LE(this.pos); this.pos += 2; return v; }
  u32() { const v = this.b.readUInt32LE(this.pos); this.pos += 4; return v; }
  i32() { const v = this.b.readInt32LE(this.pos); this.pos += 4; return v; }
  f32() { const v = this.b.readFloatLE(this.pos); this.pos += 4; return v; }
  f64() { const v = this.b.readDoubleLE(this.pos); this.pos += 8; return v; }
  cint() { const v = this.i8(); return v === -128 ? this.i32() : v; }
  clong() { const v = this.i8(); if (v !== -128) return v; const r = Number(this.b.readBigInt64LE(this.pos)); this.pos += 8; return r; }

  str() {
    const s = this.i8();
    if (s === 0) return '';
    if (s > 0) { // UTF-16
      const len = s === 127 ? this.i32() : s;
      let mask = 0xaaaa, out = '';
      for (let i = 0; i < len; i++) {
        let c = this.u16() ^ mask ^ (KEY[i * 2] | (KEY[i * 2 + 1] << 8));
        mask = (mask + 1) & 0xffff;
        out += String.fromCharCode(c);
      }
      return out;
    }
    const len = s === -128 ? this.i32() : -s;
    let mask = 0xaa, out = '';
    for (let i = 0; i < len; i++) {
      out += String.fromCharCode(this.u8() ^ mask ^ KEY[i]);
      mask = (mask + 1) & 0xff;
    }
    return out;
  }
  strAt(off) { const save = this.pos; this.pos = off; const s = this.str(); this.pos = save; return s; }
  /** String block inside an .img: inline (0x00/0x73) or offset ref (0x01/0x1B) relative to img start. */
  strBlock(imgOff) {
    const t = this.u8();
    if (t === 0x00 || t === 0x73) return this.str();
    if (t === 0x01 || t === 0x1b) return this.strAt(imgOff + this.i32());
    throw new Error(`bad string block 0x${t.toString(16)} @${this.pos - 1}`);
  }
}

function versionHash(v) {
  let h = 0;
  for (const c of String(v)) h = (Math.imul(h, 32) + c.charCodeAt(0) + 1) >>> 0;
  const enc = (0xff ^ (h >>> 24) ^ ((h >>> 16) & 0xff) ^ ((h >>> 8) & 0xff) ^ (h & 0xff)) & 0xff;
  return { h, enc };
}

const READABLE = /^[\x20-\x7e\u0100-\uffff]+$/;   // (under the wrong key a name has letters no name has)

const HEAD = 1 << 20;

class WzFile {
  /** headOnly: just the list of what is in it is read (a client's picture files are gigabytes together). */
  constructor(file, headOnly = false) {
    this.file = file;
    this.size = fs.statSync(file).size;
    if (headOnly && this.size > HEAD) { const fd = fs.openSync(file); this.buf = Buffer.alloc(HEAD); fs.readSync(fd, this.buf, 0, HEAD, 0); fs.closeSync(fd); } else this.buf = fs.readFileSync(file);
    if (this.buf.toString('ascii', 0, 4) !== 'PKG1') throw new Error('not PKG1');
    this.start = this.buf.readUInt32LE(12);
    this.r = new Reader(this.buf, this.start);
    this.enc = this.buf.readUInt16LE(this.start);
    for (KEY of [GMS_KEY, NO_KEY]) if (this._detectVersion()) { this.key = KEY; return; }
    throw new Error('could not detect WZ version');
  }
  _offset(posOfField, stored) {
    let h = (~(posOfField - this.start)) >>> 0;
    h = Math.imul(h, this.hash) >>> 0;
    h = (h - 0x581c3f6d) >>> 0;
    const s = h & 0x1f;
    h = ((h << s) | (h >>> (32 - s))) >>> 0;
    return ((h ^ stored) + this.start * 2) >>> 0;
  }
  _detectVersion() {
    for (let v = 1; v < 1000; v++) {
      const { h, enc } = versionHash(v);
      if (enc !== this.enc) continue;
      this.hash = h;
      try {
        const entries = this.readDir(this.start + 2);
        // (a 64-bit client's UI.wz only names the folders beside it: nothing in it is read)
        if (entries.length && entries.every((e) => e.type === 3 && !e.size && READABLE.test(e.name)) && this.buf.length < 65536) { this.version = v; this.index = true; return true; }
        if (entries.every((e) => READABLE.test(e.name)) && entries.every((e) => e.offset > 0 && e.offset < this.size) &&
            entries.filter((e) => e.type === 4).every((e) => e.offset >= this.buf.length || this.buf[e.offset] === 0x73) &&
            entries.filter((e) => e.type === 3).every((e) => { try { this.readDir(e.offset); return true; } catch { return false; } })) {
          this.version = v; return true;
        }
      } catch { /* try next */ }
    }
    return false;
  }
  readDir(off) {
    if (this.key) KEY = this.key;
    const r = this.r; r.pos = off;
    const count = r.cint();
    if (count < 0 || count > 100000) throw new Error('bad dir count');
    const out = [];
    for (let i = 0; i < count; i++) {
      let type = r.u8(), name;
      if (type === 1) { r.pos += 10; continue; }
      if (type === 2) {
        const ref = r.i32();
        const save = r.pos; r.pos = this.start + ref;
        type = r.u8(); name = r.str();
        r.pos = save;
      } else if (type === 3 || type === 4) name = r.str();
      else throw new Error(`bad dir entry type ${type}`);
      const size = r.cint(); r.cint(); // checksum
      const fieldPos = r.pos;
      const offset = this._offset(fieldPos, r.u32());
      out.push({ type, name, size, offset });
    }
    return out;
  }
}

// ---------------------------------------------------------------- img parsing
/** A property's path as a file's: the 64-bit clients have names (canvas:back, a?b) an address or a disk can't have. */
const fileOf = (wz, p) => (wz.key === NO_KEY ? p.replace(/[\u0000-\u001f"#%*:<>?\\|]/g, '_') : p);

class ImgExtractor {
  constructor(wz, imgOff, outDir, relBase, opts) {
    this.wz = wz; this.r = new Reader(wz.buf, wz.start); this.imgOff = imgOff;
    this.outDir = outDir; this.relBase = relBase; this.opts = opts;
    this.stats = { png: 0, snd: 0, raw: 0, skip: 0, missing: 0 };
    this.shared = new Map();   // (a picture elsewhere -> what a canvas of this file has of it)
    KEY = wz.key;
  }
  run() {
    const r = this.r; r.pos = this.imgOff;
    const type = r.strBlock(this.imgOff);
    if (type !== 'Property') throw new Error(`img root is ${type}`);
    r.pos += 2;
    return this.props('');
  }
  props(p) {
    const r = this.r, node = {}, names = [];
    const count = r.cint();
    for (let i = 0; i < count; i++) {
      const name = r.strBlock(this.imgOff);
      names.push(name);
      const t = r.u8();
      const sub = p ? `${p}/${name}` : name;
      switch (t) {
        case 0: node[name] = null; break;
        case 2: case 11: node[name] = r.i16(); break;
        case 3: case 19: node[name] = r.cint(); break;
        case 20: node[name] = r.clong(); break;
        case 4: node[name] = r.u8() === 0x80 ? r.f32() : 0; break;
        case 5: node[name] = r.f64(); break;
        case 8: node[name] = r.strBlock(this.imgOff); break;
        case 9: {
          const len = r.u32(); const end = r.pos + len;
          node[name] = this.ext(sub);
          r.pos = end;
          break;
        }
        default: throw new Error(`unknown prop type ${t} at ${sub}`);
      }
    }
    // JS objects list integer-like keys first, in number order: keep the file's own order when that changes it
    const keys = Object.keys(node);
    if (keys.some((k, i) => k !== names[i])) node._order = names;
    return node;
  }
  ext(p) {
    const r = this.r;
    const type = r.strBlock(this.imgOff);
    switch (type) {
      case 'Property': r.pos += 2; return this.props(p);
      case 'Shape2D#Vector2D': return [r.cint(), r.cint()];
      case 'Shape2D#Convex2D': { const n = r.cint(); const a = []; for (let i = 0; i < n; i++) a.push(this.ext(`${p}/${i}`)); return a; }
      case 'UOL': r.pos += 1; return { _uol: r.strBlock(this.imgOff) };
      case 'Canvas': return this.canvas(p);
      case 'Sound_DX8': return this.sound(p);
      case 'RawData': return this.raw(p);
      case 'Canvas#Video': return this.video(p);
      default: throw new Error(`unknown ext type ${type} at ${p}`);
    }
  }
  /** Bytes of another kind (a skeleton, its atlas): as they are, in a file of their own. */
  raw(p) {
    const r = this.r, kind = r.u8(), node = kind && r.u8() === 1 ? (r.pos += 2, this.props(p)) : {};
    return this.bytes(node, '_raw', p, 'bin', r.cint());
  }
  video(p) {
    const r = this.r;
    r.pos += 1;
    const node = r.u8() === 1 ? (r.pos += 2, this.props(p)) : {};
    r.pos += 1;
    return this.bytes(node, '_video', p, 'mcv', r.cint());
  }
  bytes(node, key, p, ext, len) {
    const r = this.r, file = fileOf(this.wz, p), rel = `${this.relBase}/${/\.\w{2,5}$/.test(file) ? file : `${file}.${ext}`}`;
    if (len < 0 || r.pos + len > this.wz.buf.length) throw new Error(`bad length ${len} at ${p}`);
    node[key] = rel;
    if (!this.opts.jsonOnly) {
      const out = path.join(this.outDir, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, this.wz.buf.subarray(r.pos, r.pos + len));
      this.stats.raw++;
    }
    r.pos += len;
    return node;
  }
  /** A canvas of one pixel whose picture is elsewhere (64-bit): that picture, under the canvas's own name. */
  linked(node, p, link, inside) {
    for (const k of ['_outlink', '_inlink', '_hash']) delete node[k];
    delete node._canvas; delete node._w; delete node._h;
    const got = inside ? { wz: this.wz, imgOff: this.imgOff, at: link } : this.opts.pictures?.find(link);
    const key = `${got?.imgOff}|${got?.at}|${got?.wz.file}`, had = got && this.shared.get(key);
    if (had) return Object.assign(node, had);   // (the same picture again: the file it was written to is used)
    let pic = null;
    if (got) { try { pic = pictureAt(got); } catch (e) { node._err = String(e.message || e); } }
    KEY = this.wz.key;   // (the other file may have had another)
    if (!pic) { node._missing = link; this.stats.missing++; return node; }
    const was = { _w: pic.w, _h: pic.h, _canvas: `${this.relBase}/${fileOf(this.wz, p)}.png` };
    if (!this.write(node, was._canvas, pic)) return node;
    this.shared.set(key, was);
    return Object.assign(node, was);
  }
  /** Writes a picture. False when it can't be read: node then says why. */
  write(node, rel, { w, h, fmt, data }) {
    if (this.opts.jsonOnly) return true;
    try {
      const px = inflateCanvas(data, sizeOf(w, h, fmt)), rgba = px && decodePixels(w, h, fmt, px);
      if (!rgba) { this.stats.skip++; node._fmt = fmt; return false; }
      const file = path.join(this.outDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, encodePNG(w, h, rgba));
      this.stats.png++;
      return true;
    } catch (e) { this.stats.skip++; node._err = String(e.message || e); return false; }
  }
  canvas(p) {
    const r = this.r;
    r.pos += 1;
    const node = r.u8() === 1 ? (r.pos += 2, this.props(p)) : {};
    const w = r.cint(), h = r.cint();
    const fmt = r.cint() + r.u8();
    r.pos += 4;
    const len = r.i32() - 1;
    r.pos += 1;
    const data = this.wz.buf.subarray(r.pos, r.pos + len);
    r.pos += len;
    if (typeof node._outlink === 'string') return this.linked(node, p, node._outlink, false);
    if (typeof node._inlink === 'string') return this.linked(node, p, node._inlink, true);
    const rel = `${this.relBase}/${fileOf(this.wz, p)}.png`;
    node._w = w; node._h = h; node._canvas = rel;
    delete node._hash;
    this.write(node, rel, { w, h, fmt, data });
    return node;
  }
  sound(p) {
    const r = this.r;
    r.pos += 1;
    const len = r.cint(); const ms = r.cint();
    r.pos += 51;
    const fmtLen = r.u8();
    const wfx = this.wz.buf.subarray(r.pos, r.pos + fmtLen);
    r.pos += fmtLen;
    const data = this.wz.buf.subarray(r.pos, r.pos + len);
    r.pos += len;
    const tag = fmtLen >= 2 ? wfx.readUInt16LE(0) : 0x55;
    let file, bytes;
    if (tag === 0x55 || fmtLen === 0) { file = `${this.relBase}/${fileOf(this.wz, p)}.mp3`; bytes = data; }
    else {
      file = `${this.relBase}/${fileOf(this.wz, p)}.wav`;
      const hdr = Buffer.alloc(12 + 8 + 16 + 8);
      hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + len, 4); hdr.write('WAVE', 8);
      hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); wfx.copy(hdr, 20, 0, 16);
      hdr.write('data', 36); hdr.writeUInt32LE(len, 40);
      bytes = Buffer.concat([hdr, data]);
    }
    if (!this.opts.jsonOnly) {
      const out = path.join(this.outDir, file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, bytes);
      this.stats.snd++;
    }
    return { _sound: file, _ms: ms };
  }
}

function inflateCanvas(data, expected) {
  const hdr = data.readUInt16BE(0);
  let z = data;
  if (!(hdr === 0x789c || hdr === 0x78da || hdr === 0x7801 || hdr === 0x785e)) {
    // listWz-style encrypted blocks: [i32 len][len bytes xor KEY]...
    const parts = []; let p = 0;
    while (p + 4 <= data.length) {
      const n = data.readInt32LE(p); p += 4;
      if (n <= 0 || p + n > data.length) break;
      const blk = Buffer.from(data.subarray(p, p + n));
      for (let i = 0; i < n; i++) blk[i] ^= KEY[i];
      parts.push(blk); p += n;
    }
    z = Buffer.concat(parts);
  }
  const px = zlib.inflateSync(z, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  return px.length >= expected ? px : null;
}

// ---------------------------------------------------------------- pictures kept apart (64-bit)
/** Finds one property of an .img by its path, reading no more than is on the way: the reader stands at its value. */
function seek(r, imgOff, parts) {
  r.pos = imgOff;
  if (r.strBlock(imgOff) !== 'Property') return null;
  r.pos += 2;
  for (let i = 0; i < parts.length; i++) {
    let found = null;
    for (let n = r.cint(); n > 0 && found === null; n--) {
      const here = r.strBlock(imgOff) === parts[i], t = r.u8();
      if (t === 9) { const end = r.u32() + r.pos; if (here) found = r.strBlock(imgOff); else r.pos = end; continue; }
      if (here) return null;   // (a number or a text, no picture and nothing below it)
      if (t === 2 || t === 11) r.pos += 2; else if (t === 3 || t === 19) r.cint(); else if (t === 20) r.clong();
      else if (t === 4) { if (r.u8() === 0x80) r.pos += 4; } else if (t === 5) r.pos += 8; else if (t === 8) r.strBlock(imgOff);
      else if (t !== 0) throw new Error(`unknown prop type ${t}`);
    }
    if (found === null) return null;
    if (i === parts.length - 1) return found;
    if (found === 'Property') r.pos += 2;
    else if (found === 'Canvas') { r.pos += 1; if (r.u8() !== 1) return null; r.pos += 2; } else return null;
  }
  return null;
}
/** The picture of a canvas somewhere in an .img: { w, h, fmt, data }, or null. Links on the way are followed. */
function pictureAt({ wz, imgOff, at }, deep = 0) {
  KEY = wz.key;
  const r = new Reader(wz.buf, wz.start), type = seek(r, imgOff, at.split('/'));
  if (type === 'UOL' && deep < 8) { r.pos += 1; return pictureAt({ wz, imgOff, at: path.posix.join(path.posix.dirname(at), r.strBlock(imgOff)) }, deep + 1); }
  if (type !== 'Canvas') return null;
  r.pos += 1;
  if (r.u8() === 1) {
    r.pos += 2;
    const props = new ImgExtractor(wz, imgOff, '', '', { jsonOnly: true }); props.r = r;
    const own = props.props('');
    if (typeof own._inlink === 'string' && deep < 8) return pictureAt({ wz, imgOff, at: own._inlink }, deep + 1);
  }
  const w = r.cint(), h = r.cint(), fmt = r.cint() + r.u8();
  r.pos += 4;
  const len = r.i32() - 1; r.pos += 1;
  return { w, h, fmt, data: wz.buf.subarray(r.pos, r.pos + len) };
}
/** The .wz files of one folder of a 64-bit client: UI/UI.wz and UI/UI_000.wz, UI_001.wz... */
const partsOf = (dir) => { const n = path.basename(dir); return fs.readdirSync(dir).filter((f) => f === `${n}.wz` || (f.startsWith(`${n}_`) && /^\d+\.wz$/.test(f.slice(n.length + 1)))).sort().map((f) => path.join(dir, f)); };
const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();
/** Finds what an _outlink names (UI/_Canvas/Basic.img/Cursor/0/0) in the _Canvas folders beside the files read. */
class Pictures {
  constructor(root) { this.root = root; this.dirs = new Map(); this.near = []; }
  images(dir) {
    if (!this.dirs.has(dir)) {
      const all = new Map(), full = path.join(this.root, dir);
      const list = (wz, off, rel) => { for (const e of wz.readDir(off)) if (e.type === 3) list(wz, e.offset, `${rel}${e.name}/`); else all.set(rel + e.name, { wz, offset: e.offset, size: e.size }); };
      if (isDir(full)) for (const f of partsOf(full)) { const wz = new WzFile(f, true); if (!wz.index) list(wz, wz.start + 2, ''); }
      this.dirs.set(dir, all);
    }
    return this.dirs.get(dir);
  }
  /** One .img of a picture file, read by itself; the last few stay, as the canvases of a file mostly want the same one. */
  open(e) {
    let got = this.near.find((x) => x.e === e);
    if (!got) {
      const fd = fs.openSync(e.wz.file), buf = Buffer.alloc(e.size);
      fs.readSync(fd, buf, 0, e.size, e.offset); fs.closeSync(fd);
      got = { e, wz: { buf, start: e.wz.start, key: e.wz.key, file: `${e.wz.file}@${e.offset}` }, imgOff: 0 };
      this.near = [got, ...this.near.slice(0, 2)];
    }
    return { wz: got.wz, imgOff: 0 };
  }
  find(link) {
    const parts = link.split('/'), i = parts.findIndex((x) => x.endsWith('.img')), c = parts.lastIndexOf('_Canvas', i);
    if (i < 0) return null;
    const dir = parts.slice(0, c < 0 ? i : c + 1).join('/'), got = this.images(dir).get(parts.slice(c < 0 ? i : c + 1, i + 1).join('/'));
    return got ? { ...this.open(got), at: parts.slice(i + 1).join('/') } : null;
  }
}

// ---------------------------------------------------------------- main
function walk(wz, dirOff, rel, outRoot, opts, totals) {
  for (const e of wz.readDir(dirOff)) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.type === 3) { walk(wz, e.offset, childRel, outRoot, opts, totals); continue; }
    if (opts.only && !childRel.startsWith(opts.only)) continue;
    const jsonFile = path.join(outRoot, `${childRel}.json`);
    if (opts.resume && fs.existsSync(jsonFile)) continue;
    try {
      const ex = new ImgExtractor(wz, e.offset, outRoot, childRel, opts);
      const tree = ex.run();
      fs.mkdirSync(path.dirname(jsonFile), { recursive: true });
      fs.writeFileSync(jsonFile, JSON.stringify(tree));
      totals.img++; totals.png += ex.stats.png; totals.snd += ex.stats.snd; totals.skip += ex.stats.skip; totals.raw += ex.stats.raw; totals.missing += ex.stats.missing;
    } catch (err) {
      totals.err++;
      console.error(`  ERR ${childRel}: ${err.message}`);
    }
    if (totals.img % 500 === 0) process.stdout.write(`  ...${totals.img} imgs, ${totals.png} png\n`);
  }
}

const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));
const pos = args.filter((a) => !a.startsWith('--'));
const wzDir = pos[0] || path.join(__dirname, '..');
const outDir = pos[1] || path.join(__dirname, '../assets');
const pick = pos.slice(2);
const opts = { jsonOnly: !!flags['json-only'], only: flags.only, resume: !!flags.resume };

const picked = (name) => !pick.length || pick.includes(name);
/** Reads one .wz into the folder `into` (Map, or Map/Obj for a folder of a 64-bit client's own below it). */
function extract(file, into, totals) {
  const wz = new WzFile(file);
  if (wz.index) return;
  console.log(`=== ${path.relative(wzDir, file)} (v${wz.version}) ===`);
  walk(wz, wz.start + 2, '', path.join(outDir, into), opts, totals);
}
const none = () => ({ img: 0, png: 0, snd: 0, raw: 0, skip: 0, missing: 0, err: 0 });
const time = (what, fn) => { const t0 = Date.now(), totals = none(); try { fn(totals); if (Object.values(totals).some(Boolean)) console.log(`  done ${JSON.stringify(totals)} in ${((Date.now() - t0) / 1000).toFixed(1)}s`); } catch (e) { console.error(`=== ${what}: ${e.message}`); } return totals; };

// v83: every file beside the others
const files = fs.readdirSync(wzDir).filter((f) => f.endsWith('.wz') && f !== 'List.wz').filter((f) => picked(f.slice(0, -3)));
for (const f of files) time(f, (t) => extract(path.join(wzDir, f), f.slice(0, -3), t));

// 64-bit: a folder for each, with the folders in it (Map/Obj, Map/Map/Map0) but the pictures', which come with what shows them
opts.pictures = new Pictures(wzDir);
const lost = new Set();
(function folders(rel) {
  for (const d of fs.readdirSync(path.join(wzDir, rel)).sort()) {
    const at = rel ? `${rel}/${d}` : d, full = path.join(wzDir, at);
    if (!isDir(full) || d === '_Canvas' || (!rel && !picked(d))) continue;
    for (const f of partsOf(full)) if (time(f, (t) => extract(f, at, t)).missing) lost.add(at.split('/')[0]);
    folders(at);
  }
})('');
for (const d of lost) console.error(`!!! ${d}: some of its pictures weren't found. They are in the client's Data/${d}/_Canvas folder: put it at ${path.join(wzDir, d, '_Canvas')} and run this again.`);
