'use strict';
/*
 * Phone game feeds.
 *
 * An Android phone in a studio sends its game (H.264 + AAC in FLV) to the server and waits
 * ("standby"). Anyone that needs the picture attaches a sink:
 *   - the studio host's screen (lib/feedview.js turns it into fragmented MP4 for the browser),
 *   - the YouTube relay when two phones are combined into one picture (lib/ingest.js).
 * Each sink gets the FLV header and codec headers, then live tags from the next keyframe with
 * timestamps starting at 0. While nothing is attached the phone is told to pause sending, so it
 * does not waste mobile data.
 *
 * One feed per person per studio: key = `${party}:${userId}`.
 */

const HEADER_LEN = 13; // 9-byte FLV header + PreviousTagSize0

class FlvParser {
  constructor(onHeader, onTag) {
    this.buf = Buffer.alloc(0);
    this.gotHeader = false;
    this.onHeader = onHeader;
    this.onTag = onTag;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (!this.gotHeader) {
        if (this.buf.length < HEADER_LEN) return;
        if (this.buf.toString('latin1', 0, 3) !== 'FLV') throw new Error('Not an FLV stream');
        const offset = this.buf.readUInt32BE(5);
        if (this.buf.length < offset + 4) return;
        this.onHeader(this.buf.subarray(0, offset + 4));
        this.buf = this.buf.subarray(offset + 4);
        this.gotHeader = true;
        continue;
      }
      if (this.buf.length < 11) return;
      const size = this.buf.readUIntBE(1, 3);
      const total = 11 + size + 4;
      if (size > 16 * 1024 * 1024) throw new Error('FLV tag too large');
      if (this.buf.length < total) return;
      const tag = this.buf.subarray(0, total);
      this.buf = this.buf.subarray(total);
      const type = tag[0] & 0x1f;
      const b0 = size > 0 ? tag[11] : 0;
      const b1 = size > 1 ? tag[12] : 0;
      this.onTag({
        tag,
        type, // 8 audio, 9 video, 18 script
        key: type === 9 && b0 >> 4 === 1,
        seq: (type === 9 && (b0 & 0x0f) === 7 && b1 === 0) || (type === 8 && b0 >> 4 === 10 && b1 === 0),
      });
    }
  }
}

const tagTime = (t) => ((t[7] << 24) | (t[4] << 16) | (t[5] << 8) | t[6]) >>> 0;
function withTime(t, ms) {
  const out = Buffer.from(t);
  out[4] = (ms >> 16) & 0xff;
  out[5] = (ms >> 8) & 0xff;
  out[6] = ms & 0xff;
  out[7] = (ms >>> 24) & 0xff;
  return out;
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

class Feed {
  constructor(hub, key, party, user, ws) {
    this.hub = hub;
    this.key = key;
    this.party = party;
    this.user = user;
    this.ws = ws;
    this.header = null;
    this.videoSeq = null;
    this.audioSeq = null;
    this.sinks = new Map(); // sink -> { base: first timestamp or null }
    this.parser = new FlvParser(
      (h) => { this.header = Buffer.from(h); },
      (t) => this.onTag(t),
    );
  }

  get ready() { return !!(this.header && this.videoSeq); }
  get live() { return this.ready && this.ws.readyState === 1; }

  // "avc1.PPCCLL" (+ AAC) for the browser's MediaSource
  get codecs() {
    if (!this.videoSeq) return '';
    const r = this.videoSeq.subarray(11 + 5); // AVCDecoderConfigurationRecord
    const hex = (b) => b.toString(16).padStart(2, '0');
    const v = r.length > 3 ? `avc1.${hex(r[1])}${hex(r[2])}${hex(r[3])}` : 'avc1.42e01f';
    return this.audioSeq ? `${v},mp4a.40.2` : v;
  }

  push(chunk) {
    const wasReady = this.ready;
    this.parser.push(chunk);
    if (!wasReady && this.ready) this.hub.changed(this);
  }

  onTag({ tag, type, key, seq }) {
    if (seq) {
      if (type === 9) this.videoSeq = Buffer.from(tag);
      else this.audioSeq = Buffer.from(tag);
      return;
    }
    if (type !== 8 && type !== 9) return;
    for (const [sink, st] of this.sinks) {
      if (st.base === null) {
        if (!key) continue;
        st.base = tagTime(tag);
      }
      const ms = Math.max(0, tagTime(tag) - st.base);
      try { sink.write(withTime(tag, ms)); } catch {}
    }
  }

  attach(sink) {
    if (!this.ready) return false;
    const first = this.sinks.size === 0;
    this.sinks.set(sink, { base: null });
    sink.write(Buffer.concat([this.header, this.videoSeq, ...(this.audioSeq ? [this.audioSeq] : [])]));
    // first viewer: the phone starts sending · more viewers: it sends a fresh keyframe
    send(this.ws, first ? { type: 'ready', composite: true } : { type: 'keyframe' });
    return true;
  }

  detach(sink) {
    if (!this.sinks.delete(sink)) return;
    if (!this.sinks.size) send(this.ws, { type: 'standby' });
  }

  close() {
    const sinks = [...this.sinks.keys()];
    this.sinks.clear();
    for (const s of sinks) { try { s.end(); } catch {} }
  }
}

class FeedHub {
  constructor(onChange = () => {}) {
    this.feeds = new Map(); // `${party}:${userId}` -> Feed
    this.onChange = onChange;
  }

  register(party, user, ws) {
    const key = `${party}:${user.id}`;
    const old = this.feeds.get(key);
    if (old) { send(old.ws, { type: 'error', message: 'Your game is now being sent from another device.' }); old.ws.close(); }
    const feed = new Feed(this, key, party, user, ws);
    this.feeds.set(key, feed);
    send(ws, { type: 'standby' });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        let m; try { m = JSON.parse(data.toString()); } catch { return; }
        if (m.type === 'stop') ws.close();
        return;
      }
      try { feed.push(data); } catch (e) { send(ws, { type: 'error', message: e.message }); ws.close(); }
    });
    ws.on('close', () => {
      feed.close();
      if (this.feeds.get(key) === feed) {
        this.feeds.delete(key);
        this.changed(feed, false);
      }
    });
    return feed;
  }

  get(party, userId) {
    const f = this.feeds.get(`${party}:${userId}`);
    return f && f.live ? f : null;
  }

  list(party) {
    return [...this.feeds.values()].filter((f) => f.party === party && f.live);
  }

  close(party, userId) {
    for (const f of [...this.feeds.values()]) {
      if (f.party === party && (userId === undefined || f.user.id === userId)) f.ws.close();
    }
  }

  changed(feed, ready = feed.ready) {
    this.onChange(feed.party, feed.user, ready);
  }
}

module.exports = { FeedHub, FlvParser };
