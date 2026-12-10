package io.github.meweryk.midibells.audio;

/** Тонкая обёртка над libmwaudio.so (C++/Oboe). Все проверки входных данных — в MwAudioPlugin и в C++. */
final class MwAudioNative {
    static { System.loadLibrary("mwaudio"); }
    private MwAudioNative() {}

    static native boolean nStart(int sampleRate);
    static native void nStop();
    /** [sampleRate, framesPerBurst, bufferSize, bufferCapacity, xruns, api, exclusive, running, inputRate, inputRunning] */
    static native int[] nInfo();
    static native void nSetVoice(int slot, float freq, float gain, float pan, int wave, float phaseDeg, float fmDev, boolean restart);
    static native void nReleaseVoice(int slot);
    static native void nReleaseAll();
    static native void nSetMaster(float gain);
    static native void nSetFm(float freq);
    static native float[] nScope(int frames);
    static native boolean nStartInput();
    static native void nStopInput();
    static native float[] nAnalyze(int fftSize, int bins, float minHz, float maxHz, int maxPeaks);
}
