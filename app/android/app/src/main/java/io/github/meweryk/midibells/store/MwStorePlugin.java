package io.github.meweryk.midibells.store;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Хранилище SQLite (window.Capacitor.Plugins.MwStore) и сохранение файлов (экспорт, WAV, CSV).
 *
 * Безопасность:
 *  - SQL-инъекции невозможны: имя таблицы — константа, все значения идут только через
 *    параметры (?), SQL-строки из данных никогда не собираются;
 *  - DoS: ограничены длина ключа, размер значения, число записей за вызов, общий объём базы
 *    и частота вызовов; файлы — по размеру, имени и расширению (без выхода из папки).
 */
@CapacitorPlugin(name = "MwStore")
public class MwStorePlugin extends Plugin {
    private static final String WEB_URL = "https://meweryk.github.io/midi/";
    private static final int MAX_KEY = 256;
    private static final int MAX_VALUE = 2 * 1024 * 1024;          // символов в одном значении
    private static final int MAX_ITEMS_PER_CALL = 500;
    private static final long MAX_DB_BYTES = 64L * 1024 * 1024;
    private static final int MAX_CALLS_PER_SEC = 40;
    private static final int MAX_FILE_BYTES = 64 * 1024 * 1024;
    private static final String[] FILE_EXT = { "json", "csv", "wav", "txt", "png", "jpg", "mid", "svg" };

    private MwStoreDb helper;
    private long windowStart = 0;
    private int callsInWindow = 0;

    @Override
    public void load() {
        helper = new MwStoreDb(getContext());
    }

    private synchronized boolean rateOk() {
        long now = SystemClock.elapsedRealtime();
        if (now - windowStart >= 1000) { windowStart = now; callsInWindow = 0; }
        return ++callsInWindow <= MAX_CALLS_PER_SEC;
    }

    private static boolean keyOk(String k) {
        return k != null && !k.isEmpty() && k.length() <= MAX_KEY;
    }

    private long dbBytes(SQLiteDatabase db) {
        File main = new File(db.getPath()), wal = new File(db.getPath() + "-wal");
        return main.length() + (wal.exists() ? wal.length() : 0);
    }

    /** { set: [{k, v}], remove: [k] } — атомарно, одной транзакцией */
    @PluginMethod
    public void putMany(PluginCall call) {
        if (!rateOk()) { call.reject("Слишком частые запросы", "RATE_LIMIT"); return; }
        JSArray set = call.getArray("set", new JSArray());
        JSArray remove = call.getArray("remove", new JSArray());
        if (set.length() + remove.length() > MAX_ITEMS_PER_CALL) { call.reject("Слишком много записей за раз", "TOO_MANY"); return; }
        SQLiteDatabase db = helper.getWritableDatabase();
        if (set.length() > 0 && dbBytes(db) > MAX_DB_BYTES) { call.reject("Хранилище переполнено", "QUOTA"); return; }
        int written = 0, skipped = 0;
        SQLiteStatement up = null, del = null;
        db.beginTransaction();
        try {
            // Только параметры (?): данные никогда не попадают в текст SQL
            up = db.compileStatement("INSERT OR REPLACE INTO " + MwStoreDb.TABLE + " (k, v, t) VALUES (?, ?, ?)");
            del = db.compileStatement("DELETE FROM " + MwStoreDb.TABLE + " WHERE k = ?");
            long now = System.currentTimeMillis();
            for (int i = 0; i < set.length(); i++) {
                JSONObject o = set.optJSONObject(i);
                String k = o == null ? null : o.optString("k", null);
                Object vRaw = o == null ? null : o.opt("v");
                if (!keyOk(k) || !(vRaw instanceof String) || ((String) vRaw).length() > MAX_VALUE) { skipped++; continue; }
                up.clearBindings();
                up.bindString(1, k);
                up.bindString(2, (String) vRaw);
                up.bindLong(3, now);
                up.executeInsert();
                written++;
            }
            for (int i = 0; i < remove.length(); i++) {
                String k = remove.optString(i, null);
                if (!keyOk(k)) { skipped++; continue; }
                del.clearBindings();
                del.bindString(1, k);
                del.executeUpdateDelete();
            }
            db.setTransactionSuccessful();
        } catch (Exception e) {
            call.reject("Ошибка базы: " + e.getMessage());
            return;
        } finally {
            if (up != null) up.close();
            if (del != null) del.close();
            db.endTransaction();
        }
        JSObject r = new JSObject();
        r.put("written", written);
        r.put("skipped", skipped);
        call.resolve(r);
    }

    @PluginMethod
    public void getAll(PluginCall call) {
        if (!rateOk()) { call.reject("Слишком частые запросы", "RATE_LIMIT"); return; }
        SQLiteDatabase db = helper.getReadableDatabase();
        JSONArray items = new JSONArray();
        long total = 0;
        boolean truncated = false;
        // try-with-resources: курсор закрывается всегда (без утечек)
        try (Cursor c = db.query(MwStoreDb.TABLE, new String[] { "k", "v", "t" }, null, null, null, null, "k")) {
            while (c.moveToNext()) {
                String v = c.getString(1);
                total += v.length();
                if (total > MAX_DB_BYTES) { truncated = true; break; }
                JSONObject o = new JSONObject();
                o.put("k", c.getString(0));
                o.put("v", v);
                o.put("t", c.getLong(2));
                items.put(o);
            }
        } catch (Exception e) {
            call.reject("Ошибка базы: " + e.getMessage());
            return;
        }
        JSObject r = new JSObject();
        r.put("items", items);
        r.put("truncated", truncated);
        call.resolve(r);
    }

