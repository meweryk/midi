// Нативная замена Web Audio для страниц приложения.
// JS-слой (native-webaudio.js) повторяет интерфейс AudioContext и пересылает сюда команды:
// создать узел, соединить, расписание параметров, старт/стоп. Граф считается блоками по 128 кадров
// в аудиопотоке Oboe — так же, как в браузере, но без WebView и его главного потока.
//
// Потоки. «Управляющий» поток — один (поток плагинов Capacitor): он создаёт узлы и буферы,
// переводит номера JS в указатели и кладёт команды в очередь без блокировок. Аудиопоток только
// применяет команды и считает звук; удалённые узлы он отдаёт обратно через очередь мусора,
// освобождает их управляющий поток. Поэтому аудиопоток почти никогда не выделяет и не освобождает
// память (исключение — редкий рост списков связей у «узла-шины»).
#pragma once

#include <atomic>
#include <cstdint>
#include <unordered_map>
#include <vector>

namespace mw {
namespace graph {

constexpr int Q = 128;              // кадров в блоке, как в Web Audio
constexpr int kMaxNodes = 8192;     // одновременно существующих узлов (защита от перегрузки)
constexpr int kMaxEvents = 32;      // событий расписания на один параметр
constexpr int kMaxCtx = 16;         // контекстов (AudioContext) одновременно
constexpr int kMaxOut = 8;          // выходов у разветвителя
constexpr float kMaxDelaySec = 20.f;

struct Bus {
    int ch = 1;                     // 1 или 2 канала
    float d[2][Q];
    void zero(int c) { ch = c; for (int i = 0; i < Q; i++) d[0][i] = d[1][i] = 0.f; }
};

enum EvType : int { EvSet = 0, EvLinear = 1, EvExp = 2, EvTarget = 3, EvCurve = 4 };

struct ParamEvent {
    int type = EvSet;
    double time = 0;                // секунды контекста
    float value = 0;
    double tc = 0;                  // постоянная времени (setTarget) / длительность (curve)
    const float *curve = nullptr;   // данные кривой (хранит Node::curves)
    int curveLen = 0;
    double insT = 0;                // когда событие получено (начало рампы без предыдущего события)
};

struct Node;

struct Param {
    float minV = -3.4e38f, maxV = 3.4e38f;
    bool aRate = true;
    ParamEvent ev[kMaxEvents];
    int nev = 0;
    // Состояние на текущий момент: «якорь» и режим (удержание / экспонента / кривая)
    double t0 = 0;
    float v0 = 0;
    int mode = 0;                   // 0 — держим v0, 1 — к цели setTarget, 2 — кривая
    bool anchorEvent = false;       // якорь — событие расписания (а не исходное значение)
    float tgt = 0;
    double tc = 0, cStart = 0, cDur = 0;
    const float *cv = nullptr;
    int cLen = 0;
    float buf[Q];
    bool constant = true;           // все значения блока одинаковы (buf[0])

    void insert(const ParamEvent &e);
    void cancel(double t);
    void cancelAndHold(double t);
    void compute(double t0, double dt, int n);    // заполняет buf
    float valueAt(double t) const;                // без изменения состояния
    float step(double t);                         // значение в момент t (t только растёт)
};

enum NodeType : int {
    NDest = 0, NOsc = 1, NGain = 2, NPan = 3, NMerger = 4, NSplitter = 5, NDelay = 6,
    NBiquad = 7, NComp = 8, NConv = 9, NBufSrc = 10, NAnalyser = 11, NMic = 12, NTap = 13, NConst = 14
};

struct Conn { Node *node; int out; int in; };      // node — тот, кто на другом конце
struct PConn { Node *node; int param; int out; };  // node — тот, кто на другом конце

struct BufData {
    std::vector<float> d[2];
    int ch = 1, len = 0;
    float rate = 48000;
    int refs = 0;                   // узлов, которые его используют (только управляющий поток)
    bool jsAlive = true;
};

struct Node {
    int id = 0, type = 0, ctx = 0;
    std::vector<Conn> outs;         // куда идёт наш выход (его узел, наш out, его in)
    std::vector<Conn> ins;          // кто приходит к нам (его узел, его out, наш in)
    std::vector<PConn> pouts;       // наши выходы на параметры других узлов (получатель, param, наш out)
    std::vector<PConn> pins;        // кто модулирует наши параметры (источник, наш param, его out)
    Param *params = nullptr;
    int nParams = 0;
    std::vector<Bus> out;
    int nIn = 1;
    uint64_t renderedQ = ~0ull;
    bool inProgress = false;
    bool orphan = false;            // JS больше не держит ссылку
    bool dead = false;
    int fixedCh = 0;                // 0 — по входам (max), 1/2 — фиксировано

