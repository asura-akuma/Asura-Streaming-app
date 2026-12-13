'use strict';
/*
 * Shared YouTube relay: receives the studio's encoded stream over a WebSocket and pushes it
 * to an RTMP server with FFmpeg. Used by the online server (website + phones) and by the
 * Windows app (which runs it locally on the streamer's own PC).
 *
 *   createIngest({ ffmpegPath, authorize, allowCopy, x264Preset, log }) -> (ws) => void
 *   authorize(startMessage) -> null when allowed, or an error string (may be async)
 *   allowCopy: pass H.264 video through without re-encoding (cheap for a small cloud server)
 */
const { spawn } = require('child_process');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

module.exports = function createIngest({ ffmpegPath, authorize, allowCopy = false, x264Preset = 'veryfast', log = console.log }) {
  return function onIngest(ws) {
    let ff = null;
    let starting = false;
    let key = '';
    let ended = false;
    let lastStatus = 0;
    const tail = [];
    const redact = (s) => (key ? s.split(key).join('****') : s);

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

      const base = String(m.url || '').trim().replace(/\/+$/, '');
      key = String(m.key || '').trim();
      if (!/^rtmps?:\/\/\S+$/i.test(base)) return fail('The server address must start with rtmp:// or rtmps://');
      if (!key || /[\s/?#]/.test(key)) return fail('That stream key does not look right. Copy it again from YouTube Studio.');

      const fps = m.fps === 60 ? 60 : 30;
      const vb = clamp(parseInt(m.videoBitrate, 10) || 4500, 1000, 12000);
      const copy = allowCopy && /h264|avc1/i.test(String(m.mime || '')) && /webm/i.test(String(m.mime || ''));
      const video = copy
        ? ['-c:v', 'copy']
        : ['-c:v', 'libx264', '-preset', x264Preset, '-tune', 'zerolatency', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
          '-r', String(fps), '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
          '-b:v', `${vb}k`, '-maxrate', `${vb}k`, '-bufsize', `${vb * 2}k`];
      const args = [
        '-hide_banner', '-loglevel', 'warning', '-stats',
        '-fflags', '+genpts+discardcorrupt',
        '-thread_queue_size', '1024',
        '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?',
        ...video,
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        '-f', 'flv', '-flvflags', 'no_duration_filesize',
        `${base}/${key}`,
      ];

      if (ws.readyState !== 1) return; // client left while we were checking
      try {
        ff = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      } catch (e) {
        return fail('Could not start FFmpeg: ' + e.message);
      }
      log(`[live] ${copy ? 'pass-through' : 'encoding'} ${fps}fps ${vb}kbps -> ${base}/****`);

      ff.on('error', (e) => fail('Could not start FFmpeg: ' + e.message));
      ff.stdin.on('error', () => {});
      ff.stderr.setEncoding('utf8');
      ff.stderr.on('data', (chunk) => {
        for (const line of chunk.split(/[\r\n]+/)) {
          if (!line.trim()) continue;
          if (/^frame=/.test(line.trim())) {
            const now = Date.now();
            if (now - lastStatus < 1000) continue;
            lastStatus = now;
            const num = (re) => { const x = line.match(re); return x ? parseFloat(x[1]) : null; };
            send(ws, { type: 'status', fps: num(/fps=\s*([\d.]+)/), kbps: num(/bitrate=\s*([\d.]+)kbits/), speed: num(/speed=\s*([\d.]+)x/) });
          } else {
            tail.push(redact(line));
            if (tail.length > 25) tail.shift();
          }
        }
      });
      ff.on('close', (code) => {
        log(`[live] ffmpeg exited (${code})`);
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
      send(ws, { type: 'ready' });
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (ff && ff.stdin.writable) ff.stdin.write(data);
        return;
      }
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === 'start' && !starting) start(m).catch((e) => fail(e.message));
      if (m.type === 'stop' && ff) {
        ff.stdin.end();
        setTimeout(() => { if (ff.exitCode === null) ff.kill('SIGKILL'); }, 8000);
      }
    });

    ws.on('close', () => {
      if (ff && ff.exitCode === null) {
        try { ff.stdin.end(); } catch {}
        setTimeout(() => { if (ff.exitCode === null) ff.kill('SIGKILL'); }, 5000);
      }
    });
  };
};
