// Нативный аудиодвижок MIDI Bells: синтез на Oboe (AAudio, при его отсутствии OpenSL ES)
// с низкой задержкой и автоподстройкой буфера, плюс захват микрофона для анализа частот.
// Управление из Java идёт через атомарные параметры: аудиопоток никогда не ждёт блокировок.
#pragma once

#include <oboe/Oboe.h>
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <cstdio>
#include <thread>
#include <vector>

#include "NoteSynth.h"

namespace mw {

constexpr int kMaxVoices = 128;
constexpr int kScopeSize = 8192;      // кольцевой буфер осциллографа (кадров), степень двойки
constexpr int kInputSize = 32768;     // кольцевой буфер микрофона (сэмплов), степень двойки
constexpr int kRecRing = 1 << 18;     // кольцо записи WAV (кадров, ~5 с), степень двойки

enum Wave : int { kSine = 0, kSquare = 1, kSaw = 2, kTriangle = 3 };

struct VoiceParams {
    std::atomic<float> freq{440.f};
    std::atomic<float> gain{0.f};
    std::atomic<float> pan{0.f};
    std::atomic<float> phaseDeg{0.f};
    std::atomic<float> fmDev{0.f};    // девиация частоты (Гц) от общего FM-генератора
    std::atomic<int> wave{kSine};
    std::atomic<int> state{0};        // 0 — выключен, 1 — звучит, 2 — затухает
    std::atomic<uint32_t> noteGen{0}; // увеличивается при каждом новом включении (сброс фазы)
};

// Снимок параметров голоса, с которым работает аудиопоток
struct VoiceSnap {
    float freq = 0.f, gain = 0.f, pan = 0.f, phaseDeg = 0.f, fmDev = 0.f;
    int wave = kSine, state = 0;
    uint32_t gen = 0;
};

struct VoiceRuntime {
    double phase = 0.0;
    double curFreq = 0.0;              // double: у float сглаживание застревало в десятых долях Гц от цели
    float curGain = 0.f, curPan = 0.f, curPhaseOff = 0.f;
    uint32_t seenGen = 0;
};

struct EngineInfo {
    int sampleRate = 0, framesPerBurst = 0, bufferSize = 0, bufferCapacity = 0;
    int xruns = 0, api = -1, exclusive = 0, running = 0, inputRate = 0, inputRunning = 0;
};

class MwEngine : public oboe::AudioStreamDataCallback, public oboe::AudioStreamErrorCallback {
public:
    static MwEngine &get();

    bool start(int sampleRate);
    void stop();
    EngineInfo info();

    // Пакет голосов: по 8 чисел (slot, freq, gain, pan, wave, phaseDeg, fmDev, restart).
    // Все применяются в одном аудиоблоке, иначе при правке на ходу L и R расходились бы по фазе
    void setVoices(const float *data, int count);
    void setVoice(int slot, float freq, float gain, float pan, int wave, float phaseDeg, float fmDev, bool restart);
    void releaseVoice(int slot);
    void releaseAll();
    void setMaster(float gain) { mMaster.store(clamp01(gain)); }
    void setFm(float freq) { mFmFreq.store(freq); }

    int copyScope(float *left, float *right, int frames);

    bool startInput();
    void stopInput();
    // Копирует последние n сэмплов микрофона; возвращает их число (0 — данных ещё мало)
    int copyInput(float *dst, int n, int *sampleRate);

    bool pushNote(const NoteCmd &c);
    int activeNotes() const { return mNotes.activeVoices(); }

    // Запись выхода в файл (float32 стерео без заголовка); WAV-заголовок добавляет Java
    bool recStart(const char *path, int maxSeconds);
    int64_t recStop(int *sampleRate);   // кадров записано, -1 — запись не шла

    oboe::DataCallbackResult onAudioReady(oboe::AudioStream *stream, void *audioData, int32_t numFrames) override;
    bool onError(oboe::AudioStream *stream, oboe::Result error) override;
    void onErrorAfterClose(oboe::AudioStream *stream, oboe::Result error) override;

private:
    MwEngine() = default;
    static float clamp01(float v) { return v != v ? 0.f : (v < 0.f ? 0.f : (v > 1.f ? 1.f : v)); }
    bool openOutputLocked();
    bool openInputLocked();
    void renderOutput(float *out, int32_t frames, int32_t channels);
    static void graphMic(void *self, float *dst, int frames);   // микрофон для узлов графа (аудиопоток)
    void readMicForGraph(float *dst, int frames);

    std::mutex mLock;                                // только для открытия/закрытия потоков
    std::shared_ptr<oboe::AudioStream> mOut, mIn;
    std::unique_ptr<oboe::LatencyTuner> mTuner;
    int mRequestedRate = 0;
    std::atomic<bool> mWantOutput{false}, mWantInput{false};
    std::atomic<int> mSampleRate{48000};

    VoiceParams mVoices[kMaxVoices];
    VoiceRuntime mRt[kMaxVoices];
    VoiceSnap mSnap[kMaxVoices];       // только аудиопоток
    std::mutex mVoiceLock;             // запись пакета; аудиопоток берёт try_lock и никогда не ждёт
    void storeVoice(int slot, float freq, float gain, float pan, int wave, float phaseDeg, float fmDev, bool restart);
    std::atomic<float> mMaster{0.8f}, mFmFreq{0.f};
    float mCurMaster = 0.8f;
    double mFmPhase = 0.0;
    uint64_t mClock = 0;               // кадров с начала работы движка: общее время для фаз голосов

    float mScopeL[kScopeSize] = {}, mScopeR[kScopeSize] = {};
    std::atomic<uint32_t> mScopePos{0};

    float mInput[kInputSize] = {};
    std::atomic<uint64_t> mInputPos{0};
    std::atomic<int> mInputRate{48000};

    NoteSynth mNotes;
    double mGMicPos = -1;              // позиция чтения микрофона для графа (аудиопоток выхода)
    uint64_t mGMicLastW = 0;
    int mGMicStale = 0;

    std::mutex mRecLock;
    std::thread mRecThread;
    FILE *mRecFile = nullptr;
    float mRecBuf[kRecRing * 2] = {};
    std::atomic<uint64_t> mRecWrite{0}, mRecRead{0};
    std::atomic<bool> mRecOn{false}, mRecRun{false};
    std::atomic<uint64_t> mRecDropped{0};
    uint64_t mRecFrames = 0, mRecMax = 0;
};

} // namespace mw
