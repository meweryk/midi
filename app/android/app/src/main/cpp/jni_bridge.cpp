// JNI-мост: Java-класс io.github.meweryk.midibells.audio.MwAudioNative
#include <jni.h>
#include <mutex>
#include <vector>

#include "Analyzer.h"
#include "MwEngine.h"

using mw::MwEngine;

namespace {
std::mutex gAnalyzeLock;
mw::Analyzer gAnalyzer;
std::vector<float> gInputBuf;
mw::AnalysisResult gResult;
}

#define FN(name) Java_io_github_meweryk_midibells_audio_MwAudioNative_##name

extern "C" {

JNIEXPORT jboolean JNICALL FN(nStart)(JNIEnv *, jclass, jint sampleRate) {
    return MwEngine::get().start(sampleRate) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL FN(nStop)(JNIEnv *, jclass) { MwEngine::get().stop(); }

JNIEXPORT jintArray JNICALL FN(nInfo)(JNIEnv *env, jclass) {
    mw::EngineInfo i = MwEngine::get().info();
    jint v[10] = {i.sampleRate, i.framesPerBurst, i.bufferSize, i.bufferCapacity, i.xruns,
                  i.api, i.exclusive, i.running, i.inputRate, i.inputRunning};
    jintArray arr = env->NewIntArray(10);
    if (arr) env->SetIntArrayRegion(arr, 0, 10, v);
    return arr;
}

JNIEXPORT void JNICALL FN(nSetVoice)(JNIEnv *, jclass, jint slot, jfloat freq, jfloat gain, jfloat pan,
                                     jint wave, jfloat phaseDeg, jfloat fmDev, jboolean restart) {
    MwEngine::get().setVoice(slot, freq, gain, pan, wave, phaseDeg, fmDev, restart == JNI_TRUE);
}

JNIEXPORT void JNICALL FN(nReleaseVoice)(JNIEnv *, jclass, jint slot) { MwEngine::get().releaseVoice(slot); }
JNIEXPORT void JNICALL FN(nReleaseAll)(JNIEnv *, jclass) { MwEngine::get().releaseAll(); }
JNIEXPORT void JNICALL FN(nSetMaster)(JNIEnv *, jclass, jfloat g) { MwEngine::get().setMaster(g); }
JNIEXPORT void JNICALL FN(nSetFm)(JNIEnv *, jclass, jfloat f) { MwEngine::get().setFm(f); }

// Осциллограмма: [L0..Ln-1, R0..Rn-1]
JNIEXPORT jfloatArray JNICALL FN(nScope)(JNIEnv *env, jclass, jint frames) {
    if (frames < 16) frames = 16;
    if (frames > mw::kScopeSize / 2) frames = mw::kScopeSize / 2;
    std::vector<float> l(frames), r(frames);
    const int n = MwEngine::get().copyScope(l.data(), r.data(), frames);
    jfloatArray arr = env->NewFloatArray(n * 2);
    if (!arr) return nullptr;
    env->SetFloatArrayRegion(arr, 0, n, l.data());
    env->SetFloatArrayRegion(arr, n, n, r.data());
    return arr;
}

JNIEXPORT jboolean JNICALL FN(nStartInput)(JNIEnv *, jclass) {
    return MwEngine::get().startInput() ? JNI_TRUE : JNI_FALSE;
}
JNIEXPORT void JNICALL FN(nStopInput)(JNIEnv *, jclass) { MwEngine::get().stopInput(); }

// Результат: [sampleRate, rmsDb, pitch, clarity, nPeaks, f1, db1, ..., spectrum...] или null, если данных мало
JNIEXPORT jfloatArray JNICALL FN(nAnalyze)(JNIEnv *env, jclass, jint fftSize, jint bins, jfloat minHz,
                                           jfloat maxHz, jint maxPeaks) {
    if (fftSize < 1024 || fftSize > 16384 || (fftSize & (fftSize - 1))) fftSize = 4096;
    if (bins < 16) bins = 16;
    if (bins > 1024) bins = 1024;
    if (maxPeaks < 0) maxPeaks = 0;
    if (maxPeaks > 32) maxPeaks = 32;
    if (!(minHz >= 10.f)) minHz = 10.f;
    if (!(maxHz > minHz)) maxHz = 20000.f;

    std::lock_guard<std::mutex> g(gAnalyzeLock);
    gInputBuf.resize(fftSize);
    int sr = 0;
    if (MwEngine::get().copyInput(gInputBuf.data(), fftSize, &sr) != fftSize || sr <= 0) return nullptr;
    gAnalyzer.run(gInputBuf.data(), fftSize, (float)sr, bins, minHz, maxHz, maxPeaks, gResult);

    const int np = (int)gResult.peaks.size();
    const int total = 5 + np * 2 + bins;
    std::vector<float> out(total);
    out[0] = gResult.sampleRate; out[1] = gResult.rmsDb; out[2] = gResult.pitch; out[3] = gResult.clarity;
    out[4] = (float)np;
    for (int i = 0; i < np; i++) { out[5 + i * 2] = gResult.peaks[i].freq; out[6 + i * 2] = gResult.peaks[i].db; }
    for (int i = 0; i < bins; i++) out[5 + np * 2 + i] = gResult.spectrum[i];
    jfloatArray arr = env->NewFloatArray(total);
    if (arr) env->SetFloatArrayRegion(arr, 0, total, out.data());
    return arr;
}

// Ноты: по 12 чисел на ноту [freqL, freqR, phaseR, amp, att, dec, rel, env, bi, pulseL, pulseR, delaySec]
JNIEXPORT jint JNICALL FN(nNotes)(JNIEnv *env, jclass, jfloatArray data) {
    if (!data) return 0;
    const jsize len = env->GetArrayLength(data);
    if (len <= 0 || len % 12 != 0 || len > 12 * 512) return 0;
    std::vector<float> d((size_t)len);
    env->GetFloatArrayRegion(data, 0, len, d.data());
    int accepted = 0;
    for (jsize i = 0; i < len; i += 12) {
        mw::NoteCmd c;
        c.type = 0;
        c.freqL = d[i]; c.freqR = d[i + 1]; c.phaseR = d[i + 2]; c.amp = d[i + 3];
        c.att = d[i + 4]; c.dec = d[i + 5]; c.rel = d[i + 6];
        c.env = (int)d[i + 7]; c.bi = d[i + 8] != 0.f;
        c.pulseL = d[i + 9]; c.pulseR = d[i + 10]; c.delaySec = d[i + 11];
        if (MwEngine::get().pushNote(c)) accepted++;
    }
    return accepted;
}

JNIEXPORT void JNICALL FN(nStopNotes)(JNIEnv *, jclass) {
    mw::NoteCmd c;
    c.type = 1;
    MwEngine::get().pushNote(c);
}

JNIEXPORT void JNICALL FN(nNotesConfig)(JNIEnv *, jclass, jfloat master, jfloat reverb) {
    mw::NoteCmd c;
    c.type = 2;
    c.master = master; c.reverb = reverb;
    MwEngine::get().pushNote(c);
}

JNIEXPORT jint JNICALL FN(nActiveNotes)(JNIEnv *, jclass) { return MwEngine::get().activeNotes(); }

JNIEXPORT jboolean JNICALL FN(nRecStart)(JNIEnv *env, jclass, jstring path, jint maxSeconds) {
    if (!path) return JNI_FALSE;
    const char *p = env->GetStringUTFChars(path, nullptr);
    if (!p) return JNI_FALSE;
    const bool ok = MwEngine::get().recStart(p, maxSeconds);
    env->ReleaseStringUTFChars(path, p);
    return ok ? JNI_TRUE : JNI_FALSE;
}

// [кадров, частота дискретизации]; кадров = -1, если запись не шла
JNIEXPORT jlongArray JNICALL FN(nRecStop)(JNIEnv *env, jclass) {
    int sr = 0;
    const int64_t frames = MwEngine::get().recStop(&sr);
    jlong v[2] = {(jlong)frames, (jlong)sr};
    jlongArray arr = env->NewLongArray(2);
    if (arr) env->SetLongArrayRegion(arr, 0, 2, v);
    return arr;
}

} // extern "C"
