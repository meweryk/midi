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

} // extern "C"