    /** Версия установленного приложения (для меню) */
    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject r = new JSObject();
        r.put("versionName", io.github.meweryk.midibells.BuildConfig.VERSION_NAME);
        r.put("versionCode", io.github.meweryk.midibells.BuildConfig.VERSION_CODE);
        r.put("sdk", Build.VERSION.SDK_INT);
        r.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        call.resolve(r);
    }

    /** Меню «Поделиться» с адресом веб-версии. Адрес — константа: страница не может подставить свой текст. */
    @PluginMethod
    public void shareWebApp(PluginCall call) {
        if (!rateOk()) { call.reject("Слишком частые запросы", "RATE_LIMIT"); return; }
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_SUBJECT, "MIDI Колокола");
        send.putExtra(Intent.EXTRA_TEXT, WEB_URL);
        try {
            getActivity().startActivity(Intent.createChooser(send, "MIDI Колокола"));
            call.resolve();
        } catch (Exception e) {
            call.reject("Не удалось открыть меню «Поделиться»");
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        helper.getWritableDatabase().delete(MwStoreDb.TABLE, null, null);
        call.resolve();
    }

    // ---------- файлы ----------
    private static String safeName(String name) {
        if (name == null) return null;
        // только имя файла: без папок, «..», управляющих и запрещённых символов
        String n = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "").replaceAll("^\\.+", "").trim();
        if (n.length() > 100) n = n.substring(n.length() - 100);
        int dot = n.lastIndexOf('.');
        if (dot <= 0) return null;
        String ext = n.substring(dot + 1).toLowerCase();
        for (String e : FILE_EXT) if (e.equals(ext)) return n;
        return null;
    }

    private static String mimeFor(String name) {
        String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase();
        switch (ext) {
            case "json": return "application/json";
            case "csv": return "text/csv";
            case "wav": return "audio/wav";
            case "txt": return "text/plain";
            case "png": return "image/png";
            case "jpg": return "image/jpeg";
            case "mid": return "audio/midi";
            case "svg": return "image/svg+xml";
            default: return "application/octet-stream";
        }
    }

    /**
     * { name, text | base64, share } — сохраняет файл в «Загрузки/MIDI Bells»
     * и (по желанию) открывает меню «Поделиться» (Telegram, Google Диск и т. п.).
     */
    @PluginMethod
    public void saveFile(PluginCall call) {
        if (!rateOk()) { call.reject("Слишком частые запросы", "RATE_LIMIT"); return; }
        String name = safeName(call.getString("name"));
        if (name == null) { call.reject("Недопустимое имя файла", "BAD_NAME"); return; }
        byte[] data;
        try {
            String b64 = call.getString("base64");
            String text = call.getString("text");
            if (b64 != null) {
                if (b64.length() > MAX_FILE_BYTES / 3 * 4 + 4) { call.reject("Файл слишком большой", "TOO_BIG"); return; }
                data = Base64.decode(b64, Base64.DEFAULT);
            } else if (text != null) {
                if (text.length() > MAX_FILE_BYTES) { call.reject("Файл слишком большой", "TOO_BIG"); return; }
                data = text.getBytes(StandardCharsets.UTF_8);
            } else { call.reject("Нет данных"); return; }
        } catch (IllegalArgumentException e) { call.reject("Повреждённые данные"); return; }
        if (data.length > MAX_FILE_BYTES) { call.reject("Файл слишком большой", "TOO_BIG"); return; }

        String mime = mimeFor(name);
        Uri uri;
        String where;
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                ContentResolver cr = getContext().getContentResolver();
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MIDI Bells");
                uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) throw new IllegalStateException("MediaStore");
                try (OutputStream os = cr.openOutputStream(uri)) {
                    if (os == null) throw new IllegalStateException("stream");
                    os.write(data);
                }
                where = "Загрузки/MIDI Bells/" + name;
            } else {
                // Android 7–9: папка приложения (разрешение на всю память не просим)
                File dir = new File(getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "MIDI Bells");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("mkdirs");
                File f = new File(dir, name);
                if (!f.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) throw new SecurityException("path");
                try (FileOutputStream os = new FileOutputStream(f)) { os.write(data); }
                uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
                where = f.getAbsolutePath();
            }
        } catch (Exception e) {
            call.reject("Не удалось сохранить файл: " + e.getMessage());
            return;
        }

        if (Boolean.TRUE.equals(call.getBoolean("share", false))) {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, name);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try { getActivity().startActivity(chooser); } catch (Exception ignored) {}
        }
        JSObject r = new JSObject();
        r.put("path", where);
        r.put("bytes", data.length);
        call.resolve(r);
    }

    @Override
    protected void handleOnDestroy() {
        if (helper != null) helper.close();
    }
}
