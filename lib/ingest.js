'use strict';
/*
 * Shared YouTube relay: receives an encoded stream over a WebSocket and pushes it to one or
 * more RTMP servers (for example your channel and your friend's channel) with FFmpeg.
 * Used by the online server (website + phones) and by the Windows app (locally on your PC).
 *
 *   createIngest({ ffmpegPath, authorize, allowCopy, x264Preset, compositePreset, getFeed, onFeed, log })
 *
 *   authorize(start) -> null when allowed, or an error string (may be async)
 *   allowCopy        pass H.264 (and AAC) through without re-encoding (cheap for a small server)
 *   getFeed(start)   for phone split screen: returns player 2's phone feed (lib/feeds.js) or null
 *   onFeed(ws,start) for player 2's phone: registers its feed; returns the feed or an error string
 *
 * Protocol: client sends {type:'start', token|secret, targets:[{url,key}] (or url,key), fps,
 * videoBitrate, mime, mode?, party?, layout?}; server answers 'ready'; client sends binary
 * media; server sends 'status' {fps,kbps,speed}; client sends 'stop'; server sends 'ended' or 'error'.
 */
const { spawn } = require('child_process');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function parseTargets(m) {
  const list = Array.isArray(m.targets) ? m.targets : [{ url: m.url, key: m.key }];
  const out = [];
  for (const t of list.slice(0, 4)) {
    const base = String((t && t.url) || '').trim().replace(/\/+$/, '');
    const key = String((t && t.key) || '').trim();
    if (!/^rtmps?:\/\/[^\s|\[\]]+$/i.test(base)) throw new Error('The server address must start with rtmp:// or rtmps://');
    if (!key || !/^[\w.\-=&?]+$/.test(key)) throw new Error('That stream key does not look right. Copy it again from your streaming service.');
    out.push({ base, key, full: `${base}/${key}` });
  }
  if (!out.length) throw new Error('Nowhere to stream to.');
  return out;
}

