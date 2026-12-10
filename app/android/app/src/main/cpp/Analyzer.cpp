#include "Analyzer.h"

#include <algorithm>
#include <cmath>

namespace mw {

namespace {
constexpr float kPi = 3.14159265358979f;

void fft(float *re, float *im, int n) {
    for (int i = 1, j = 0; i < n; i++) {                 // перестановка бит
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { std::swap(re[i], re[j]); std::swap(im[i], im[j]); }
    }
    for (int len = 2; len <= n; len <<= 1) {
        const float ang = -2.f * kPi / (float)len;
        const float wr = std::cos(ang), wi = std::sin(ang);
        for (int i = 0; i < n; i += len) {
            float cr = 1.f, ci = 0.f;
            for (int k = 0; k < len / 2; k++) {
                const int a = i + k, b = a + len / 2;
                const float tr = re[b] * cr - im[b] * ci;
                const float ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr; im[b] = im[a] - ti;
                re[a] += tr; im[a] += ti;
                const float nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr; cr = nr;
            }
        }
    }
}

// Уточнение положения максимума по трём точкам (парабола)
inline float parabola(float a, float b, float c) {
    const float d = a - 2.f * b + c;
    return d == 0.f ? 0.f : 0.5f * (a - c) / d;
}
} // namespace

void Analyzer::ensure(int n) {
    if (mSize == n) return;
    mSize = n;
    mWin.resize(n); mRe.resize(n); mIm.resize(n); mMag.resize(n / 2 + 1); mYin.resize(n / 2);
    for (int i = 0; i < n; i++) mWin[i] = 0.5f - 0.5f * std::cos(2.f * kPi * (float)i / (float)(n - 1));
}

void Analyzer::run(const float *x, int n, float sr, int bins, float minHz, float maxHz, int maxPeaks, AnalysisResult &out) {
    ensure(n);
    out.sampleRate = sr;
    out.peaks.clear();
    out.spectrum.assign(bins, -120.f);

    // Громкость
    double sum = 0, mean = 0;
    for (int i = 0; i < n; i++) mean += x[i];
    mean /= n;
    for (int i = 0; i < n; i++) { const double v = x[i] - mean; sum += v * v; }
    const float rms = (float)std::sqrt(sum / n);
    out.rmsDb = rms > 1e-6f ? 20.f * std::log10(rms) : -120.f;

    // Высота тона: YIN на второй половине буфера (самые свежие данные)
    out.pitch = 0; out.clarity = 0;
    const int W = n / 2;
    const int tauMin = std::max(2, (int)(sr / std::min(maxHz, sr / 4.f)));
    const int tauMax = std::min(W - 2, (int)(sr / std::max(minHz, 20.f)));
    if (out.rmsDb > -65.f && tauMax > tauMin + 2) {
        const float *s = x + (n - 2 * W);
        float running = 0.f;
        mYin[0] = 1.f;
        for (int tau = 1; tau <= tauMax; tau++) {
            float d = 0.f;
            for (int j = 0; j < W; j++) { const float df = s[j] - s[j + tau]; d += df * df; }
            running += d;
            mYin[tau] = running > 0.f ? d * (float)tau / running : 1.f;
        }
        int best = -1;
        for (int tau = tauMin; tau < tauMax; tau++) {
            if (mYin[tau] < 0.12f) {
                while (tau + 1 < tauMax && mYin[tau + 1] < mYin[tau]) tau++;
                best = tau;
                break;
            }
        }
        if (best < 0) {                                  // порог не пройден: берём глобальный минимум
            best = tauMin;
            for (int tau = tauMin; tau < tauMax; tau++) if (mYin[tau] < mYin[best]) best = tau;
            if (mYin[best] > 0.35f) best = -1;
        }
        if (best > 0) {
            const float shift = parabola(mYin[best - 1], mYin[best], mYin[best + 1]);
            out.pitch = sr / ((float)best + shift);
            out.clarity = std::max(0.f, 1.f - mYin[best]);
        }
    }

    // Спектр
    float wsum = 0.f;
    for (int i = 0; i < n; i++) { mRe[i] = (x[i] - (float)mean) * mWin[i]; mIm[i] = 0.f; wsum += mWin[i]; }
    fft(mRe.data(), mIm.data(), n);
    const int half = n / 2;
    const float norm = 2.f / wsum;
    for (int k = 0; k <= half; k++) {
        const float m = std::sqrt(mRe[k] * mRe[k] + mIm[k] * mIm[k]) * norm;
        mMag[k] = m > 1e-7f ? 20.f * std::log10(m) : -140.f;
    }
    const float binHz = sr / (float)n;

    // Логарифмическая шкала для отображения: в каждую полосу — максимум
    const float lo = std::log(std::max(minHz, binHz)), hi = std::log(std::min(maxHz, sr / 2.f));
    for (int b = 0; b < bins && hi > lo; b++) {
        const float f0 = std::exp(lo + (hi - lo) * (float)b / bins);
        const float f1 = std::exp(lo + (hi - lo) * (float)(b + 1) / bins);
        int k0 = std::max(1, (int)std::floor(f0 / binHz)), k1 = std::min(half, (int)std::ceil(f1 / binHz));
        float m = -140.f;
        for (int k = k0; k <= k1; k++) m = std::max(m, mMag[k]);
        out.spectrum[b] = m;
    }

    // Пики: локальные максимумы не ниже 60 дБ от самого громкого
    float top = -140.f;
    const int kLo = std::max(2, (int)(minHz / binHz)), kHi = std::min(half - 2, (int)(maxHz / binHz));
    for (int k = kLo; k <= kHi; k++) top = std::max(top, mMag[k]);
    const float floorDb = std::max(top - 60.f, -100.f);
    for (int k = kLo; k <= kHi; k++) {
        const float m = mMag[k];
        if (m > floorDb && m > mMag[k - 1] && m >= mMag[k + 1] && m > mMag[k - 2] && m >= mMag[k + 2]) {
            const float sh = parabola(mMag[k - 1], m, mMag[k + 1]);
            out.peaks.push_back({((float)k + sh) * binHz, m - 0.25f * (mMag[k - 1] - mMag[k + 1]) * sh});
        }
    }
    std::sort(out.peaks.begin(), out.peaks.end(), [](const Peak &a, const Peak &b) { return a.db > b.db; });
    if ((int)out.peaks.size() > maxPeaks) out.peaks.resize(maxPeaks);
}

} // namespace mw
