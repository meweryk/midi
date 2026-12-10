package io.github.meweryk.midibells.audio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import io.github.meweryk.midibells.MainActivity;
import io.github.meweryk.midibells.R;

/**
 * Фоновое воспроизведение: пока звучит генератор, Android не останавливает приложение
 * при выключенном экране. Живёт только во время звука, затем сразу останавливается.
 */
public class MwPlaybackService extends Service {
    private static final String CHANNEL = "mw_playback";
    private static final int ID = 432;

    static void start(Context ctx) {
        try {
            ContextCompat.startForegroundService(ctx, new Intent(ctx, MwPlaybackService.class));
        } catch (Exception ignored) {
            // Android 12+ запрещает запуск из фона; звук всё равно играет, пока приложение на экране
        }
    }

    static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, MwPlaybackService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Воспроизведение", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_wave)
            .setContentTitle("MIDI Bells")
            .setContentText("Звук играет")
            .setContentIntent(pi)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build();
        int type = Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0;
        try {
            ServiceCompat.startForeground(this, ID, n, type);
        } catch (Exception e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Приложение смахнули из списка: звук и сервис останавливаем, чтобы не висели
        MwAudioNative.nStop();
        MwAudioNative.nStopInput();
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
