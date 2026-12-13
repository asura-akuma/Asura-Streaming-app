'use strict';
// Draws the app icon (same design as public/icon.svg) as PNG files, with no extra dependencies.
//   node tools/make-icon.js <out.png> [size]
const fs = require('fs');
const zlib = require('zlib');

const out = process.argv[2] || 'icon.png';
const N = Number(process.argv[3]) || 512;
const SS = 3; // supersampling for smooth edges

const lerp = (a, b, t) => a + (b - a) * t;
const red = [255, 61, 87], blue = [64, 140, 255], white = [255, 255, 255];
function inRound(x, y, rx, ry, w, h, r) {
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r), cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function inTri(x, y) { // play triangle (146,214) (146,298) (212,256)
  if (x < 146) return false;
  const t = (x - 146) / 66;
  return t <= 1 && y >= 214 + 42 * t && y <= 298 - 42 * t;
}
// colour of one sample in the 512-unit design space
function sample(x, y) {
  if (!inRound(x, y, 0, 0, 512, 512, 112)) return null;
  const t = (x + y) / 1024;
  let c = [lerp(red[0], blue[0], t), lerp(red[1], blue[1], t), lerp(red[2], blue[2], t)];
  const mix = (col, a) => { c = c.map((v, i) => v * (1 - a) + col[i] * a); };
  if (inRound(x, y, 84, 150, 166, 212, 26)) mix(white, 0.95);
  if (inRound(x, y, 262, 150, 166, 212, 26)) mix(white, 0.8);
  if (inTri(x, y)) c = [...red];
  if ((x - 345) ** 2 + (y - 256) ** 2 <= 38 * 38) c = [...blue];
  return c;
}

const raw = Buffer.alloc((N * 4 + 1) * N);
for (let py = 0; py < N; py++) {
  raw[py * (N * 4 + 1)] = 0; // filter: none
  for (let px = 0; px < N; px++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const c = sample(((px + (sx + 0.5) / SS) * 512) / N, ((py + (sy + 0.5) / SS) * 512) / N);
        if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
      }
    }
    const o = py * (N * 4 + 1) + 1 + px * 4;
    if (a) { raw[o] = r / a; raw[o + 1] = g / a; raw[o + 2] = b / a; }
    raw[o + 3] = Math.round((a / (SS * SS)) * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
fs.writeFileSync(out, Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]));
console.log(`wrote ${out} (${N}x${N})`);
