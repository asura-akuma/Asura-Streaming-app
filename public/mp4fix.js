'use strict';
/*
 * MediaRecorder writes "fragmented" MP4: the header says the video is 0 seconds long, so many players
 * (Windows, phone galleries, chat apps) stop after the first second or two.
 * This turns a finished recording into a normal MP4 without moving or re-encoding any video:
 * it remembers where every frame is while recording, then adds a full index at the end of the file
 * and marks the old headers as unused.
 *
 *   const fix = createMp4Fixer();
 *   fix.push(uint8Array)   // every piece of the recording, in order
 *   fix.finish()           // → { patches: [{ offset, bytes }], tail: bytes }  or null if nothing to fix
 */
function createMp4Fixer() {
  const str = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const view = (u) => new DataView(u.buffer, u.byteOffset, u.byteLength);
  const type = (u, p) => String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]);
  const join = (parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  const box = (name, ...parts) => {
    const body = join(parts);
    const head = new Uint8Array(8);
    view(head).setUint32(0, body.length + 8);
    head.set(str(name), 4);
    return join([head, body]);
  };
  const u32 = (...args) => {
    const values = args.flat(2); // arrays stay arrays: one argument per frame would overflow on long recordings
    const out = new Uint8Array(values.length * 4);
    const d = view(out);
    values.forEach((v, i) => d.setUint32(i * 4, v >>> 0));
    return out;
  };
  const children = (u) => { // u = the body of a container box
    const list = [];
    const d = view(u);
    for (let p = 0; p + 8 <= u.length;) {
      let size = d.getUint32(p), head = 8;
      if (size === 1) { size = Number(d.getBigUint64(p + 8)); head = 16; }
      if (size < head || p + size > u.length) break;
      list.push({ name: type(u, p + 4), start: p, all: u.subarray(p, p + size), body: u.subarray(p + head, p + size) });
      p += size;
    }
    return list;
  };
  const child = (u, name) => children(u).find((c) => c.name === name);

  const tracks = new Map(); // id -> samples and chunks
  const hidden = [];        // file offsets of the old "moov"/"moof" type names
  let moovBody = null;

  function readMoov(body) {
    moovBody = body.slice();
    for (const c of children(moovBody)) {
      if (c.name !== 'trak') continue;
      const tkhd = child(c.body, 'tkhd').body;
      const id = view(tkhd).getUint32(tkhd[0] === 1 ? 20 : 12);
      tracks.set(id, { id, sizes: [], durs: [], cts: [], sync: [], chunks: [], time: 0, start: null, def: [0, 0, 0] });
    }
    const mvex = child(moovBody, 'mvex');
    for (const c of mvex ? children(mvex.body) : []) {
      if (c.name !== 'trex') continue;
      const d = view(c.body);
      const t = tracks.get(d.getUint32(4));
      if (t) t.def = [d.getUint32(12), d.getUint32(16), d.getUint32(20)]; // duration, size, flags
    }
  }

  function readMoof(body, moofStart) {
    let prevEnd = moofStart;
    for (const traf of children(body)) {
      if (traf.name !== 'traf') continue;
      const tfhd = view(child(traf.body, 'tfhd').body);
      const hf = tfhd.getUint32(0) & 0xffffff;
      const t = tracks.get(tfhd.getUint32(4));
      if (!t) continue;
      let p = 8;
      let base = hf & 0x20000 ? moofStart : prevEnd;
      if (hf & 0x1) { base = Number(tfhd.getBigUint64(p)); p += 8; }
      if (hf & 0x2) p += 4;
      let [dur, size, flags] = t.def;
      if (hf & 0x8) { dur = tfhd.getUint32(p); p += 4; }
      if (hf & 0x10) { size = tfhd.getUint32(p); p += 4; }
      if (hf & 0x20) { flags = tfhd.getUint32(p); p += 4; }

      const tfdt = child(traf.body, 'tfdt');
      if (tfdt) {
        const d = view(tfdt.body);
        const at = tfdt.body[0] === 1 ? Number(d.getBigUint64(4)) : d.getUint32(4);
        if (t.start === null) { t.start = at; t.time = at; }
        else if (at > t.time && t.durs.length) { t.durs[t.durs.length - 1] += at - t.time; t.time = at; } // keep sound and picture in step over a gap
      }

      let data = base;
      for (const trun of children(traf.body)) {
        if (trun.name !== 'trun') continue;
        const d = view(trun.body);
        const f = d.getUint32(0) & 0xffffff;
        const count = d.getUint32(4);
        let q = 8;
        if (f & 0x1) { data = base + d.getInt32(q); q += 4; }
        let first = null;
        if (f & 0x4) { first = d.getUint32(q); q += 4; }
        if (!count) continue;
        t.chunks.push({ offset: data, count });
        for (let i = 0; i < count; i++) {
          let sd = dur, ss = size, sf = i === 0 && first !== null ? first : flags, so = 0;
          if (f & 0x100) { sd = d.getUint32(q); q += 4; }
          if (f & 0x200) { ss = d.getUint32(q); q += 4; }
          if (f & 0x400) { sf = d.getUint32(q); q += 4; }
          if (f & 0x800) { so = d.getInt32(q); q += 4; }
          t.durs.push(sd);
          t.sizes.push(ss);
          t.cts.push(so);
          t.sync.push(!(sf & 0x10000));
          t.time += sd;
          data += ss;
        }
      }
      prevEnd = data;
    }
  }

  // ---- reading the file as it arrives: only the headers are kept, the video itself is skipped over
  let pos = 0;          // file offset of the next byte to arrive
  let skip = 0;         // bytes of an uninteresting box still to skip
  let pending = [], have = 0, need = 8;
  let broken = false;
  function push(chunk) {
    if (broken) return;
    try {
      let p = 0;
      while (p < chunk.length) {
        if (skip) {
          const n = Math.min(skip, chunk.length - p);
          skip -= n; p += n; pos += n;
          continue;
        }
        const n = Math.min(need - have, chunk.length - p);
        pending.push(chunk.slice(p, p + n));
        have += n; p += n; pos += n;
        if (have < need) continue;
        const buf = join(pending);
        pending = [buf];
        const d = view(buf);
        let size = d.getUint32(0), head = 8;
        const name = type(buf, 4);
        if (size === 1) {
          if (buf.length < 16) { need = 16; continue; }
          size = Number(d.getBigUint64(8)); head = 16;
        }
        if (size < head) { broken = true; return; }
        if ((name === 'moov' || name === 'moof') && buf.length < size) { need = size; continue; }
        const start = pos - buf.length;
        if (name === 'moov') { readMoov(buf.subarray(head)); hidden.push(start + 4); }
        else if (name === 'moof') { readMoof(buf.subarray(head), start); hidden.push(start + 4); }
        else {
          if (name === 'mfra') hidden.push(start + 4);
          skip = size - buf.length;
        }
        pending = []; have = 0; need = 8;
      }
    } catch (e) {
      console.warn('Could not index the recording', e);
      broken = true;
    }
  }

  // ---- building the new index
  function runs(values) { // [[how many, value], …]
    const out = [];
    for (const v of values) {
      const last = out[out.length - 1];
      if (last && last[1] === v) last[0]++;
      else out.push([1, v]);
    }
    return out;
  }
  function stbl(t, old) {
    const parts = [child(old, 'stsd').all];
    const stts = runs(t.durs);
    parts.push(box('stts', u32(0, stts.length, stts)));
    if (t.cts.some((v) => v !== 0)) {
      const ctts = runs(t.cts);
      parts.push(box('ctts', u32(0x01000000, ctts.length, ctts))); // version 1: offsets may be negative
    }
    if (t.sync.some((v) => !v)) {
      const keys = [];
      t.sync.forEach((v, i) => { if (v) keys.push(i + 1); });
      parts.push(box('stss', u32(0, keys.length), u32(keys)));
    }
    const stsc = [];
    t.chunks.forEach((c, i) => { if (!i || c.count !== t.chunks[i - 1].count) stsc.push(i + 1, c.count, 1); });
    parts.push(box('stsc', u32(0, stsc.length / 3), u32(stsc)));
    parts.push(box('stsz', u32(0, 0, t.sizes.length), u32(t.sizes)));
    const big = t.chunks.some((c) => c.offset > 0xffffffff);
    const offsets = [];
    for (const c of t.chunks) {
      if (big) offsets.push(Math.floor(c.offset / 2 ** 32), c.offset % 2 ** 32);
      else offsets.push(c.offset);
    }
    parts.push(box(big ? 'co64' : 'stco', u32(0, t.chunks.length), u32(offsets)));
    return box('stbl', ...parts);
  }
  // writes a duration into a copy of an mvhd / mdhd / tkhd box
  function withDuration(all, value) {
    const out = all.slice();
    const d = view(out);
    const v1 = out[8] === 1;
    const at = 8 + (type(out, 4) === 'tkhd' ? (v1 ? 28 : 20) : (v1 ? 24 : 16));
    if (v1) d.setBigUint64(at, BigInt(Math.round(value)));
    else d.setUint32(at, Math.min(Math.round(value), 0xffffffff));
    return out;
  }
  const scaleOf = (all) => view(all).getUint32(8 + (all[8] === 1 ? 20 : 12)); // timescale of mvhd / mdhd

  function finish() {
    if (broken || !moovBody) return null;
    const list = [...tracks.values()].filter((t) => t.sizes.length);
    if (!list.length) return null;
    const mvhd = child(moovBody, 'mvhd').all;
    const movieScale = scaleOf(mvhd);
    const sum = (a) => a.reduce((n, v) => n + v, 0);
    let longest = 0;
    const traks = [];
    for (const c of children(moovBody)) {
      if (c.name !== 'trak') continue;
      const tkhd = child(c.body, 'tkhd');
      const id = view(tkhd.body).getUint32(tkhd.body[0] === 1 ? 20 : 12);
      const t = tracks.get(id);
      if (!t || !t.sizes.length) continue;
      const mdia = child(c.body, 'mdia');
      const mdhd = child(mdia.body, 'mdhd');
      const media = sum(t.durs);
      const inMovie = (media / scaleOf(mdhd.all)) * movieScale;
      longest = Math.max(longest, inMovie);
      const newMdia = box('mdia', ...children(mdia.body).map((m) => {
        if (m.name === 'mdhd') return withDuration(m.all, media);
        if (m.name !== 'minf') return m.all;
        return box('minf', ...children(m.body).map((n) => (n.name === 'stbl' ? stbl(t, n.body) : n.all)));
      }));
      traks.push(box('trak', ...children(c.body).map((m) => {
        if (m.name === 'tkhd') return withDuration(m.all, inMovie);
        if (m.name === 'mdia') return newMdia;
        return m.all;
      })));
    }
    const tail = box('moov', withDuration(mvhd, longest), ...traks,
      ...children(moovBody).filter((c) => !['mvhd', 'trak', 'mvex'].includes(c.name)).map((c) => c.all));
    return { patches: hidden.map((offset) => ({ offset, bytes: str('free') })), tail };
  }

  return { push, finish };
}
if (typeof module === 'object') module.exports = createMp4Fixer;
