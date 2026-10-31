#!/usr/bin/env node
// Regenerates assets/observatory.ico (PNG-in-ICO, 16/32/48/64/256 px): a dark disc with an orbit ring and a
// bright "star". No dependencies. Run: node scripts/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'observatory.ico');

function crc32(buf) {
  let c,
    crc = ~0;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const clamp = (v) => Math.max(0, Math.min(1, v));

function render(size) {
  const SS = 4; // supersampling
  const px = Buffer.alloc(size * size * 4);
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = (x + (sx + 0.5) / SS - c) / c; // -1..1
          const dy = (y + (sy + 0.5) / SS - c) / c;
          const d = Math.hypot(dx, dy);
          let cr = 0, cg = 0, cb = 0, ca = 0;
          if (d <= 0.96) {
            // dark navy disc with a soft radial gradient
            const t = clamp(d / 0.96);
            cr = 18 + 10 * (1 - t); cg = 24 + 18 * (1 - t); cb = 48 + 30 * (1 - t); ca = 1;
            // tilted orbit ring (ellipse rotated -25deg)
            const ang = (-25 * Math.PI) / 180;
            const ex = dx * Math.cos(ang) + dy * Math.sin(ang);
            const ey = -dx * Math.sin(ang) + dy * Math.cos(ang);
            const ring = Math.abs(Math.hypot(ex / 0.78, ey / 0.34) - 1);
            if (ring < 0.07) [cr, cg, cb] = [110, 168, 255];
            // outer rim
            if (d > 0.9) [cr, cg, cb] = [70, 110, 200];
            // central star
            const sd = Math.hypot(dx, dy);
            if (sd < 0.2) [cr, cg, cb] = [255, 224, 130];
            else if (sd < 0.3) {
              const k = (0.3 - sd) / 0.1;
              cr = cr + (255 - cr) * k * 0.5; cg = cg + (224 - cg) * k * 0.5; cb = cb + (130 - cb) * k * 0.5;
            }
          }
          r += cr * ca; g += cg * ca; b += cb * ca; a += ca;
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      px[o] = a ? Math.round(r / a) : 0;
      px[o + 1] = a ? Math.round(g / a) : 0;
      px[o + 2] = a ? Math.round(b / a) : 0;
      px[o + 3] = Math.round((a / n) * 255);
    }
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const sizes = [16, 32, 48, 64, 256];
const pngs = sizes.map(render);
const header = Buffer.alloc(6);
header.writeUInt16LE(1, 2); // type = icon
header.writeUInt16LE(sizes.length, 4);
let offset = 6 + 16 * sizes.length;
const dir = sizes.map((s, i) => {
  const e = Buffer.alloc(16);
  e[0] = s === 256 ? 0 : s;
  e[1] = s === 256 ? 0 : s;
  e.writeUInt16LE(1, 4); // planes
  e.writeUInt16LE(32, 6); // bpp
  e.writeUInt32LE(pngs[i].length, 8);
  e.writeUInt32LE(offset, 12);
  offset += pngs[i].length;
  return e;
});
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([header, ...dir, ...pngs]));
console.log(`wrote ${out} (${offset} bytes)`);
