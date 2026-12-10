#include "NoteSynth.h"

#include <algorithm>
#include <cmath>

namespace mw {

namespace {
constexpr double kTwoPi = 6.283185307179586;
constexpr int kCombTune[8] = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
constexpr int kApTune[4] = {556, 441, 341, 225};
constexpr int kSpread = 23;
constexpr int kChunk = 512;
inline bool fin(float v) { return std::isfinite(v); }
inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }
} // namespace

void NoteSynth::prepare(int sampleRate) {
    if (sampleRate <= 0) sampleRate = 48000;
    if (mReady && sampleRate == mRate) return;
    mRate = sampleRate;
    const double k = sampleRate / 44100.0;
    for (int i = 0; i < 8; i++) {
        mCombL[i].buf.assign((size_t)(kCombTune[i] * k) + 1, 0.f);
        mCombR[i].buf.assign((size_t)((kCombTune[i] + kSpread) * k) + 1, 0.f);
        mCombL[i].idx = mCombR[i].idx = 0;
        mCombL[i].store = mCombR[i].store = 0;
    }
    for (int i = 0; i < 4; i++) {
        mApL[i].buf.assign((size_t)(kApTune[i] * k) + 1, 0.f);
        mApR[i].buf.assign((size_t)((kApTune[i] + kSpread) * k) + 1, 0.f);
        mApL[i].idx = mApR[i].idx = 0;
    }
    mDryL.assign(kChunk, 0.f);
    mDryR.assign(kChunk, 0.f);
    mLimRel = 1.f - std::exp(-1.f / (0.08f * (float)sampleRate));   // лимитер отпускает за ~80 мс
    mReady = true;
}

bool NoteSynth::push(const NoteCmd &c) {
    const uint32_t head = mHead.load(std::memory_order_relaxed);
    const uint32_t tail = mTail.load(std::memory_order_acquire);
    if (head - tail >= (uint32_t)kQueue) return false;           // переполнение: лишнее отбрасываем
    mQueue[head & (kQueue - 1)] = c;
    mHead.store(head + 1, std::memory_order_release);
    return true;
}

void NoteSynth::start(const NoteCmd &c, int64_t delayFrames) {
    Voice *v = nullptr;
    for (auto &x : mVoices) if (!x.on) { v = &x; break; }
    if (!v) return;                                              // все 256 голосов заняты
    const double sr = mRate;
    const float nyq = (float)(sr * 0.49);
    const float fl = clampf(c.freqL, 0.f, nyq), fr = clampf(c.freqR, 0.f, nyq);
    const double aL = kTwoPi * fl / sr, aR = kTwoPi * fr / sr;
    v->cL = 1; v->sL = 0; v->wcL = std::cos(aL); v->wsL = std::sin(aL);
    // Правый канал отстаёт на phaseR периода (как DelayNode 1/(4f) в браузерной версии)
    const double pr = -kTwoPi * c.phaseR;
    v->cR = std::cos(pr); v->sR = std::sin(pr); v->wcR = std::cos(aR); v->wsR = std::sin(aR);
    v->sameFreq = fl == fr;
    v->amp = clampf(c.amp, 0.f, 1.f);
    v->attF = std::max<int64_t>(1, (int64_t)(clampf(c.att, 0.f, 60.f) * sr));
    v->decF = (int64_t)(clampf(c.dec, 0.f, 120.f) * sr);
    v->relF = std::max<int64_t>(1, (int64_t)(clampf(c.rel, 0.f, 120.f) * sr));
    v->endF = v->attF + v->decF + v->relF;
    v->env = c.env >= kEnvExp && c.env <= kEnvSymbiosis ? c.env : kEnvExp;
    v->t = -std::max<int64_t>(0, delayFrames);       // старт точно в нужном кадре внутри блока
    v->fade = 1.f; v->fadeStep = 0.f;
    v->renorm = 0;
    if (v->env == kEnvExp) {
        const double T = (double)(v->endF - v->attF);
        const double a = std::max(1e-6f, v->amp);
        v->expK = (float)std::pow(0.001 / a, 1.0 / std::max(1.0, T));
        v->expV = v->amp;
    }
    if (v->env == kEnvSymbiosis) {
        // Та же кривая из 121 точки, что и setValueCurveAtTime на странице
        const float m0 = c.bi ? 0.85f : 0.75f, m1 = c.bi ? 0.10f : 0.25f, div = c.bi ? 10.f : 5.f;
        for (int i = 0; i < kCurve; i++) {
            const float ph = (float)i / (kCurve - 1);
            const float sFade = 0.5f * (1.f + std::cos(ph * (float)M_PI));
            v->curveL[i] = v->amp * (m0 + m1 * std::sin((float)i * (c.pulseL / div))) * sFade;
            v->curveR[i] = v->amp * (m0 + m1 * std::sin((float)i * (c.pulseR / div))) * sFade;
        }
    }
    v->on = true;
    mActive.fetch_add(1, std::memory_order_relaxed);
}

