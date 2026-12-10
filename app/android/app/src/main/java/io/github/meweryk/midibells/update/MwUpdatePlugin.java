package io.github.meweryk.midibells.update;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;

import io.github.meweryk.midibells.BuildConfig;

/**
 * Обновление внутри приложения (window.Capacitor.Plugins.MwUpdate):
 * check() — узнаёт последнюю версию из релизов GitHub; download() — скачивает APK;
 * install() — проверяет, что APK подписан тем же ключом, и открывает системную установку.
 *
 * Безопасность: только HTTPS и только хосты GitHub (каждый редирект проверяется), лимит размера,
 * перед установкой сверяются имя пакета, номер версии и сертификат подписи — поддельный APK
 * установлен не будет. В сеть уходит только запрос версии и скачивание APK, без данных пользователя.
 */
@CapacitorPlugin(name = "MwUpdate")
public class MwUpdatePlugin extends Plugin {
    private static final String API = "https://api.github.com/repos/meweryk/midi/releases/latest";
    private static final String ASSET = "midi-bells.apk";
    private static final String[] HOSTS = {
        "api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"
    };
    private static final long MAX_APK = 200L * 1024 * 1024;
    private static final int MAX_JSON = 2 * 1024 * 1024;
    private static final Pattern TAG = Pattern.compile("^apk-v([0-9][0-9A-Za-z.]*)-([0-9]{1,9})$");

    private volatile boolean busy = false;
    private String apkUrl = null;
    private long apkSize = 0;
    private int latestCode = 0;

    private static boolean hostOk(URL u) {
        if (!"https".equals(u.getProtocol())) return false;
        for (String h : HOSTS) if (h.equalsIgnoreCase(u.getHost())) return true;
        return false;
    }

