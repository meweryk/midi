package io.github.meweryk.midibells;

import android.os.Bundle;

import androidx.core.splashscreen.SplashScreen;

import com.getcapacitor.BridgeActivity;

import io.github.meweryk.midibells.audio.MwAudioPlugin;
import io.github.meweryk.midibells.store.MwStorePlugin;
import io.github.meweryk.midibells.update.MwUpdatePlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(MwAudioPlugin.class);
        registerPlugin(MwStorePlugin.class);
        registerPlugin(MwUpdatePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
