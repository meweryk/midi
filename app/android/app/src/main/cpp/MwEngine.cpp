#include "MwEngine.h"
#include "Graph.h"

#include <android/log.h>
#include <cmath>
#include <cstring>
#include <algorithm>
#include <chrono>
#include <thread>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "MwEngine", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "MwEngine", __VA_ARGS__)

namespace mw {

namespace {
constexpr double kTwoPi = 6.283185307179586;

inline double frac(double x) { return x - std::floor(x); }

// PolyBLEP: убирает алиасинг (металлический «звон») у прямоугольной и пилообразной волн
inline float polyBlep(double t, double dt) {
    if (t < dt) { t /= dt; return (float)(t + t - t * t - 1.0); }
    if (t > 1.0 - dt) { t = (t - 1.0) / dt; return (float)(t * t + t + t + 1.0); }
    return 0.f;
}

inline float osc(int wave, double p, double dt) {
    switch (wave) {
        case kSquare: {
            float v = p < 0.5 ? 1.f : -1.f;
            v += polyBlep(p, dt);
            v -= polyBlep(frac(p + 0.5), dt);
            return v;
        }
        case kSaw: {
            float v = (float)(2.0 * p - 1.0);
            v -= polyBlep(p, dt);
            return v;
        }
        case kTriangle:
            return (float)(1.0 - 4.0 * std::fabs(frac(p + 0.25) - 0.5));
        default:
            return (float)std::sin(kTwoPi * p);
    }
}

inline bool finite(float v) { return std::isfinite(v); }
} // namespace

MwEngine &MwEngine::get() {
    static MwEngine engine;
    return engine;
}

bool MwEngine::openOutputLocked() {
    oboe::AudioStreamBuilder b;
    b.setDirection(oboe::Direction::Output)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Stereo)
        ->setUsage(oboe::Usage::Media)
        ->setContentType(oboe::ContentType::Music)
        ->setDataCallback(this)
        ->setErrorCallback(this);
    if (mRequestedRate > 0) {
        b.setSampleRate(mRequestedRate)
            ->setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium);
    }
    std::shared_ptr<oboe::AudioStream> s;
    oboe::Result r = b.openStream(s);
    if (r != oboe::Result::OK) {
        LOGW("openStream(out): %s", oboe::convertToText(r));
        return false;
    }
    mSampleRate.store(s->getSampleRate());
    mNotes.prepare(s->getSampleRate());                  // память под реверб — до старта потока
    graph::shared().prepare(s->getSampleRate());         // нативный Web Audio страниц
    // Автоподстройка: начинаем с минимального буфера и увеличиваем его при каждом провале (xrun).
    // Это и убирает треск: буфер растёт ровно настолько, насколько не успевает конкретный телефон.
    s->setBufferSizeInFrames(s->getFramesPerBurst() * 2);
    mTuner = std::make_unique<oboe::LatencyTuner>(*s);
    r = s->requestStart();
    if (r != oboe::Result::OK) {
        LOGW("requestStart(out): %s", oboe::convertToText(r));
        s->close();
        mTuner.reset();
        return false;
    }
    mOut = s;
    LOGI("output: %d Hz, burst %d, api %d, exclusive %d", s->getSampleRate(), s->getFramesPerBurst(),
         (int)s->getAudioApi(), s->getSharingMode() == oboe::SharingMode::Exclusive);
    return true;
}

bool MwEngine::start(int sampleRate) {
    std::lock_guard<std::mutex> g(mLock);
    if (sampleRate != 0 && (sampleRate < 8000 || sampleRate > 192000)) sampleRate = 0;
    mWantOutput.store(true);
    if (mOut) {
        if (sampleRate == mRequestedRate) return true;
        mOut->stop();
        mOut->close();
        mOut.reset();
        mTuner.reset();
    }
    mRequestedRate = sampleRate;
    return openOutputLocked();
}

void MwEngine::stop() {
    std::lock_guard<std::mutex> g(mLock);
    mWantOutput.store(false);
    if (mOut) {
        mOut->stop();
        mOut->close();
        mOut.reset();
    }
    mTuner.reset();
    for (auto &v : mVoices) v.state.store(0);
    for (auto &rt : mRt) rt = VoiceRuntime();
}