    /** HTTPS-запрос с ручными редиректами: каждый адрес проверяется по белому списку */
    private static HttpURLConnection open(String url) throws IOException {
        URL u = new URL(url);
        for (int i = 0; i < 6; i++) {
            if (!hostOk(u)) throw new IOException("Недопустимый адрес: " + u.getHost());
            HttpsURLConnection c = (HttpsURLConnection) u.openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setRequestProperty("User-Agent", "MIDI-Bells-Android");
            c.setRequestProperty("Accept", url.startsWith("https://api.") ? "application/vnd.github+json" : "application/octet-stream");
            int code = c.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null) throw new IOException("Пустой редирект");
                u = new URL(u, loc);
                continue;
            }
            if (code != 200) { c.disconnect(); throw new IOException("Сервер ответил " + code); }
            return c;
        }
        throw new IOException("Слишком много перенаправлений");
    }

    // Сеть — в отдельном потоке: общий поток плагинов (и звук) не ждёт загрузку
    @PluginMethod
    public void check(PluginCall call) {
        if (busy) { call.reject("Уже выполняется", "BUSY"); return; }
        busy = true;
        new Thread(() -> doCheck(call), "mw-update-check").start();
    }

    private void doCheck(PluginCall call) {
        HttpURLConnection c = null;
        try {
            c = open(API);
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] b = new byte[8192];
                int k;
                while ((k = in.read(b)) > 0) {
                    bo.write(b, 0, k);
                    if (bo.size() > MAX_JSON) throw new IOException("Слишком большой ответ");
                }
            }
            JSONObject rel = new JSONObject(new String(bo.toByteArray(), StandardCharsets.UTF_8));
            Matcher m = TAG.matcher(rel.optString("tag_name", ""));
            if (!m.matches()) throw new IOException("Непонятный номер версии в релизе");
            String latestName = m.group(1);
            latestCode = Integer.parseInt(m.group(2));
            apkUrl = null;
            apkSize = 0;
            JSONArray assets = rel.optJSONArray("assets");
            for (int i = 0; assets != null && i < assets.length(); i++) {
                JSONObject a = assets.optJSONObject(i);
                if (a != null && ASSET.equals(a.optString("name"))) {
                    apkUrl = a.optString("browser_download_url", null);
                    apkSize = a.optLong("size", 0);
                }
            }
            if (apkUrl == null || !hostOk(new URL(apkUrl))) throw new IOException("В релизе нет APK");
            JSObject r = new JSObject();
            r.put("currentName", BuildConfig.VERSION_NAME);
            r.put("currentCode", BuildConfig.VERSION_CODE);
            r.put("latestName", latestName);
            r.put("latestCode", latestCode);
            r.put("available", latestCode > BuildConfig.VERSION_CODE);
            r.put("size", apkSize);
            r.put("published", rel.optString("published_at", ""));
            r.put("notes", rel.optString("body", "").length() > 2000 ? rel.optString("body").substring(0, 2000) : rel.optString("body", ""));
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Не удалось проверить обновления: " + e.getMessage(), "NETWORK");
        } finally {
            if (c != null) c.disconnect();
            busy = false;
        }
    }

    private File apkFile() {
        File dir = new File(getContext().getCacheDir(), "updates");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return new File(dir, "midi-bells-update.apk");
    }

    @PluginMethod
    public void download(PluginCall call) {
        if (apkUrl == null || latestCode <= BuildConfig.VERSION_CODE) { call.reject("Сначала проверьте обновления", "NO_UPDATE"); return; }
        if (busy) { call.reject("Уже выполняется", "BUSY"); return; }
        busy = true;
        new Thread(() -> doDownload(call), "mw-update-download").start();
    }

    private void doDownload(PluginCall call) {
        File out = apkFile();
        HttpURLConnection c = null;
        try {
            c = open(apkUrl);
            long total = c.getContentLengthLong();
            if (total > MAX_APK) throw new IOException("Файл слишком большой");
            long loaded = 0, lastNotify = 0;
            try (InputStream in = c.getInputStream(); FileOutputStream os = new FileOutputStream(out)) {
                byte[] b = new byte[64 * 1024];
                int k;
                while ((k = in.read(b)) > 0) {
                    loaded += k;
                    if (loaded > MAX_APK) throw new IOException("Файл слишком большой");
                    os.write(b, 0, k);
                    if (loaded - lastNotify > 256 * 1024) {
                        lastNotify = loaded;
                        JSObject p = new JSObject();
                        p.put("loaded", loaded);
                        p.put("total", total > 0 ? total : apkSize);
                        notifyListeners("progress", p);
                    }
                }
            }
            String err = verify(out);
            if (err != null) { //noinspection ResultOfMethodCallIgnored
                out.delete(); throw new IOException(err); }
            JSObject r = new JSObject();
            r.put("bytes", loaded);
            call.resolve(r);
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            out.delete();
            call.reject("Не удалось скачать обновление: " + e.getMessage(), "DOWNLOAD");
        } finally {
            if (c != null) c.disconnect();
            busy = false;
        }
    }

    /** null — APK годится: тот же пакет, версия новее, подпись тем же ключом */
    @SuppressWarnings("deprecation")
    private String verify(File apk) {
        try {
            PackageManager pm = getContext().getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
            PackageInfo nu = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
            PackageInfo cur = pm.getPackageInfo(getContext().getPackageName(), flags);
            if (nu == null) return "Файл повреждён";
            if (!getContext().getPackageName().equals(nu.packageName)) return "Это другое приложение";
            long nuCode = Build.VERSION.SDK_INT >= 28 ? nu.getLongVersionCode() : nu.versionCode;
            long curCode = Build.VERSION.SDK_INT >= 28 ? cur.getLongVersionCode() : cur.versionCode;
            if (nuCode <= curCode) return "Версия не новее установленной";
            if (!Arrays.equals(certHash(nu), certHash(cur))) return "Подпись не совпадает — установка отменена";
            return null;
        } catch (Exception e) {
            return "Не удалось проверить файл: " + e.getMessage();
        }
    }

    @SuppressWarnings("deprecation")
    private static byte[] certHash(PackageInfo p) throws Exception {
        Signature[] s;
        if (Build.VERSION.SDK_INT >= 28) {
            if (p.signingInfo == null) return new byte[0];
            s = p.signingInfo.hasMultipleSigners() ? p.signingInfo.getApkContentsSigners() : p.signingInfo.getSigningCertificateHistory();
        } else {
            s = p.signatures;
        }
        if (s == null || s.length == 0) return new byte[0];
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return md.digest(s[s.length - 1].toByteArray());
    }

    /** Открывает системный установщик (Android сам спросит подтверждение) */
    @PluginMethod
    public void install(PluginCall call) {
        File apk = apkFile();
        if (!apk.exists()) { call.reject("Сначала скачайте обновление", "NO_FILE"); return; }
        if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
            // Один раз: разрешить приложению устанавливать обновления (системный экран настроек)
            Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
            try { getActivity().startActivity(s); } catch (Exception ignored) {}
            JSObject r = new JSObject();
            r.put("needsPermission", true);
            call.resolve(r);
            return;
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getActivity().startActivity(i);
            JSObject r = new JSObject();
            r.put("started", true);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Не удалось открыть установщик: " + e.getMessage());
        }
    }

    @Override
    public void load() {
        // Старый скачанный APK после установки не нужен
        File f = apkFile();
        if (f.exists()) {
            String err = verify(f);
            //noinspection ResultOfMethodCallIgnored
            if (err != null) f.delete();
        }
    }
}
