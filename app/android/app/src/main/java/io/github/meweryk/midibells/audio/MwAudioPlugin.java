package io.github.meweryk.midibells.audio;

import android.Manifest;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.SystemClock;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Мост JS -> нативный звук (window.Capacitor.Plugins.MwAudio).
 * Защита от перегрузки: все числа проверяются и ограничиваются, частые запросы
 * осциллограммы/анализа отдают последний результат вместо нового расчёта.
 */
@CapacitorPlugin(
    name = "MwAudio",
    permissions = { @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class MwAudioPlugin extends Plugin {
    private static final int MAX_SLOTS = 64;
    private static final long SCOPE_MIN_MS = 8;
    private static final long ANALYZE_MIN_MS = 15;

    private boolean playing = false, keepAlive = false;
    private long lastScope = 0, lastAnalyze = 0;
    private JSObject cachedScope = null, cachedAnalysis = null;

    // ---------- вспомогательное ----------
    private static float num(PluginCall call, String key, float def, float min, float max) {
        Double d = call.getDouble(key);
        return clamp(d == null ? def : d.floatValue(), def, min, max);
    }
    private static float num(JSONObject o, String key, float def, float min, float max) {
        double d = o.optDouble(key, def);
        return clamp((float) d, def, min, max);
    }
    private static float clamp(float v, float def, float min, float max) {
        if (Float.isNaN(v) || Float.isInfinite(v)) return def;
        return v < min ? min : (v > max ? max : v);
    }

    private void updateService() {
        if (playing || keepAlive) MwPlaybackService.start(getContext());
        else MwPlaybackService.stop(getContext());
    }

    private JSObject infoObject() {
        int[] i = MwAudioNative.nInfo();
        JSObject r = new JSObject();
        if (i == null || i.length < 10) return r;
        r.put("sampleRate", i[0]);
        r.put("framesPerBurst", i[1]);
        r.put("bufferFrames", i[2]);
        r.put("bufferCapacity", i[3]);
        r.put("xruns", i[4]);
        r.put("api", i[5] == 1 ? "AAudio" : (i[5] == 2 ? "OpenSL ES" : "?"));
        r.put("exclusive", i[6] == 1);
        r.put("running", i[7] == 1);
        r.put("inputRate", i[8]);
        r.put("inputRunning", i[9] == 1);
        if (i[0] > 0) r.put("latencyMs", Math.round(i[2] * 10000.0 / i[0]) / 10.0);
        PackageManager pm = getContext().getPackageManager();
        r.put("lowLatencyFeature", pm.hasSystemFeature(PackageManager.FEATURE_AUDIO_LOW_LATENCY));
        r.put("proAudioFeature", pm.hasSystemFeature(PackageManager.FEATURE_AUDIO_PRO));
        AudioManager am = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
        if (am != null) {
            r.put("deviceSampleRate", am.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE));
            r.put("deviceBurst", am.getProperty(AudioManager.PROPERTY_OUTPUT_FRAMES_PER_BUFFER));
        }
        return r;
    }

    // ---------- синтез ----------
    @PluginMethod
    public void start(PluginCall call) {
        int sr = (int) num(call, "sampleRate", 0, 0, 192000);
        if (!MwAudioNative.nStart(sr)) { call.reject("Не удалось открыть аудиовыход"); return; }
        playing = true;
        if (Boolean.TRUE.equals(call.getBoolean("background", true))) updateService();
        call.resolve(infoObject());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        MwAudioNative.nStop();
        playing = false;
        cachedScope = null;
        updateService();
        call.resolve();
    }

    @PluginMethod
    public void info(PluginCall call) { call.resolve(infoObject()); }

    private static void applyVoice(JSONObject v) {
        int slot = v.optInt("slot", -1);
        if (slot < 0 || slot >= MAX_SLOTS) return;
        MwAudioNative.nSetVoice(slot,
            num(v, "freq", 440, 0, 96000),
            num(v, "gain", 0, 0, 1),
            num(v, "pan", 0, -1, 1),
            Math.max(0, Math.min(3, v.optInt("wave", 0))),
            num(v, "phase", 0, -3600, 3600),
            num(v, "fmDev", 0, 0, 96000),
            v.optBoolean("restart", false));
    }

    @PluginMethod
    public void setVoice(PluginCall call) {
        applyVoice(call.getData());
        call.resolve();
    }

    /** Пакетное обновление голосов: { voices: [...], releaseOthers: bool } */
    @PluginMethod
    public void setVoices(PluginCall call) {
        JSArray arr = call.getArray("voices");
        if (arr == null || arr.length() > MAX_SLOTS) { call.reject("voices: от 0 до " + MAX_SLOTS); return; }
        boolean[] used = new boolean[MAX_SLOTS];
        for (int i = 0; i < arr.length(); i++) {
            JSONObject v = arr.optJSONObject(i);
            if (v == null) continue;
            int slot = v.optInt("slot", -1);
            if (slot >= 0 && slot < MAX_SLOTS) used[slot] = true;
            applyVoice(v);
        }
        if (Boolean.TRUE.equals(call.getBoolean("releaseOthers", false))) {
            for (int s = 0; s < MAX_SLOTS; s++) if (!used[s]) MwAudioNative.nReleaseVoice(s);
        }
        call.resolve();
    }

    @PluginMethod
    public void releaseVoice(PluginCall call) {
        Integer slot = call.getInt("slot");
        if (slot != null && slot >= 0 && slot < MAX_SLOTS) MwAudioNative.nReleaseVoice(slot);
        call.resolve();
    }

    @PluginMethod
    public void releaseAll(PluginCall call) { MwAudioNative.nReleaseAll(); call.resolve(); }

    @PluginMethod
    public void setMaster(PluginCall call) { MwAudioNative.nSetMaster(num(call, "gain", 0.8f, 0, 1)); call.resolve(); }

    @PluginMethod
    public void setFm(PluginCall call) { MwAudioNative.nSetFm(num(call, "freq", 0, 0, 20000)); call.resolve(); }

    @PluginMethod
    public void scope(PluginCall call) {
        long now = SystemClock.elapsedRealtime();
        if (cachedScope != null && now - lastScope < SCOPE_MIN_MS) { call.resolve(cachedScope); return; }
        int frames = (int) num(call, "frames", 1024, 16, 4096);
        float[] d = MwAudioNative.nScope(frames);
        JSObject r = new JSObject();
        if (d != null) {
            int n = d.length / 2;
            JSONArray l = new JSONArray(), rr = new JSONArray();
            try {
                for (int i = 0; i < n; i++) { l.put(round4(d[i])); rr.put(round4(d[n + i])); }
            } catch (Exception ignored) {}
            r.put("left", l);
            r.put("right", rr);
        }
        lastScope = now;
        cachedScope = r;
        call.resolve(r);
    }

    private static double round4(float v) { return Math.round(v * 10000.0) / 10000.0; }

    // ---------- микрофон и анализ ----------
    @PluginMethod
    public void startInput(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermission");
            return;
        }
        startInputGranted(call);
    }

    @PermissionCallback
    private void micPermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) startInputGranted(call);
        else call.reject("Нет доступа к микрофону", "PERMISSION_DENIED");
    }

    private void startInputGranted(PluginCall call) {
        if (!MwAudioNative.nStartInput()) { call.reject("Не удалось открыть микрофон"); return; }
        call.resolve(infoObject());
    }

    @PluginMethod
    public void stopInput(PluginCall call) {
        MwAudioNative.nStopInput();
        cachedAnalysis = null;
        call.resolve();
    }

    @PluginMethod
    public void analyze(PluginCall call) {
        long now = SystemClock.elapsedRealtime();
        if (cachedAnalysis != null && now - lastAnalyze < ANALYZE_MIN_MS) { call.resolve(cachedAnalysis); return; }
        int fft = (int) num(call, "fftSize", 4096, 1024, 16384);
        int bins = (int) num(call, "bins", 256, 16, 1024);
        float minHz = num(call, "minHz", 30, 10, 20000);
        float maxHz = num(call, "maxHz", 8000, 20, 96000);
        int peaks = (int) num(call, "peaks", 8, 0, 32);
        float[] d = MwAudioNative.nAnalyze(fft, bins, minHz, maxHz, peaks);
        JSObject r = new JSObject();
        if (d == null || d.length < 5) {
            r.put("ready", false);
            call.resolve(r);
            return;
        }
        int np = (int) d[4];
        r.put("ready", true);
        r.put("sampleRate", d[0]);
        r.put("rmsDb", round1(d[1]));
        r.put("pitch", Math.round(d[2] * 1000.0) / 1000.0);
        r.put("clarity", Math.round(d[3] * 100.0) / 100.0);
        JSONArray pk = new JSONArray(), sp = new JSONArray();
        try {
            for (int i = 0; i < np; i++) {
                JSONObject p = new JSONObject();
                p.put("freq", Math.round(d[5 + i * 2] * 100.0) / 100.0);
                p.put("db", round1(d[6 + i * 2]));
                pk.put(p);
            }
            for (int i = 5 + np * 2; i < d.length; i++) sp.put(round1(d[i]));
        } catch (Exception ignored) {}
        r.put("peaks", pk);
        r.put("spectrum", sp);
        lastAnalyze = now;
        cachedAnalysis = r;
        call.resolve(r);
    }

    private static double round1(float v) { return Math.round(v * 10.0) / 10.0; }

    /** Держать приложение живым в фоне, пока играет звук страницы (Web Audio) */
    @PluginMethod
    public void keepAlive(PluginCall call) {
        keepAlive = Boolean.TRUE.equals(call.getBoolean("on", false));
        updateService();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        // Утечки: при закрытии приложения освобождаем потоки Oboe и сервис
        MwAudioNative.nStop();
        MwAudioNative.nStopInput();
        playing = false;
        keepAlive = false;
        MwPlaybackService.stop(getContext());
    }
}