EngineInfo MwEngine::info() {
    std::lock_guard<std::mutex> g(mLock);
    EngineInfo i;
    if (mOut) {
        i.running = 1;
        i.sampleRate = mOut->getSampleRate();
        i.framesPerBurst = mOut->getFramesPerBurst();
        i.bufferSize = mOut->getBufferSizeInFrames();
        i.bufferCapacity = mOut->getBufferCapacityInFrames();
        auto x = mOut->getXRunCount();
        i.xruns = x ? x.value() : -1;
        i.api = (int)mOut->getAudioApi();
        i.exclusive = mOut->getSharingMode() == oboe::SharingMode::Exclusive;
    } else {
        i.sampleRate = mSampleRate.load();
    }
    i.inputRunning = mIn ? 1 : 0;
    i.inputRate = mInputRate.load();
    return i;
}

void MwEngine::setVoice(int slot, float freq, float gain, float pan, int wave, float phaseDeg, float fmDev, bool restart) {
    std::lock_guard<std::mutex> lock(mVoiceLock);
    storeVoice(slot, freq, gain, pan, wave, phaseDeg, fmDev, restart);
}

void MwEngine::setVoices(const float *data, int count) {
    std::lock_guard<std::mutex> lock(mVoiceLock);
    for (int i = 0; i < count; i++) {
        const float *d = data + (size_t)i * 8;
        if (!finite(d[0]) || !finite(d[4])) continue;
        storeVoice((int)d[0], d[1], d[2], d[3], (int)d[4], d[5], d[6], d[7] > 0.5f);
    }
}

void MwEngine::storeVoice(int slot, float freq, float gain, float pan, int wave, float phaseDeg, float fmDev, bool restart) {
    if (slot < 0 || slot >= kMaxVoices) return;
    if (!finite(freq) || !finite(gain) || !finite(pan) || !finite(phaseDeg) || !finite(fmDev)) return;
    const float nyq = mSampleRate.load() * 0.5f;
    VoiceParams &v = mVoices[slot];
    v.freq.store(freq < 0.f ? 0.f : (freq > nyq ? nyq : freq));
    v.gain.store(clamp01(gain));
    v.pan.store(pan < -1.f ? -1.f : (pan > 1.f ? 1.f : pan));
    v.wave.store(wave >= kSine && wave <= kTriangle ? wave : kSine);
    v.phaseDeg.store(std::fmod(phaseDeg, 360.f));
    v.fmDev.store(std::fabs(fmDev) > nyq ? nyq : std::fabs(fmDev));
    if (restart || v.state.load() != 1) v.noteGen.fetch_add(1);
    v.state.store(1);
}

void MwEngine::releaseVoice(int slot) {
    if (slot < 0 || slot >= kMaxVoices) return;
    int expected = 1;
    mVoices[slot].state.compare_exchange_strong(expected, 2);
}

void MwEngine::releaseAll() {
    for (int i = 0; i < kMaxVoices; i++) releaseVoice(i);
}