module.exports = function createIngest({
  ffmpegPath, authorize, allowCopy = false, x264Preset = 'veryfast', compositePreset = 'superfast',
  getFeed = null, onFeed = null, log = console.log,
}) {
  return function onIngest(ws) {
    let ff = null;
    let feed = null;
    let starting = false;
    let ended = false;
    let handedOff = false;
    let lastStatus = 0;
    let keys = [];
    let pending = [];
    let pendingBytes = 0;
    const tail = [];
    const redact = (s) => keys.reduce((acc, k) => acc.split(k).join('****'), s);

    function releaseFeed() {
      if (!feed || !ff) return;
      feed.detach(ff.stdio[3]);
      try { ff.stdio[3].end(); } catch {}
    }

    function fail(message) {
      if (ended) return;
      ended = true;
      send(ws, { type: 'error', message, log: tail.join('\n') });
      ws.close();
    }

    async function start(m) {
      starting = true;
      const denied = await authorize(m);
      if (denied) return fail(denied);

      if (m.mode === 'feed') {
        if (!onFeed) return fail('This relay does not accept phone feeds.');
        const res = await onFeed(ws, m);
        if (typeof res === 'string') return fail(res);
        ended = true; // the feed hub owns this socket now
        handedOff = true;
        // the phone sends its codec headers right away: give anything that came early to the feed
        try { for (const chunk of pending) res.push(chunk); } catch (e) { return fail(e.message); }
        pending = [];
        return;
      }

      let targets;
      try { targets = parseTargets(m); } catch (e) { return fail(e.message); }
      keys = targets.map((t) => t.key);

      const fps = m.fps === 60 ? 60 : 30;
      const vb = clamp(parseInt(m.videoBitrate, 10) || 4500, 1000, 12000);
      const mime = String(m.mime || '');
      const flvIn = /flv/i.test(mime);
      if (m.mode === 'duo' && getFeed) {
        feed = await getFeed(m);
        if (typeof feed === 'string') return fail(feed);
      }

      const encode = (preset) => ['-c:v', 'libx264', '-preset', preset, '-tune', 'zerolatency', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-r', String(fps), '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
        '-b:v', `${vb}k`, '-maxrate', `${vb}k`, '-bufsize', `${vb * 2}k`];
      const aac = ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'];
      const input = (src) => ['-thread_queue_size', '1024', '-fflags', '+genpts+discardcorrupt', ...(flvIn ? ['-f', 'flv'] : []), '-i', src];

      let args;
      let what;
      if (feed) {
        // Two phones: both games in one picture, both sounds mixed.
        const [W, H] = vb >= 6000 ? [1920, 1080] : [1280, 720];
        const side = m.layout === 'side';
        const tw = side ? W / 2 : W;
        const th = side ? H : H / 2;
        const tile = (i, name) => `[${i}:v]setpts=PTS-STARTPTS,fps=${fps},scale=${tw}:${th}:force_original_aspect_ratio=decrease,` +
          `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x0a0c11,setsar=1[${name}]`;
        const filter = [
          tile(0, 'a'), tile(1, 'b'),
          `[a][b]${side ? 'hstack' : 'vstack'}=inputs=2[v]`,
          '[0:a]asetpts=PTS-STARTPTS,aresample=48000:async=1[x]',
          '[1:a]asetpts=PTS-STARTPTS,aresample=48000:async=1[y]',
          '[x][y]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[ao]',
        ].join(';');
        args = [...input('pipe:0'), ...input('pipe:3'), '-filter_complex', filter, '-map', '[v]', '-map', '[ao]', ...encode(compositePreset), ...aac];
        what = `split-screen ${W}x${H}`;
      } else {
        const copyVideo = allowCopy && /h264|avc1/i.test(mime) && (/webm/i.test(mime) || flvIn);
        const copyAudio = allowCopy && flvIn;
        args = [...input('pipe:0'), '-map', '0:v:0', '-map', '0:a:0?',
          ...(copyVideo ? ['-c:v', 'copy'] : encode(x264Preset)),
          ...(copyAudio ? ['-c:a', 'copy'] : aac)];
        what = copyVideo ? 'pass-through' : 'encoding';
      }

      if (targets.length === 1) {
        args.push('-f', 'flv', '-flvflags', 'no_duration_filesize', targets[0].full);
      } else {
        args.push('-f', 'tee', targets.map((t) => `[f=flv:flvflags=no_duration_filesize:onfail=ignore]${t.full}`).join('|'));
      }
      args.unshift('-hide_banner', '-loglevel', 'warning', '-stats');

      if (ws.readyState !== 1) return; // client left while we were checking
      try {
        ff = spawn(ffmpegPath, args, { stdio: feed ? ['pipe', 'ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'], windowsHide: true });
      } catch (e) {
        return fail('Could not start FFmpeg: ' + e.message);
      }
      log(`[live] ${what} ${fps}fps ${vb}kbps -> ${targets.map((t) => t.base + '/****').join(' + ')}`);

      ff.on('error', (e) => fail('Could not start FFmpeg: ' + e.message));
      ff.stdin.on('error', () => {});
      if (feed) {
        ff.stdio[3].on('error', () => {});
        feed.attach(ff.stdio[3]);
      }
      ff.stderr.setEncoding('utf8');
      ff.stderr.on('data', (chunk) => {
        for (const line of chunk.split(/[\r\n]+/)) {
          if (!line.trim()) continue;
          // progress lines: "frame= … fps= …" when encoding; only "size= … time= … speed=" when the video is passed through
          if (/^(frame|size)=/.test(line.trim())) {
            const now = Date.now();
            if (now - lastStatus < 1000) continue;
            lastStatus = now;
            const num = (re) => { const x = line.match(re); return x ? parseFloat(x[1]) : null; };
            const speed = num(/speed=\s*([\d.]+)x/);
            let rate = num(/fps=\s*([\d.]+)/);
            if (rate === null && speed !== null && /time=\s*\d/.test(line)) rate = Math.round(speed * fps);
            send(ws, { type: 'status', fps: rate, kbps: num(/bitrate=\s*([\d.]+)kbits/), speed });
          } else {
            tail.push(redact(line));
            if (tail.length > 25) tail.shift();
          }
        }
      });
      ff.on('close', (code) => {
        log(`[live] ffmpeg exited (${code})`);
        if (feed) feed.detach(ff.stdio[3]);
        if (ended) return;
        ended = true;
        send(ws, {
          type: 'ended',
          code,
          message: code === 0 ? 'Stream ended.' : 'The stream stopped unexpectedly. Check the stream key and your internet connection.',
          log: code === 0 ? '' : tail.join('\n'),
        });
        ws.close();
      });
      for (const chunk of pending) ff.stdin.write(chunk);
      pending = [];
      send(ws, { type: 'ready', composite: !!feed });
    }

    ws.on('message', (data, isBinary) => {
      if (handedOff) return;
      if (isBinary) {
        if (ff) { if (ff.stdin.writable) ff.stdin.write(data); return; }
        // Media that arrives before FFmpeg is up (phones send codec headers right away) is kept.
        if (starting && pendingBytes < 8 * 1024 * 1024) { pending.push(data); pendingBytes += data.length; }
        return;
      }
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === 'start' && !starting) start(m).catch((e) => fail(e.message));
      if (m.type === 'stop' && ff) {
        ff.stdin.end();
        releaseFeed();
        setTimeout(() => { if (ff.exitCode === null) ff.kill('SIGKILL'); }, 8000);
      }
    });

    ws.on('close', () => {
      if (ff && ff.exitCode === null) {
        try { ff.stdin.end(); } catch {}
        releaseFeed();
        setTimeout(() => { if (ff.exitCode === null) ff.kill('SIGKILL'); }, 5000);
      }
    });
  };
};
