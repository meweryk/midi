package io.github.meweryk.midibells.store;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

/** База SQLite с пресетами и настройками (копия localStorage страниц). Одна таблица «ключ — значение». */
final class MwStoreDb extends SQLiteOpenHelper {
    static final String TABLE = "kv";

    MwStoreDb(Context ctx) {
        super(ctx, "mw_store.db", null, 1);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        db.enableWriteAheadLogging();
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE " + TABLE + " (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL, t INTEGER NOT NULL)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldV, int newV) {}
}