void MwEngine::renderOutput(float *out, int32_t frames, int32_t channels) {
    const double sr = (double)mSampleRate.load();
    // Сглаживание ~10 мс: без щелчков при изменении громкости, частоты и панорамы
    const float k = 1.f - std::exp(-1.f / (0.010f * (float)sr));
    const float masterT = mMaster.load();
    const double fmInc = (double)mFmFreq.load() / sr;

    std::memset(out, 0, sizeof(float) * frames * channels);

    // Параметры голосов — одним снимком. Если как раз пишется новый пакет, этот блок играет по прежнему снимку
    if (mVoiceLock.try_lock()) {
        for (int i = 0; i < kMaxVoices; i++) {
            const VoiceParams &v = mVoices[i];
            VoiceSnap &s = mSnap[i];
            s.state = v.state.load(std::memory_order_acquire);
            if (s.state == 0) continue;
            s.freq = v.freq.load(); s.gain = v.gain.load(); s.pan = v.pan.load();
            s.phaseDeg = v.phaseDeg.load(); s.fmDev = v.fmDev.load(); s.wave = v.wave.load(); s.gen = v.noteGen.load();
        }
        mVoiceLock.unlock();
    }

    // Значение общего FM-генератора на каждый кадр (считаем один раз для всех голосов)
    float fmBuf[1024];
    const int32_t chunk = frames > 1024 ? 1024 : frames;

    for (int32_t base = 0; base < frames; base += chunk) {
        const int32_t n = (frames - base) < chunk ? (frames - base) : chunk;
        const double t0 = (double)(mClock + (uint64_t)base) / sr;
        const double fmStart = mFmPhase, fmHz = (double)mFmFreq.load();
        for (int32_t f = 0; f < n; f++) {
            fmBuf[f] = (float)std::sin(kTwoPi * mFmPhase);
            mFmPhase = frac(mFmPhase + fmInc);
        }
        for (int i = 0; i < kMaxVoices; i++) {
            VoiceSnap &v = mSnap[i];
            const int state = v.state;
            VoiceRuntime &rt = mRt[i];
            if (state == 0) { rt.curGain = 0.f; continue; }
            const uint32_t gen = v.gen;
            const float freqT = v.freq, panT = v.pan;
            const float gainT = state == 1 ? v.gain : 0.f;
            const float phaseT = v.phaseDeg / 360.f;
            const float dev = v.fmDev;
            const int wave = v.wave;
            if (gen != rt.seenGen) {         // новое включение: частота сразу целевая
                rt.seenGen = gen;
                // Фаза — по общим часам движка, а не с нуля: команды L и R приходят по отдельности и могут попасть
                // в разные блоки, и тогда сдвиг между каналами (90°) получался бы случайным
                double ph = (double)freqT * t0;
                if (fmHz > 0.0) ph -= (double)dev / (kTwoPi * fmHz) * std::cos(kTwoPi * fmStart);
                rt.phase = frac(ph);
                rt.curFreq = freqT;
                rt.curPan = panT;
                rt.curPhaseOff = phaseT;
                rt.curGain = 0.f;
            }
            // Панорама установилась — коэффициенты постоянны, тригонометрию на каждый кадр не считаем
            const bool panStill = std::fabs(panT - rt.curPan) < 1e-4f;
            if (panStill) rt.curPan = panT;
            const float px = (rt.curPan + 1.f) * 0.25f * (float)M_PI;
            float gl = std::cos(px), gr = std::sin(px);
            float *o = out + (size_t)base * channels;
            for (int32_t f = 0; f < n; f++) {
                rt.curGain += k * (gainT - rt.curGain);
                rt.curFreq += (double)k * ((double)freqT - rt.curFreq);
                rt.curPan += k * (panT - rt.curPan);
                rt.curPhaseOff += k * (phaseT - rt.curPhaseOff);
                const double inst = rt.curFreq + (double)dev * fmBuf[f];
                const double dt = std::fabs(inst) / sr;
                const float s = osc(wave, frac(rt.phase + rt.curPhaseOff), dt < 0.5 ? dt : 0.5) * rt.curGain;
                rt.phase = frac(rt.phase + inst / sr);
                // Равномощная панорама, как у StereoPannerNode в браузере
                if (!panStill) {
                    const float x = (rt.curPan + 1.f) * 0.25f * (float)M_PI;
                    gl = std::cos(x); gr = std::sin(x);
                }
                if (channels >= 2) {
                    o[0] += s * gl;
                    o[1] += s * gr;
                } else {
                    o[0] += s;
                }
                o += channels;
            }
            if (state == 2 && rt.curGain < 1e-5f) {
                int expected = 2;
                mVoices[i].state.compare_exchange_strong(expected, 0);
                v.state = 0;
                rt.curGain = 0.f;
            }
        }
    }

    mClock += (uint64_t)frames;

    // Общая громкость генератора
    for (int32_t f = 0; f < frames; f++) {
        mCurMaster += k * (masterT - mCurMaster);
        float *o = out + (size_t)f * channels;
        for (int c = 0; c < channels; c++) o[c] *= mCurMaster;
    }
    // Ноты (Organic Studio): свой реверб и лимитер, добавляются поверх
    mNotes.render(out, frames, channels);
    // Граф Web Audio страниц (native-webaudio.js)
    graph::shared().render(out, frames, channels, &MwEngine::graphMic, this);

    // Защита от перегруза, осциллограф, запись WAV
    uint32_t pos = mScopePos.load(std::memory_order_relaxed);
    const bool rec = mRecOn.load(std::memory_order_acquire);
    uint64_t rpos = mRecWrite.load(std::memory_order_relaxed);
    const uint64_t rread = mRecRead.load(std::memory_order_acquire);
    for (int32_t f = 0; f < frames; f++) {
        float *o = out + (size_t)f * channels;
        for (int c = 0; c < channels; c++) {
            const float s = o[c];
            o[c] = s > 1.f ? 1.f : (s < -1.f ? -1.f : s);
        }
        const float l = o[0], r = channels >= 2 ? o[1] : o[0];
        mScopeL[pos & (kScopeSize - 1)] = l;
        mScopeR[pos & (kScopeSize - 1)] = r;
        pos++;
        if (rec) {
            if (rpos - rread < (uint64_t)kRecRing) {
                mRecBuf[(rpos & (kRecRing - 1)) * 2] = l;
                mRecBuf[(rpos & (kRecRing - 1)) * 2 + 1] = r;
                rpos++;
            } else {
                mRecDropped.fetch_add(1, std::memory_order_relaxed);
            }
        }
    }
    mScopePos.store(pos, std::memory_order_release);
    if (rec) mRecWrite.store(rpos, std::memory_order_release);
}

