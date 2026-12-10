// Нотный синтезатор для «Pifagor Organic Studio» (и других страниц с нотами-«ударами»):
// каждая нота — набор обертонов с огибающей (атака / спад / затухание), стерео со сдвигом
// фазы правого канала, общий ревербератор и лимитер — всё в аудиопотоке Oboe.
// Ноты приходят из Java через очередь без блокировок; время старта считается в кадрах
// аудиопотока, поэтому секвенции звучат ровно, без дрожания таймеров JS.
#pragma once

#include <atomic>
#include <cstdint>
#include <vector>

namespace mw {

enum EnvType : int { kEnvExp = 0, kEnvLinear = 1, kEnvCosine = 2, kEnvSymbiosis = 3 };

struct NoteCmd {
    int type = 0;            // 0 — нота, 1 — остановить все, 2 — настройки
    float freqL = 0, freqR = 0, phaseR = 0;   // phaseR — отставание правого канала, доли периода
    float amp = 0, att = 0, dec = 0, rel = 0;
    int env = 0, bi = 0;
    float pulseL = 0, pulseR = 0;              // pulseSpeed для кривой «Резонанс+»
    float delaySec = 0;                        // старт относительно момента получения
    float master = 0.5f, reverb = 0.2f;        // для type == 2
};

class NoteSynth {
public:
    static constexpr int kMaxVoices = 256;
    static constexpr int kQueue = 2048;        // степень двойки
    static constexpr int kPending = 1024;
    static constexpr int kCurve = 121;

    void prepare(int sampleRate);              // вне аудиопотока: выделение памяти под реверб
    bool push(const NoteCmd &c);               // из одного (Java) потока; false — очередь полна
    void render(float *out, int32_t frames, int32_t channels);   // добавляет в out
    int activeVoices() const { return mActive.load(); }

private:
    struct Voice {
        bool on = false;
        double cL = 1, sL = 0, wcL = 1, wsL = 0;   // вращающиеся векторы вместо sin() на каждый кадр
        double cR = 1, sR = 0, wcR = 1, wsR = 0;
        bool sameFreq = true;
        int64_t t = 0, attF = 1, decF = 0, relF = 1, endF = 1;
        float amp = 0, expK = 1, expV = 0;
        int env = 0;
        float fade = 1.f, fadeStep = 0.f;          // быстрое затухание при «стоп»
        float curveL[kCurve], curveR[kCurve];
        int renorm = 0;
    };
    struct Pending { NoteCmd c; int64_t startFrame; bool used; };

    void start(const NoteCmd &c, int64_t delayFrames);
    float envAt(Voice &v, const float *curve) const;

    int mRate = 48000;
    int64_t mFrame = 0;
    NoteCmd mQueue[kQueue];
    std::atomic<uint32_t> mHead{0}, mTail{0};
    Pending mPending[kPending] = {};
    Voice mVoices[kMaxVoices];
    std::atomic<int> mActive{0};
    float mMaster = 0.5f, mReverb = 0.2f, mLimGain = 1.f, mLimRel = 0.f;
    std::vector<float> mDryL, mDryR;

    // Ревербератор Freeverb (8 гребенчатых + 4 всепропускающих фильтра на канал)
    struct Comb { std::vector<float> buf; int idx = 0; float store = 0; };
    struct Allpass { std::vector<float> buf; int idx = 0; };
    Comb mCombL[8], mCombR[8];
    Allpass mApL[4], mApR[4];
    float mFeedback = 0.95f, mDamp = 0.25f;
    bool mReady = false;
};

} // namespace mw
