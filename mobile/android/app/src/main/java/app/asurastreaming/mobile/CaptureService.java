package app.asurastreaming.mobile;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.Surface;

import androidx.core.app.NotificationCompat;

import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Foreground service that streams the phone's screen (the game), the game's sound, the mic
 * and an optional floating selfie-camera bubble to the Asura Streaming server, which sends it
 * to YouTube (alone, or combined with player 2's phone into one split screen).
 */
public class CaptureService extends Service {
    private static final String TAG = "AsuraCapture";
    public static final String ACTION_STOP = "app.asurastreaming.mobile.STOP";
    private static final String CHANNEL_ID = "asura_live";
    private static final int NOTIFICATION_ID = 7;
    private static final int SAMPLE_RATE = 48000;
    private static final int AAC_FRAME = 1024;
    private static final long QUEUE_HIGH = 3_000_000;  // bytes waiting to upload: start dropping video
    private static final long QUEUE_LOW = 600_000;     // resume at the next keyframe below this

    public interface Listener { void onEvent(String name, JSONObject data); }
    static volatile Listener listener;
    static volatile CaptureService running;

    private final Object lock = new Object();
    private HandlerThread bgThread;
    private Handler bg;
    private JSONObject config;
    private volatile boolean active;
    private boolean finished;

    private MediaProjection projection;
    private MediaProjection.Callback projectionCallback;
    private VirtualDisplay display;
    private MediaCodec videoEncoder;
    private MediaCodec audioEncoder;
    private Surface inputSurface;
    private AudioRecord gameRec;
    private AudioRecord micRec;
    private Thread videoThread;
    private Thread audioThread;
    private CameraBubble bubble;
    private float gameVolume = 1f;
    private float micVolume = 1f;

    private OkHttpClient http;
    private WebSocket socket;
    private boolean socketOpen;
    private byte[] videoConfig;
    private byte[] audioConfig;
    private boolean initSent;
    private boolean sending;
    private boolean waitKey = true;
    private boolean dropping;
    private long baseUs = -1;
    private volatile int framesThisSecond;
    private volatile int lastFps;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { stopSelf(); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(intent.getAction())) {
            shutdown("stopped", null);
            return START_NOT_STICKY;
        }
        if (running != null) return START_NOT_STICKY;
        running = this;
        try {
            config = new JSONObject(intent.getStringExtra("config"));
            gameVolume = (float) config.optDouble("gameVolume", 1.0);
            micVolume = (float) config.optDouble("micVolume", 1.0);
            boolean audioPerm = config.optBoolean("audioPermission", false);
            boolean wantCamera = config.optBoolean("cameraBubble", false);
            startInForeground(audioPerm, wantCamera);

            bgThread = new HandlerThread("asura-capture");
            bgThread.start();
            bg = new Handler(bgThread.getLooper());

            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            Intent data = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra("data", Intent.class)
                : intent.getParcelableExtra("data");
            projection = mpm.getMediaProjection(intent.getIntExtra("resultCode", 0), data);
            if (projection == null) throw new IllegalStateException("Screen capture was not allowed.");
            projectionCallback = new MediaProjection.Callback() {
                @Override public void onStop() { shutdown("stopped", null); }
            };
            projection.registerCallback(projectionCallback, bg);

            active = true;
            startVideo();
            startAudio(audioPerm);
            connect();
            if (wantCamera) {
                bubble = new CameraBubble(this, bg);
                try { bubble.show(); } catch (Exception e) { Log.w(TAG, "camera bubble", e); bubble = null; emitNotice("The camera bubble could not start: " + e.getMessage()); }
            }
            emitState("connecting", null);
        } catch (Exception e) {
            Log.e(TAG, "start failed", e);
            shutdown("error", e.getMessage() != null ? e.getMessage() : e.toString());
        }
        return START_NOT_STICKY;
    }

    public void requestStop() { shutdown("stopped", null); }

    /* ------------------------------------------------------------------ notification */
    private void startInForeground(boolean audioPerm, boolean camera) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Live streaming", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shown while Asura Streaming is sending your game");
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Intent stop = new Intent(this, CaptureService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentTitle("Asura Streaming")
            .setContentText("Sending your game – tap to open")
            .setOngoing(true)
            .setContentIntent(openPi)
            .addAction(android.R.drawable.ic_media_pause, "Stop", stopPi)
            .build();
        if (Build.VERSION.SDK_INT >= 29) {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            if (Build.VERSION.SDK_INT >= 30) {
                if (audioPerm) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                if (camera) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            }
            startForeground(NOTIFICATION_ID, n, type);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    /* ------------------------------------------------------------------ video */
    private void startVideo() throws Exception {
        DisplayMetrics dm = new DisplayMetrics();
        Display d = ((DisplayManager) getSystemService(Context.DISPLAY_SERVICE)).getDisplay(Display.DEFAULT_DISPLAY);
        d.getRealMetrics(dm);
        int longSide = Math.max(dm.widthPixels, dm.heightPixels);
        int shortSide = Math.min(dm.widthPixels, dm.heightPixels);
        int height = config.optInt("height", 720);
        int width = Math.round(height * (float) longSide / shortSide / 16f) * 16; // landscape, the phone's own shape
        if (width > 1920) { width = 1920; height = Math.round(1920f * shortSide / longSide / 2f) * 2; }
        int fps = config.optInt("fps", 30);
        int bitrate = config.optInt("videoBitrate", 4500) * 1000;

        try {
            videoEncoder = createVideoEncoder(width, height, fps, bitrate);
        } catch (Exception e) {
            Log.w(TAG, "encoder " + width + "x" + height + " failed, using 1280x720", e);
            width = 1280; height = 720;
            videoEncoder = createVideoEncoder(width, height, fps, bitrate);
        }
        inputSurface = videoEncoder.createInputSurface();
        videoEncoder.start();
        display = projection.createVirtualDisplay("AsuraStreaming", width, height, dm.densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, inputSurface, null, bg);
        Log.i(TAG, "capturing " + width + "x" + height + "@" + fps);

        videoThread = new Thread(this::drainVideo, "asura-video");
        videoThread.start();
    }

    private MediaCodec createVideoEncoder(int w, int h, int fps, int bitrate) throws Exception {
        MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h);
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        f.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 1_000_000L / fps);
        if (Build.VERSION.SDK_INT >= 29) f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        MediaCodec c = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        try {
            c.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        } catch (Exception e) {
            c.release();
            throw e;
        }
        return c;
    }

    private void drainVideo() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long second = System.nanoTime();
        int count = 0;
        while (active) {
            int idx;
            try { idx = videoEncoder.dequeueOutputBuffer(info, 10_000); } catch (Exception e) { break; }
            if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                MediaFormat f = videoEncoder.getOutputFormat();
                byte[] c0 = bytes(f.getByteBuffer("csd-0"));
                byte[] c1 = bytes(f.getByteBuffer("csd-1"));
                if (c0 != null) setVideoConfig(c0, c1);
            } else if (idx >= 0) {
                ByteBuffer buf = videoEncoder.getOutputBuffer(idx);
                if (buf != null && info.size > 0) {
                    byte[] b = new byte[info.size];
                    buf.position(info.offset);
                    buf.get(b, 0, info.size);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                        if (videoConfig == null) setVideoConfig(b, null);
                    } else {
                        count++;
                        onVideo(b, info.presentationTimeUs, (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0);
                    }
                }
                videoEncoder.releaseOutputBuffer(idx, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break;
            }
            long now = System.nanoTime();
            if (now - second >= 1_000_000_000L) { lastFps = count; count = 0; second = now; }
        }
    }

    private void setVideoConfig(byte[] c0, byte[] c1) {
        try {
            byte[] tag = FlvMuxer.videoConfigTag(c0, c1);
            synchronized (lock) { videoConfig = tag; trySendInit(); }
        } catch (Exception e) {
            Log.w(TAG, "bad codec config", e);
        }
    }

    private void requestKeyframe() {
        try {
            Bundle b = new Bundle();
            b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
            if (videoEncoder != null) videoEncoder.setParameters(b);
        } catch (Exception ignored) {}
    }

    private void onVideo(byte[] frame, long ptsUs, boolean key) {
        synchronized (lock) {
            if (!initSent || !sending || socket == null) return;
            if (waitKey) {
                if (!key) return;
                waitKey = false;
                baseUs = ptsUs;
            }
            long queued = socket.queueSize();
            if (dropping) {
                if (!key || queued > QUEUE_LOW) return;
                dropping = false;
            } else if (queued > QUEUE_HIGH) {
                dropping = true; // the upload is too slow: skip frames until it catches up
                requestKeyframe();
                return;
            }
            byte[] tag = FlvMuxer.videoTag(frame, 0, frame.length, ts(ptsUs), key);
            if (tag != null) socket.send(ByteString.of(tag));
        }
    }

    /* ------------------------------------------------------------------ audio */
    @SuppressLint("MissingPermission")
    private void startAudio(boolean audioPerm) throws Exception {
        if (audioPerm && config.optBoolean("gameAudio", true) && Build.VERSION.SDK_INT >= 29) {
            try {
                AudioPlaybackCaptureConfiguration c = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                    .build();
                AudioFormat fmt = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build();
                int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
                gameRec = new AudioRecord.Builder().setAudioFormat(fmt)
                    .setBufferSizeInBytes(Math.max(min * 2, SAMPLE_RATE * 4 / 5))
                    .setAudioPlaybackCaptureConfig(c).build();
                gameRec.startRecording();
            } catch (Exception e) {
                Log.w(TAG, "game audio", e);
                gameRec = null;
                emitNotice("Game sound can't be captured on this phone.");
            }
        }
        if (audioPerm && config.optBoolean("mic", true)) {
            try {
                int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                micRec = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min * 2, SAMPLE_RATE * 2 / 5));
                micRec.startRecording();
            } catch (Exception e) {
                Log.w(TAG, "mic", e);
                micRec = null;
                emitNotice("The microphone could not start.");
            }
        }
        MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, SAMPLE_RATE, 2);
        f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        f.setInteger(MediaFormat.KEY_BIT_RATE, 160_000);
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
        audioEncoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        audioEncoder.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        audioEncoder.start();
        audioThread = new Thread(this::audioLoop, "asura-audio");
        audioThread.start();
    }

    /** Mixes game sound + mic on a steady clock (silence when a source has nothing) and encodes AAC. */
    private void audioLoop() {
        ShortFifo game = new ShortFifo(SAMPLE_RATE * 2 * 2);
        ShortFifo mic = new ShortFifo(SAMPLE_RATE * 2);
        short[] tmp = new short[8192];
        short[] g = new short[AAC_FRAME * 2];
        short[] m = new short[AAC_FRAME];
        short[] mix = new short[AAC_FRAME * 2];
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long t0 = System.nanoTime();
        long produced = 0;
        long lastStats = t0;
        while (active) {
            try {
                if (gameRec != null) { int n = gameRec.read(tmp, 0, tmp.length, AudioRecord.READ_NON_BLOCKING); if (n > 0) game.write(tmp, n); }
                if (micRec != null) { int n = micRec.read(tmp, 0, tmp.length, AudioRecord.READ_NON_BLOCKING); if (n > 0) mic.write(tmp, n); }
                long due = (System.nanoTime() - t0) * SAMPLE_RATE / 1_000_000_000L / AAC_FRAME;
                while (produced < due && active) {
                    // keep latency low if a source runs ahead of the clock
                    if (game.size() > AAC_FRAME * 2 * 6) game.skip(game.size() - AAC_FRAME * 2 * 2);
                    if (mic.size() > AAC_FRAME * 6) mic.skip(mic.size() - AAC_FRAME * 2);
                    int gn = game.read(g, AAC_FRAME * 2);
                    int mn = mic.read(m, AAC_FRAME);
                    for (int i = gn; i < g.length; i++) g[i] = 0;
                    for (int i = mn; i < m.length; i++) m[i] = 0;
                    for (int i = 0; i < AAC_FRAME; i++) {
                        float v = m[i] * micVolume;
                        mix[2 * i] = clip(g[2 * i] * gameVolume + v);
                        mix[2 * i + 1] = clip(g[2 * i + 1] * gameVolume + v);
                    }
                    long pts = t0 / 1000 + produced * AAC_FRAME * 1_000_000L / SAMPLE_RATE;
                    int in = audioEncoder.dequeueInputBuffer(2_000);
                    if (in >= 0) {
                        ByteBuffer ib = audioEncoder.getInputBuffer(in);
                        ib.clear();
                        ib.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(mix);
                        audioEncoder.queueInputBuffer(in, 0, mix.length * 2, pts, 0);
                    }
                    produced++;
                }
                for (;;) {
                    int out = audioEncoder.dequeueOutputBuffer(info, 0);
                    if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        byte[] asc = bytes(audioEncoder.getOutputFormat().getByteBuffer("csd-0"));
                        if (asc != null) synchronized (lock) { audioConfig = FlvMuxer.audioConfigTag(asc); trySendInit(); }
                    } else if (out >= 0) {
                        ByteBuffer ob = audioEncoder.getOutputBuffer(out);
                        if (ob != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                            byte[] b = new byte[info.size];
                            ob.position(info.offset);
                            ob.get(b, 0, info.size);
                            onAudio(b, info.presentationTimeUs);
                        } else if (ob != null && info.size > 0 && audioConfig == null) {
                            byte[] b = new byte[info.size];
                            ob.position(info.offset);
                            ob.get(b, 0, info.size);
                            synchronized (lock) { audioConfig = FlvMuxer.audioConfigTag(b); trySendInit(); }
                        }
                        audioEncoder.releaseOutputBuffer(out, false);
                    } else {
                        break;
                    }
                }
                long now = System.nanoTime();
                if (now - lastStats > 2_000_000_000L) {
                    lastStats = now;
                    JSONObject s = new JSONObject();
                    s.put("localFps", lastFps);
                    s.put("queued", socket != null ? socket.queueSize() : 0);
                    s.put("sending", sending);
                    emit("local", s);
                }
                Thread.sleep(5);
            } catch (InterruptedException e) {
                break;
            } catch (Exception e) {
                if (active) Log.w(TAG, "audio loop", e);
                break;
            }
        }
    }

    private static short clip(float v) {
        return (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, v));
    }

    private void onAudio(byte[] frame, long ptsUs) {
        synchronized (lock) {
            if (!initSent || !sending || socket == null || waitKey || baseUs < 0 || ptsUs < baseUs) return;
            if (socket.queueSize() > QUEUE_HIGH * 2) return;
            socket.send(ByteString.of(FlvMuxer.audioTag(frame, 0, frame.length, ts(ptsUs))));
        }
    }

    private int ts(long ptsUs) {
        return (int) Math.max(0, (ptsUs - baseUs) / 1000);
    }

    /* ------------------------------------------------------------------ upload */
    private void connect() throws Exception {
        http = new OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build();
        final String start = config.getJSONObject("start").toString();
        Request req = new Request.Builder().url(config.getString("wsUrl")).build();
        socket = http.newWebSocket(req, new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                ws.send(start);
                synchronized (lock) { socketOpen = true; trySendInit(); }
            }
            @Override public void onMessage(WebSocket ws, String text) { onServer(text); }
            @Override public void onFailure(WebSocket ws, Throwable t, Response response) {
                if (active) shutdown("error", "Lost the connection to the server (" + t.getMessage() + ").");
            }
            @Override public void onClosed(WebSocket ws, int code, String reason) {
                if (active) shutdown("ended", null);
            }
        });
    }

    /** Sends the FLV header + codec headers once both encoders know their settings. */
    private void trySendInit() {
        if (!socketOpen || initSent || videoConfig == null || audioConfig == null || socket == null) return;
        byte[] h = FlvMuxer.header();
        byte[] all = new byte[h.length + videoConfig.length + audioConfig.length];
        System.arraycopy(h, 0, all, 0, h.length);
        System.arraycopy(videoConfig, 0, all, h.length, videoConfig.length);
        System.arraycopy(audioConfig, 0, all, h.length + videoConfig.length, audioConfig.length);
        socket.send(ByteString.of(all));
        initSent = true;
    }

    private void onServer(String text) {
        try {
            JSONObject m = new JSONObject(text);
            String type = m.optString("type");
            switch (type) {
                case "ready":
                    synchronized (lock) { sending = true; waitKey = true; baseUs = -1; dropping = false; }
                    requestKeyframe();
                    emitState("live", null);
                    break;
                case "keyframe": // another viewer joined the same phone game
                    requestKeyframe();
                    break;
                case "standby":
                    synchronized (lock) { sending = false; }
                    emitState("standby", null);
                    break;
                case "status":
                    emit("status", m);
                    break;
                case "ended":
                    shutdown("ended", m.optString("message", null));
                    break;
                case "error":
                    shutdown("error", m.optString("message", "The server stopped the stream."));
                    break;
                default:
                    break;
            }
        } catch (Exception e) {
            Log.w(TAG, "server message", e);
        }
    }

    /* ------------------------------------------------------------------ stop */
    private void shutdown(String state, String message) {
        synchronized (this) {
            if (finished) return;
            finished = true;
        }
        active = false;
        try {
            if (socket != null) {
                socket.send("{\"type\":\"stop\"}");
                socket.close(1000, null);
            }
        } catch (Exception ignored) {}
        if (bubble != null) { try { bubble.remove(); } catch (Exception ignored) {} }
        join(videoThread);
        join(audioThread);
        if (display != null) { try { display.release(); } catch (Exception ignored) {} }
        releaseCodec(videoEncoder);
        releaseCodec(audioEncoder);
        if (inputSurface != null) inputSurface.release();
        releaseRec(gameRec);
        releaseRec(micRec);
        if (projection != null) {
            try { projection.unregisterCallback(projectionCallback); } catch (Exception ignored) {}
            try { projection.stop(); } catch (Exception ignored) {}
        }
        if (http != null) http.dispatcher().executorService().shutdown();
        if (bgThread != null) bgThread.quitSafely();
        emitState(state, message);
        running = null;
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        shutdown("stopped", null);
        super.onDestroy();
    }

    private static void join(Thread t) {
        if (t == null || t == Thread.currentThread()) return;
        try { t.join(1500); } catch (InterruptedException ignored) {}
    }

    private static void releaseCodec(MediaCodec c) {
        if (c == null) return;
        try { c.stop(); } catch (Exception ignored) {}
        try { c.release(); } catch (Exception ignored) {}
    }

    private static void releaseRec(AudioRecord r) {
        if (r == null) return;
        try { r.stop(); } catch (Exception ignored) {}
        try { r.release(); } catch (Exception ignored) {}
    }

    private static byte[] bytes(ByteBuffer b) {
        if (b == null) return null;
        ByteBuffer d = b.duplicate();
        d.position(0);
        byte[] r = new byte[d.remaining()];
        d.get(r);
        return r;
    }

    /* ------------------------------------------------------------------ events to the app */
    private void emit(String name, JSONObject data) {
        Listener l = listener;
        if (l != null) l.onEvent(name, data);
    }

    private void emitState(String state, String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("state", state);
            if (message != null) o.put("message", message);
            emit("state", o);
        } catch (Exception ignored) {}
    }

    private void emitNotice(String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("message", message);
            emit("notice", o);
        } catch (Exception ignored) {}
    }

    /** Tiny FIFO of PCM samples. */
    static final class ShortFifo {
        private final short[] buf;
        private int head, tail, count;
        ShortFifo(int capacity) { buf = new short[capacity]; }
        int size() { return count; }
        void write(short[] src, int n) {
            for (int i = 0; i < n; i++) {
                if (count == buf.length) { head = (head + 1) % buf.length; count--; }
                buf[tail] = src[i];
                tail = (tail + 1) % buf.length;
                count++;
            }
        }
        int read(short[] dst, int n) {
            int r = Math.min(n, count);
            for (int i = 0; i < r; i++) { dst[i] = buf[head]; head = (head + 1) % buf.length; }
            count -= r;
            return r;
        }
        void skip(int n) {
            int r = Math.min(n, count);
            head = (head + r) % buf.length;
            count -= r;
        }
    }
}
