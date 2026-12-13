package app.asurastreaming.mobile;

import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Outline;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.graphics.drawable.GradientDrawable;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Size;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.widget.FrameLayout;

import java.util.Collections;

/**
 * A round, draggable selfie-camera bubble floating over the game. Because it is on screen,
 * the screen capture records it together with the game, like the face-cam of other streaming apps.
 * Needs the "Display over other apps" permission.
 */
final class CameraBubble {
    private final Context ctx;
    private final Handler bg;
    private final Handler main = new Handler(Looper.getMainLooper());
    private WindowManager wm;
    private FrameLayout root;
    private TextureView texture;
    private WindowManager.LayoutParams lp;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private Size preview;
    private int sensorOrientation = 270;
    private DisplayManager.DisplayListener displayListener;
    private volatile boolean removed;

    CameraBubble(Context ctx, Handler bg) {
        this.ctx = ctx;
        this.bg = bg;
    }

    void show() {
        main.post(this::showOnMain);
    }

    private int dp(int v) {
        return Math.round(v * ctx.getResources().getDisplayMetrics().density);
    }

    @SuppressLint("ClickableViewAccessibility")
    private void showOnMain() {
        if (removed) return;
        wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        int size = dp(120);
        root = new FrameLayout(ctx);
        root.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View v, Outline o) { o.setOval(0, 0, v.getWidth(), v.getHeight()); }
        });
        root.setClipToOutline(true);
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setStroke(dp(3), Color.parseColor("#FF3D57"));
        ring.setColor(Color.TRANSPARENT);
        root.setForeground(ring);
        root.setBackgroundColor(Color.BLACK);
        texture = new TextureView(ctx);
        root.addView(texture, new FrameLayout.LayoutParams(size, size));

        lp = new WindowManager.LayoutParams(size, size,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        lp.x = dp(16);
        lp.y = dp(64);
        root.setOnTouchListener(new View.OnTouchListener() {
            float sx, sy; int ox, oy;
            @Override public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        sx = e.getRawX(); sy = e.getRawY(); ox = lp.x; oy = lp.y; return true;
                    case MotionEvent.ACTION_MOVE:
                        lp.x = ox + Math.round(e.getRawX() - sx);
                        lp.y = oy + Math.round(e.getRawY() - sy);
                        try { wm.updateViewLayout(root, lp); } catch (Exception ignored) {}
                        return true;
                    default:
                        return false;
                }
            }
        });
        try {
            wm.addView(root, lp);
        } catch (Exception e) {
            root = null; // no "Display over other apps" permission: stream without the bubble
            return;
        }

        texture.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int h) { bg.post(() -> openCamera(st)); }
            @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) { applyTransform(); }
            @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) { return true; }
            @Override public void onSurfaceTextureUpdated(SurfaceTexture st) {}
        });

        displayListener = new DisplayManager.DisplayListener() {
            @Override public void onDisplayAdded(int id) {}
            @Override public void onDisplayRemoved(int id) {}
            @Override public void onDisplayChanged(int id) { if (id == Display.DEFAULT_DISPLAY) applyTransform(); }
        };
        ((DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE)).registerDisplayListener(displayListener, main);
    }

    @SuppressLint("MissingPermission")
    private void openCamera(SurfaceTexture st) {
        if (removed) return;
        try {
            CameraManager cm = (CameraManager) ctx.getSystemService(Context.CAMERA_SERVICE);
            String id = null;
            for (String c : cm.getCameraIdList()) {
                Integer facing = cm.getCameraCharacteristics(c).get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_FRONT) { id = c; break; }
            }
            if (id == null && cm.getCameraIdList().length > 0) id = cm.getCameraIdList()[0];
            if (id == null) return;
            CameraCharacteristics ch = cm.getCameraCharacteristics(id);
            Integer so = ch.get(CameraCharacteristics.SENSOR_ORIENTATION);
            if (so != null) sensorOrientation = so;
            StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            preview = choosePreview(map != null ? map.getOutputSizes(SurfaceTexture.class) : null);
            st.setDefaultBufferSize(preview.getWidth(), preview.getHeight());
            final Surface surface = new Surface(st);
            main.post(this::applyTransform);
            cm.openCamera(id, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice cd) {
                    if (removed) { cd.close(); return; }
                    camera = cd;
                    try {
                        cd.createCaptureSession(Collections.singletonList(surface), new CameraCaptureSession.StateCallback() {
                            @Override public void onConfigured(CameraCaptureSession s) {
                                if (removed) { s.close(); return; }
                                session = s;
                                try {
                                    CaptureRequest.Builder b = cd.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                                    b.addTarget(surface);
                                    s.setRepeatingRequest(b.build(), null, bg);
                                } catch (Exception ignored) {}
                            }
                            @Override public void onConfigureFailed(CameraCaptureSession s) {}
                        }, bg);
                    } catch (Exception ignored) {}
                }
                @Override public void onDisconnected(CameraDevice cd) { cd.close(); camera = null; }
                @Override public void onError(CameraDevice cd, int error) { cd.close(); camera = null; }
            }, bg);
        } catch (Exception ignored) {}
    }

    private static Size choosePreview(Size[] sizes) {
        if (sizes == null || sizes.length == 0) return new Size(640, 480);
        Size best = sizes[0];
        int bestScore = Integer.MAX_VALUE;
        for (Size s : sizes) {
            int shortSide = Math.min(s.getWidth(), s.getHeight());
            int score = Math.abs(shortSide - 480);
            if (score < bestScore) { bestScore = score; best = s; }
        }
        return best;
    }

    /** Rotates and center-crops the camera picture into the round bubble for the current screen rotation. */
    private void applyTransform() {
        if (texture == null || preview == null) return;
        int vw = texture.getWidth(), vh = texture.getHeight();
        if (vw == 0 || vh == 0) return;
        Display d = ((DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE)).getDisplay(Display.DEFAULT_DISPLAY);
        int rotation = d != null ? d.getRotation() : Surface.ROTATION_0;
        Matrix matrix = new Matrix();
        float cx = vw / 2f, cy = vh / 2f;
        float pw = preview.getWidth(), ph = preview.getHeight(); // sensor landscape
        if (rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270) {
            RectF view = new RectF(0, 0, vw, vh);
            RectF buffer = new RectF(0, 0, ph, pw);
            buffer.offset(cx - buffer.centerX(), cy - buffer.centerY());
            matrix.setRectToRect(view, buffer, Matrix.ScaleToFit.FILL);
            float scale = Math.max((float) vh / ph, (float) vw / pw);
            matrix.postScale(scale, scale, cx, cy);
            matrix.postRotate(90 * (rotation - 2), cx, cy);
        } else {
            // portrait: the picture arrives upright as ph x pw and is stretched to the view; crop instead
            float cw = ph, chh = pw;
            float scale = Math.max(vw / cw, vh / chh);
            matrix.setScale(cw * scale / vw, chh * scale / vh, cx, cy);
            if (rotation == Surface.ROTATION_180) matrix.postRotate(180, cx, cy);
        }
        texture.setTransform(matrix);
    }

    void remove() {
        removed = true;
        try { if (session != null) session.close(); } catch (Exception ignored) {}
        try { if (camera != null) camera.close(); } catch (Exception ignored) {}
        main.post(() -> {
            try {
                if (displayListener != null) ((DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE)).unregisterDisplayListener(displayListener);
            } catch (Exception ignored) {}
            try { if (root != null && wm != null) wm.removeView(root); } catch (Exception ignored) {}
        });
    }
}