// ---------- микрофон для графа: из кольца входа, с пересчётом частоты (вход может идти на другой частоте) ----------
void MwEngine::graphMic(void *self, float *dst, int frames) { static_cast<MwEngine *>(self)->readMicForGraph(dst, frames); }

void MwEngine::readMicForGraph(float *dst, int frames) {
    const uint64_t w = mInputPos.load(std::memory_order_acquire);
    // Вход остановлен (позиция не растёт ~0,2 с) или ещё мало данных — тишина
    if (w == mGMicLastW) mGMicStale += frames; else { mGMicStale = 0; mGMicLastW = w; }
    if (w < 2048 || mGMicStale > mSampleRate.load() / 5) {
        std::memset(dst, 0, sizeof(float) * frames);
        mGMicPos = -1;
        return;
    }
    const double ratio = (double)mInputRate.load() / (double)std::max(8000, mSampleRate.load());
    // Держим отставание чтения ~1024 сэмпла: без щелчков от рывков потоков и без растущей задержки
    if (mGMicPos < 0 || mGMicPos > (double)w - 2 || (double)w - mGMicPos > 8192) mGMicPos = (double)w - 1024;
    for (int i = 0; i < frames; i++) {
        const uint64_t idx = (uint64_t)mGMicPos;
        const float f = (float)(mGMicPos - (double)idx);
        const float a = mInput[idx & (kInputSize - 1)], b = mInput[(idx + 1) & (kInputSize - 1)];
        dst[i] = a + (b - a) * f;
        mGMicPos += ratio;
        if (mGMicPos > (double)w - 2) mGMicPos = (double)w - 2;
    }
}

// ---------- ноты ----------
bool MwEngine::pushNote(const NoteCmd &c) { return mNotes.push(c); }