    // источник
    int64_t startF = -1, stopF = INT64_MAX;
    bool started = false, ended = false;
    double startOffset = 0, playDur = -1;           // для буфера: offset / duration (сек)
    // осциллятор
    int wave = 0;
    double phase = 0;
    // буфер-источник
    BufData *buf = nullptr;
    double pos = 0;
    bool loop = false, posInit = false;
    double loopStart = 0, loopEnd = 0;
    // задержка
    std::vector<float> dl[2];
    int dlLen = 0, dlw = 0;
    // биквад
    int ftype = 0;
    double bz[2][4] = {};           // x1,x2,y1,y2 на канал
    double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
    float cf = -1, cq = -1e9f, cg = -1e9f, cd = -1e9f;
    // компрессор (повторяет DynamicsCompressorKernel из Chromium)
    float compDet = 0.f, compGain = 1.f, compMaxDiff = -1.f;
    float compT = 1e9f, compW = -1, compR = -1, compK = 5, compLin = 0, compKneeThr = 0, compKneeDb = 0, compYKneeDb = 0;
    float pd[2][1024] = {};
    int pdw = 0;
    // реверб (замена свёртки): гребенчатые + всепропускающие
    std::vector<float> cb[2][8], ap[2][4];
    int cbi[2][8] = {}, api[2][4] = {};
    float cbs[2][8] = {};
    float rvFb[8] = {}, rvWet = 0.f, rvDamp = 0.3f;
    bool rvOn = false;
    // анализатор (моно) / отвод для записи (L,R вперемешку)
    std::vector<float> ring;
    std::atomic<uint64_t> ringPos{0};
    uint64_t tapRead = 0;           // сколько отдано (управляющий поток)
    BufData *cbuf = nullptr;        // буфер глазами управляющего потока
    int64_t delayBytes = 0;
    int quietQ = 0;                 // блоков подряд без входов (для «хвоста» реверба/задержки)
    // кривые для setValueCurveAtTime (данные живут, пока жив узел)
    std::vector<std::vector<float>> curves;
};

struct Cmd {
    int type = 0;
    Node *n = nullptr, *m = nullptr;
    int a = 0, b = 0, c = 0;
    double t = 0, v = 0, w = 0;
    const float *data = nullptr;
    int len = 0;
    BufData *buf = nullptr;
};

enum CmdType : int {
    CAdd = 1, CConnect = 2, CConnectParam = 3, CDisconnect = 4, CEvent = 5, CCancel = 6,
    CSetValue = 7, CSetType = 8, CStart = 9, CStop = 10, CSetBuffer = 11, CSetLoop = 12,
    CRelease = 13, CReverb = 14, CCloseCtx = 15, CCtxRun = 16, CCurve = 17, CCancelHold = 18,
    CDisconnectParam = 19, CResetAll = 20, CCtxOpen = 21, CSetChannels = 22
};

using MicFn = void (*)(void *user, float *dst, int frames);

class Graph {
public:
    // ---- управляющий поток ----
    // cmds — плоский массив по 8 чисел: [тип, a, b, c, d, t, v, w]; у кривой следом идут её значения
    int apply(const double *cmds, int n);          // число принятых команд
    int addBuffer(int id, const float *l, const float *r, int ch, int len, float rate);   // 0 — ок
    void releaseBuffer(int id);
    void collect();                                // освобождение удалённых узлов
    int pollEnded(int *ids, int max);              // закончившиеся источники (номера JS)
    int readRing(int id, float *dst, int n);       // анализатор: последние n сэмплов
    int drainTap(int id, float *dst, int maxFrames);   // отвод: новые кадры (L,R вперемешку)
    int64_t ctxFrame(int ctx) const;
    int liveNodes() const { return (int)mMap.size(); }
    bool needsMic() const { return mMicNodes > 0; }
    void resetAll();
    int sampleRate() const { return mRate.load(); }
    // ---- аудиопоток ----
    void prepare(int sampleRate);                  // до старта потока
    // добавляет звук графа в out; mic(user, dst, n) — n кадров микрофона на частоте выхода
    void render(float *out, int frames, int channels, MicFn mic, void *user);

private:
    struct Ctx { std::atomic<int64_t> frame{0}; bool open = false, running = false; Node *dest = nullptr; };

