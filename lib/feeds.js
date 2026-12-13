'use strict';
/*
 * Phone game feeds for split-screen phone streams.
 *
 * Player 2's phone sends its game (H.264 + AAC in FLV) to the server and waits ("standby").
 * When the host goes live, the host's relay attaches to the feed: the server sends the FLV
 * header and codec headers, then the live tags from the next keyframe, into FFmpeg, which
 * puts both games into one picture. Nothing is forwarded while nobody is live, and the phone
 * is told to pause sending, so it does not waste mobile data.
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

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

class Feed {
  constructor(hub, party, user, ws) {
    this.hub = hub;
    this.party = party;
    this.user = user;
    this.ws = ws;
    this.header = null;
    this.videoSeq = null;
    this.audioSeq = null;
    this.sink = null;
    this.waitKey = true;
    this.parser = new FlvParser(
      (h) => { this.header = Buffer.from(h); },
      (t) => this.onTag(t),
    );
  }

  get ready() { return !!(this.header && this.videoSeq); }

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
    if (!this.sink || (type !== 8 && type !== 9)) return;
    if (this.waitKey) {
      if (!key) return;
      this.waitKey = false;
    }
    this.sink.write(tag);
  }

  attach(sink) {
    if (!this.ready) return false;
    this.sink = sink;
    this.waitKey = true;
    sink.write(Buffer.concat([this.header, this.videoSeq, ...(this.audioSeq ? [this.audioSeq] : [])]));
    send(this.ws, { type: 'ready', composite: true });
    return true;
  }

  detach() {
    if (!this.sink) return;
    this.sink = null;
    send(this.ws, { type: 'standby' });
  }

  close() {
    const sink = this.sink;
    this.sink = null;
    if (sink) { try { sink.end(); } catch {} }
  }
}

class FeedHub {
  constructor(onChange = () => {}) {
    this.feeds = new Map(); // party -> Feed
    this.onChange = onChange;
  }

  register(party, user, ws) {
    const old = this.feeds.get(party);
    if (old) { send(old.ws, { type: 'error', message: 'Your game is now being sent from another device.' }); old.ws.close(); }
    const feed = new Feed(this, party, user, ws);
    this.feeds.set(party, feed);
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
      if (this.feeds.get(party) === feed) {
        this.feeds.delete(party);
        this.changed(feed, false);
      }
    });
    return feed;
  }

  get(party) {
    const f = this.feeds.get(party);
    return f && f.ready && f.ws.readyState === 1 ? f : null;
  }

  changed(feed, ready = feed.ready) {
    this.onChange(feed.party, feed.user, ready);
  }
}

module.exports = { FeedHub, FlvParser };
