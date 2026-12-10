package io.github.meweryk.midibells.store;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/** Сохранение файла в «Загрузки/MIDI Bells» потоком (без загрузки всего файла в память). */
public final class FileSaver {
    private FileSaver() {}

    public interface Writer { void write(OutputStream os) throws IOException; }

    public static final class Result {
        public final Uri uri;
        public final String where;
        Result(Uri uri, String where) { this.uri = uri; this.where = where; }
    }

    private static final String[] EXT = { "json", "csv", "wav", "txt", "png", "jpg", "mid", "svg" };

    /** Только имя файла: без папок, «..», управляющих символов; расширение из белого списка. */
    public static String safeName(String name) {
        if (name == null) return null;
        String n = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "").replaceAll("^\\.+", "").trim();
        if (n.length() > 100) n = n.substring(n.length() - 100);
        int dot = n.lastIndexOf('.');
        if (dot <= 0) return null;
        String ext = n.substring(dot + 1).toLowerCase();
        for (String e : EXT) if (e.equals(ext)) return n;
        return null;
    }

    public static Result save(Context ctx, String name, String mime, Writer w) throws IOException {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver cr = ctx.getContentResolver();
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MIDI Bells");
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) throw new IOException("MediaStore");
            try (OutputStream os = cr.openOutputStream(uri)) {
                if (os == null) throw new IOException("stream");
                w.write(os);
            } catch (IOException e) {
                cr.delete(uri, null, null);              // не оставляем битый файл
                throw e;
            }
            return new Result(uri, "Загрузки/MIDI Bells/" + name);
        }
        File dir = new File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "MIDI Bells");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("mkdirs");
        File f = new File(dir, name);
        if (!f.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) throw new IOException("path");
        try (FileOutputStream os = new FileOutputStream(f)) { w.write(os); }
        Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", f);
        return new Result(uri, f.getAbsolutePath());
    }

    public static void share(Activity activity, Uri uri, String mime, String title) {
        if (activity == null || uri == null) return;
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType(mime);
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent chooser = Intent.createChooser(send, title);
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try { activity.startActivity(chooser); } catch (Exception ignored) {}
    }
}
