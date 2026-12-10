// Анализ сигнала микрофона: громкость, высота тона (YIN), спектр (БПФ с окном Ханна) и пики.
#pragma once
#include <vector>

namespace mw {

struct Peak { float freq, db; };

struct AnalysisResult {
    float sampleRate = 0, rmsDb = -120, pitch = 0, clarity = 0;
    std::vector<Peak> peaks;
    std::vector<float> spectrum;   // дБ, логарифмическая шкала частот minHz..maxHz
};

class Analyzer {
public:
    // fftSize — степень двойки 1024..16384; bins 16..1024
    void run(const float *x, int n, float sampleRate, int bins, float minHz, float maxHz, int maxPeaks, AnalysisResult &out);

private:
    void ensure(int n);
    std::vector<float> mWin, mRe, mIm, mMag, mYin;
    int mSize = 0;
};

} // namespace mw
