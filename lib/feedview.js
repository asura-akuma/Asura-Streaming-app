'use strict';
/*
 * /feedview – lets the studio host watch a phone's game as normal video.
 *
 * Browser -> { token, party, user }   (only the studio host may watch)
 * Server  -> { type: 'codecs', codecs: 'avc1.42e01f,mp4a.40.2' }, then binary fragmented MP4
 *            that the browser plays through MediaSource. FFmpeg only re-packs (no re-encode),
 *            so this costs the server almost nothing.
 */
const { spawn } = require('child_process');

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function createFeedView({ ffmpegPath, check, log = console.log }) {
  return (ws) => {
    let ff = null, feed = null, done = false;
    const finish = (message) => {
      if (done) return;
      done = true;
      if (message) send(ws, { type: 'error', message });
      if (feed && ff) feed.detach(ff.stdin);
      if (ff) { try { ff.stdin.end(); } catch {} try { ff.kill('SIGKILL'); } catch {} }
      try { ws.close(); } catch {}
    };
    const timer = setTimeout(() => finish('Timed out.'), 10000);
    ws.once('message', (data) => {
      clearTimeout(timer);
      let m;
      try { m = JSON.parse(data.toString()); } catch { return finish('Bad request.'); }
      const res = check(m);
      if (typeof res === 'string') return finish(res);
      feed = res;
      ff = spawn(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-fflags', '+nobuffer',
        '-probesize', '65536', '-analyzeduration', '500000',
        '-f', 'flv', '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
        '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '100000',
        'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      ff.on('error', (e) => finish('Could not start FFmpeg: ' + e.message));
      ff.stdin.on('error', () => {});
      ff.stderr.on('data', (d) => log('[feedview] ' + String(d).trim()));
      ff.stdout.on('data', (chunk) => {
        if (ws.readyState !== 1) return;
        if (ws.bufferedAmount > 8 * 1024 * 1024) return finish('The connection to the studio is too slow.');
        ws.send(chunk);
      });
      ff.on('close', () => finish());
      send(ws, { type: 'codecs', codecs: feed.codecs });
      if (!feed.attach(ff.stdin)) finish('The phone game is not ready yet.');
    });
    ws.on('close', () => finish());
    ws.on('error', () => finish());
  };
}

module.exports = { createFeedView };