float NoteSynth::envAt(Voice &v, const float *curve) const {
    if (v.t < v.attF) return v.amp * (float)v.t / (float)v.attF;
    const int64_t u = v.t - v.attF;
    switch (v.env) {
        case kEnvLinear:
            return v.amp * (1.f - (float)u / (float)(v.endF - v.attF));
        case kEnvCosine: {
            if (u < v.decF) return v.amp;
            const float x = 2.f * (float)(u - v.decF) / (float)v.relF;       // точки [amp, amp/2, 0]
            return x < 1.f ? v.amp * (1.f - 0.5f * x) : v.amp * 0.5f * (2.f - std::min(2.f, x));
        }
        case kEnvSymbiosis: {
            const float x = (float)u / (float)(v.decF + v.relF) * (kCurve - 1);
            const int i = std::min(kCurve - 2, (int)x);
            const float f = std::min(1.f, x - (float)i);
            return curve[i] + (curve[i + 1] - curve[i]) * f;
        }
        default:
            return v.expV;
    }
}

void NoteSynth::render(float *out, int32_t frames, int32_t channels) {
    if (!mReady) return;
    // Команды из очереди
    uint32_t tail = mTail.load(std::memory_order_relaxed);
    const uint32_t head = mHead.load(std::memory_order_acquire);
    while (tail != head) {
        const NoteCmd &c = mQueue[tail & (kQueue - 1)];
        if (c.type == 1) {                                        // стоп: всё затухает за 15 мс
            for (auto &p : mPending) p.used = false;
            const float step = 1.f / (0.015f * (float)mRate);
            for (auto &v : mVoices) {
                if (!v.on) continue;
                if (v.t < 0) { v.on = false; mActive.fetch_sub(1, std::memory_order_relaxed); }   // ещё не начавшиеся
                else v.fadeStep = step;
            }
        } else if (c.type == 2) {
            mMaster = clampf(c.master, 0.f, 1.f);
            mReverb = clampf(c.reverb, 0.f, 1.f);
        } else if (fin(c.freqL) && fin(c.freqR) && fin(c.amp) && fin(c.delaySec)) {
            const int64_t when = mFrame + (int64_t)(clampf(c.delaySec, 0.f, 3600.f) * mRate);
            for (auto &p : mPending) if (!p.used) { p.c = c; p.startFrame = when; p.used = true; break; }
        }
        tail++;
    }
    mTail.store(tail, std::memory_order_release);

    const bool anyPending = [&] { for (auto &p : mPending) if (p.used) return true; return false; }();
    if (!anyPending && mActive.load(std::memory_order_relaxed) == 0) {
        // Тишина: только хвост ревербератора
        bool tail_ = false;
        for (auto &cb : mCombL) if (std::fabs(cb.store) > 1e-7f) { tail_ = true; break; }
        if (!tail_) { mFrame += frames; return; }
    }

    for (int32_t base = 0; base < frames; base += kChunk) {
        const int32_t n = std::min<int32_t>(kChunk, frames - base);
        float *dl = mDryL.data(), *dr = mDryR.data();
        std::fill(dl, dl + n, 0.f);
        std::fill(dr, dr + n, 0.f);

        for (auto &p : mPending) {
            if (p.used && p.startFrame < mFrame + n) { start(p.c, p.startFrame - mFrame); p.used = false; }
        }

        for (auto &v : mVoices) {
            if (!v.on) continue;
            for (int32_t f = 0; f < n; f++) {
                if (v.t < 0) { v.t++; continue; }
                if (v.t >= v.endF || v.fade <= 0.f) { v.on = false; mActive.fetch_sub(1, std::memory_order_relaxed); break; }
                float gL = envAt(v, v.curveL);
                float gR = v.env == kEnvSymbiosis ? envAt(v, v.curveR) : gL;
                if (v.fadeStep > 0.f) { v.fade -= v.fadeStep; gL *= v.fade; gR *= v.fade; }
                dl[f] += (float)v.sL * gL;
                dr[f] += (float)v.sR * gR;
                // поворот на один кадр
                const double c1 = v.cL * v.wcL - v.sL * v.wsL, s1 = v.sL * v.wcL + v.cL * v.wsL;
                v.cL = c1; v.sL = s1;
                const double c2 = v.cR * v.wcR - v.sR * v.wsR, s2 = v.sR * v.wcR + v.cR * v.wsR;
                v.cR = c2; v.sR = s2;
                if (v.env == kEnvExp && v.t >= v.attF) v.expV *= v.expK;
                v.t++;
                if (++v.renorm >= 1024) {                     // защита от накопления ошибки округления
                    v.renorm = 0;
                    double m = 1.0 / std::sqrt(v.cL * v.cL + v.sL * v.sL); v.cL *= m; v.sL *= m;
                    m = 1.0 / std::sqrt(v.cR * v.cR + v.sR * v.sR); v.cR *= m; v.sR *= m;
                }
            }
        }

        // Реверб (отправка = сухой сигнал), затем общая громкость и лимитер на −1 дБ
        float *o = out + (size_t)base * channels;
        const float thr = 0.891f;
        for (int32_t f = 0; f < n; f++) {
            const float in = (dl[f] + dr[f]) * 0.015f;
            float rl = 0.f, rr = 0.f;
            for (int i = 0; i < 8; i++) {
                Comb &a = mCombL[i];
                float y = a.buf[a.idx];
                a.store = y * (1.f - mDamp) + a.store * mDamp;
                a.buf[a.idx] = in + a.store * mFeedback;
                if (++a.idx >= (int)a.buf.size()) a.idx = 0;
                rl += y;
                Comb &b = mCombR[i];
                y = b.buf[b.idx];
                b.store = y * (1.f - mDamp) + b.store * mDamp;
                b.buf[b.idx] = in + b.store * mFeedback;
                if (++b.idx >= (int)b.buf.size()) b.idx = 0;
                rr += y;
            }
            for (int i = 0; i < 4; i++) {
                Allpass &a = mApL[i];
                float bo = a.buf[a.idx];
                a.buf[a.idx] = rl + bo * 0.5f;
                rl = bo - rl;
                if (++a.idx >= (int)a.buf.size()) a.idx = 0;
                Allpass &b = mApR[i];
                bo = b.buf[b.idx];
                b.buf[b.idx] = rr + bo * 0.5f;
                rr = bo - rr;
                if (++b.idx >= (int)b.buf.size()) b.idx = 0;
            }
            float L = (dl[f] + rl * 3.f * mReverb) * mMaster;
            float R = (dr[f] + rr * 3.f * mReverb) * mMaster;
            const float peak = std::max(std::fabs(L), std::fabs(R));
            const float target = peak > thr ? thr / peak : 1.f;
            if (target < mLimGain) mLimGain = target;
            else mLimGain += (target - mLimGain) * mLimRel;
            L *= mLimGain; R *= mLimGain;
            if (channels >= 2) { o[0] += L; o[1] += R; } else o[0] += 0.5f * (L + R);
            o += channels;
        }
        mFrame += n;
    }
}

} // namespace mw