// ---------- запись WAV: аудиопоток пишет в кольцо, отдельный поток сбрасывает его в файл ----------
bool MwEngine::recStart(const char *path, int maxSeconds) {
    std::lock_guard<std::mutex> g(mRecLock);
    if (mRecThread.joinable()) return false;
    FILE *f = fopen(path, "wb");
    if (!f) return false;
    mRecFile = f;
    mRecFrames = 0;
    mRecMax = (uint64_t)std::max(1, maxSeconds) * (uint64_t)std::max(8000, mSampleRate.load());
    mRecDropped.store(0);
    mRecRead.store(mRecWrite.load());
    mRecRun.store(true);
    mRecOn.store(true, std::memory_order_release);
    mRecThread = std::thread([this]() {
        std::vector<float> chunk;
        chunk.reserve(8192 * 2);
        while (true) {
            const bool running = mRecRun.load();
            const uint64_t w = mRecWrite.load(std::memory_order_acquire);
            uint64_t r = mRecRead.load(std::memory_order_relaxed);
            while (r < w) {
                const uint64_t n = std::min<uint64_t>(w - r, 8192);
                chunk.resize((size_t)n * 2);
                for (uint64_t i = 0; i < n; i++) {
                    chunk[i * 2] = mRecBuf[((r + i) & (kRecRing - 1)) * 2];
                    chunk[i * 2 + 1] = mRecBuf[((r + i) & (kRecRing - 1)) * 2 + 1];
                }
                if (mRecFrames < mRecMax) {
                    const uint64_t keep = std::min<uint64_t>(n, mRecMax - mRecFrames);
                    fwrite(chunk.data(), sizeof(float) * 2, (size_t)keep, mRecFile);
                    mRecFrames += keep;
                }
                r += n;
                mRecRead.store(r, std::memory_order_release);
            }
            if (mRecFrames >= mRecMax) mRecOn.store(false);      // лимит длины записи
            if (!running) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    });
    return true;
}

int64_t MwEngine::recStop(int *sampleRate) {
    std::lock_guard<std::mutex> g(mRecLock);
    *sampleRate = mSampleRate.load();
    if (!mRecThread.joinable()) return -1;
    mRecOn.store(false, std::memory_order_release);
    mRecRun.store(false);
    mRecThread.join();
    fclose(mRecFile);
    mRecFile = nullptr;
    return (int64_t)mRecFrames;
}

oboe::DataCallbackResult MwEngine::onAudioReady(oboe::AudioStream *stream, void *audioData, int32_t numFrames) {
    if (stream->getDirection() == oboe::Direction::Input) {
        const float *in = static_cast<const float *>(audioData);
        const int ch = stream->getChannelCount();
        uint64_t pos = mInputPos.load(std::memory_order_relaxed);
        for (int32_t f = 0; f < numFrames; f++) {
            mInput[pos & (kInputSize - 1)] = in[(size_t)f * ch];
            pos++;
        }
        mInputPos.store(pos, std::memory_order_release);
        return oboe::DataCallbackResult::Continue;
    }
    if (mTuner) mTuner->tune();
    renderOutput(static_cast<float *>(audioData), numFrames, stream->getChannelCount());
    return oboe::DataCallbackResult::Continue;
}

bool MwEngine::onError(oboe::AudioStream *, oboe::Result) {
    return false; // пусть Oboe сам закроет поток, переоткроем в onErrorAfterClose
}

void MwEngine::onErrorAfterClose(oboe::AudioStream *stream, oboe::Result error) {
    // Наушники подключили/отключили, сменилось устройство: переоткрываем поток.
    const bool isInput = stream->getDirection() == oboe::Direction::Input;
    LOGW("stream %s closed: %s", isInput ? "in" : "out", oboe::convertToText(error));
    // Переоткрываем в отдельном потоке: здесь нельзя ждать mLock (stop() мог взять его и ждать закрытия)
    std::thread([this, stream, isInput]() {
        std::lock_guard<std::mutex> g(mLock);
        if (isInput) {
            if (mIn.get() != stream) return;          // поток уже закрыли или заменили
            mIn.reset();
            if (mWantInput.load()) openInputLocked();
        } else {
            if (mOut.get() != stream) return;
            mOut.reset();
            mTuner.reset();
            if (mWantOutput.load()) openOutputLocked();
        }
    }).detach();
}

int MwEngine::copyScope(float *left, float *right, int frames) {
    if (frames <= 0) return 0;
    if (frames > kScopeSize / 2) frames = kScopeSize / 2;
    const uint32_t end = mScopePos.load(std::memory_order_acquire);
    const uint32_t start = end - (uint32_t)frames;
    for (int i = 0; i < frames; i++) {
        left[i] = mScopeL[(start + i) & (kScopeSize - 1)];
        right[i] = mScopeR[(start + i) & (kScopeSize - 1)];
    }
    return frames;
}

bool MwEngine::openInputLocked() {
    oboe::AudioStreamBuilder b;
    b.setDirection(oboe::Direction::Input)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Shared)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Mono)
        ->setInputPreset(oboe::InputPreset::Unprocessed) // без шумодава и АРУ: честный спектр
        ->setDataCallback(this)
        ->setErrorCallback(this);
    std::shared_ptr<oboe::AudioStream> s;
    oboe::Result r = b.openStream(s);
    if (r != oboe::Result::OK) {
        // На части телефонов Unprocessed недоступен
        b.setInputPreset(oboe::InputPreset::VoiceRecognition);
        r = b.openStream(s);
    }
    if (r != oboe::Result::OK) {
        LOGW("openStream(in): %s", oboe::convertToText(r));
        return false;
    }
    mInputRate.store(s->getSampleRate());
    mInputPos.store(0);
    r = s->requestStart();
    if (r != oboe::Result::OK) {
        s->close();
        return false;
    }
    mIn = s;
    return true;
}

bool MwEngine::startInput() {
    std::lock_guard<std::mutex> g(mLock);
    mWantInput.store(true);
    if (mIn) return true;
    return openInputLocked();
}

void MwEngine::stopInput() {
    std::lock_guard<std::mutex> g(mLock);
    mWantInput.store(false);
    if (mIn) {
        mIn->stop();
        mIn->close();
        mIn.reset();
    }
}

int MwEngine::copyInput(float *dst, int n, int *sampleRate) {
    *sampleRate = mInputRate.load();
    if (n <= 0 || n > kInputSize / 2) return 0;
    const uint64_t end = mInputPos.load(std::memory_order_acquire);
    if (end < (uint64_t)n) return 0;
    const uint64_t start = end - (uint64_t)n;
    for (int i = 0; i < n; i++) dst[i] = mInput[(start + i) & (kInputSize - 1)];
    return n;
}

} // namespace mw
