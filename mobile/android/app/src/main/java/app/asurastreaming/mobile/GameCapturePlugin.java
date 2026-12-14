package app.asurastreaming.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.List;

/**
 * JavaScript bridge for phone game streaming: window.Capacitor.Plugins.GameCapture
 *   isSupported()            -> { supported, gameAudio, overlay, running, version }
 *   openOverlaySettings()    opens "Display over other apps" for the camera bubble
 *   start({ wsUrl, start, height, fps, videoBitrate, gameAudio, mic, cameraBubble, gameVolume, micVolume })
 *   stop()
 *   patchRecording({ uri, offsets, tail })  finishes a saved MP4 so every player can play it (see public/mp4fix.js)
 *   events: state {state: connecting|standby|live|ended|stopped|error, message}, status, local, notice
 */
@CapacitorPlugin(
    name = "GameCapture",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
    }
)
public class GameCapturePlugin extends Plugin {

    @Override
    public void load() {
        CaptureService.listener = (name, data) -> {
            try { notifyListeners(name, JSObject.fromJSONObject(data)); } catch (Exception ignored) {}
        };
    }

    private boolean overlayAllowed() {
        return Settings.canDrawOverlays(getContext());
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject r = new JSObject();
        r.put("supported", true);
        r.put("gameAudio", Build.VERSION.SDK_INT >= 29);
        r.put("overlay", overlayAllowed());
        r.put("running", CaptureService.running != null);
        try {
            r.put("version", getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).versionName);
        } catch (Exception ignored) {}
        call.resolve(r);
    }

    @PluginMethod
    public void openOverlaySettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (CaptureService.running != null) { call.reject("Already streaming. Stop first."); return; }
        if (call.getString("wsUrl") == null || call.getObject("start") == null) { call.reject("Missing stream settings."); return; }
        List<String> need = new ArrayList<>();
        if (call.getBoolean("mic", true) || call.getBoolean("gameAudio", true)) need.add("microphone");
        if (call.getBoolean("cameraBubble", false)) need.add("camera");
        if (Build.VERSION.SDK_INT >= 33) need.add("notifications");
        List<String> missing = new ArrayList<>();
        for (String a : need) if (getPermissionState(a) != PermissionState.GRANTED) missing.add(a);
        if (missing.isEmpty()) askForScreen(call);
        else requestPermissionForAliases(missing.toArray(new String[0]), call, "afterPermissions");
    }

    @PermissionCallback
    private void afterPermissions(PluginCall call) {
        askForScreen(call);
    }

    private void askForScreen(PluginCall call) {
        MediaProjectionManager mpm = (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        startActivityForResult(call, mpm.createScreenCaptureIntent(), "afterScreenConsent");
    }

    @ActivityCallback
    private void afterScreenConsent(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Screen capture was not allowed.");
            return;
        }
        try {
            boolean audioPerm = getPermissionState("microphone") == PermissionState.GRANTED;
            boolean camPerm = getPermissionState("camera") == PermissionState.GRANTED;
            boolean bubble = call.getBoolean("cameraBubble", false) && camPerm && overlayAllowed();
            JSONObject cfg = new JSONObject(call.getData().toString());
            cfg.put("audioPermission", audioPerm);
            cfg.put("cameraBubble", bubble);
            Intent svc = new Intent(getContext(), CaptureService.class)
                .putExtra("resultCode", result.getResultCode())
                .putExtra("data", result.getData())
                .putExtra("config", cfg.toString());
            ContextCompat.startForegroundService(getContext(), svc);
            JSObject r = new JSObject();
            r.put("started", true);
            r.put("cameraBubble", bubble);
            r.put("audio", audioPerm);
            r.put("gameAudio", audioPerm && Build.VERSION.SDK_INT >= 29 && call.getBoolean("gameAudio", true));
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Could not start: " + e.getMessage());
        }
    }

    @PluginMethod
    public void patchRecording(PluginCall call) {
        try {
            File file = new File(Uri.parse(call.getString("uri")).getPath()).getCanonicalFile();
            // only our own recordings may be changed
            if (!file.getName().endsWith(".mp4") || !"Asura Streaming".equals(file.getParentFile().getName())) {
                call.reject("Not a recording.");
                return;
            }
            byte[] tail = Base64.decode(call.getString("tail"), Base64.DEFAULT);
            JSArray offsets = call.getArray("offsets");
            try (RandomAccessFile f = new RandomAccessFile(file, "rw")) {
                f.seek(f.length());
                f.write(tail); // the new index first, then hide the old headers
                for (int i = 0; i < offsets.length(); i++) {
                    f.seek(offsets.getLong(i));
                    f.write(new byte[] { 'f', 'r', 'e', 'e' });
                }
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not finish the recording: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        CaptureService s = CaptureService.running;
        if (s != null) s.requestStop();
        call.resolve();
    }
}