    Node *create(int type, int jsId, int ctx, int nIn, int nOut, double maxDelay);
    Node *find(int jsId) const;
    bool push(const Cmd &c);
    void destroy(Node *n);
    void exec(const Cmd &c);
    void quantum();
    void pull(Node *n);
    void mixInputs(Node *n, int in, Bus &dst, int wantCh);
    int inputChannels(Node *n, int in);
    void process(Node *n);
    void params(Node *n, int p);
    void disconnectAll(Node *n);
    void removeOut(Node *src, Node *dst, int out, int in);   // out/in = -1 — любые
    void removePOut(Node *src, Node *dst, int param, int out);
    void kill(Node *n);                            // аудиопоток: отключить и отдать в мусор
    bool collectable(Node *n) const;
    double now(int ctx) const { return (double)mCtxFrame[ctx] / mRateD; }

    void oscProc(Node *n);
    void bufProc(Node *n);
    void delayProc(Node *n, int phase);
    void biquadProc(Node *n);
    void compProc(Node *n);
    void convProc(Node *n);
    void panProc(Node *n);
    void sourceRange(Node *n, int &a, int &b);

    std::atomic<int> mRate{48000};
    double mRateD = 48000;
    uint64_t mQ = 0;
    Ctx mCtx[kMaxCtx];
    int64_t mCtxFrame[kMaxCtx] = {};               // кадр контекста в начале текущего блока

    // управляющий поток
    std::unordered_map<int, Node *> mMap;          // номер JS → узел
    std::unordered_map<int, BufData *> mBufs;
    std::vector<BufData *> mDeadBufs;
    int64_t mBufBytes = 0, mDelayBytes = 0;
    int mMicNodes = 0;

    // очередь команд (управляющий → аудио)
    static constexpr uint32_t kQ = 1 << 15;
    std::vector<Cmd> mQueue = std::vector<Cmd>(kQ);
    std::atomic<uint32_t> mHead{0}, mTail{0};
    // мусор (аудио → управляющий)
    static constexpr uint32_t kG = 1 << 14;
    std::vector<Node *> mGarbage = std::vector<Node *>(kG);
    std::atomic<uint32_t> mGHead{0}, mGTail{0};
    // закончившиеся источники (аудио → управляющий)
    static constexpr uint32_t kE = 1 << 12;
    std::vector<int> mEnded = std::vector<int>(kE);
    std::atomic<uint32_t> mEHead{0}, mETail{0};

    // аудиопоток
    std::vector<Node *> mAll;                      // все видимые узлы
    std::vector<Node *> mPullers;                  // анализаторы и отводы: считаются всегда
    Bus mTmp, mTmp2;
    float mOut[2][Q] = {};
    int mOutPos = Q;
    float mMicBuf[Q] = {};
    uint64_t mMicQ = ~0ull;
    MicFn mMicFn = nullptr;
    void *mMicUser = nullptr;
};

Graph &shared();

} // namespace graph
} // namespace mw
