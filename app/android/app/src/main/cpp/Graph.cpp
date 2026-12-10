#include "Graph.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace mw {
namespace graph {

namespace {
constexpr double kPi = 3.14159265358979323846;
inline double frac(double x) { return x - std::floor(x); }
inline bool fin(double v) { return std::isfinite(v); }
inline float clampf(float v, float a, float b) { return v < a ? a : (v > b ? b : v); }
inline double polyBlep(double t, double dt) {
    if (dt <= 0) return 0;
    if (t < dt) { t /= dt; return t + t - t * t - 1.0; }
    if (t > 1.0 - dt) { t = (t - 1.0) / dt; return t * t + t + t + 1.0; }
    return 0;
}
inline bool isSource(int t) { return t == NOsc || t == NBufSrc || t == NConst || t == NMic; }
// Freeverb: длины линий при 44,1 кГц
const int kComb[8] = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
const int kAp[4] = {556, 441, 341, 225};
constexpr int kSpread = 23;
constexpr int64_t kMaxBufBytes = 256ll << 20;     // все буферы страницы
constexpr int64_t kMaxDelayBytes = 128ll << 20;   // все линии задержки
constexpr int kMaxCurves = 256, kMaxCurveLen = 16384;
} // namespace

Graph &shared() {
    static Graph g;
    return g;
}

// ===================== Параметры (AudioParam) =====================

void Param::insert(const ParamEvent &e) {
    if (nev >= kMaxEvents) return;                 // переполнение: событие отбрасывается
    int i = nev;
    while (i > 0 && ev[i - 1].time > e.time) { ev[i] = ev[i - 1]; i--; }
    ev[i] = e;
    nev++;
}

void Param::cancel(double t) {
    int k = 0;
    for (int i = 0; i < nev; i++) if (ev[i].time < t) ev[k++] = ev[i];
    nev = k;
}

float Param::valueAt(double t) const {
    Param tmp = *this;
    return tmp.step(t);
}

void Param::cancelAndHold(double t) {
    const float v = valueAt(t);
    int first = -1;
    for (int i = 0; i < nev; i++) if (ev[i].time >= t) { first = i; break; }
    if (first >= 0) {
        ParamEvent e = ev[first];
        nev = first;
        if (e.type == EvLinear || e.type == EvExp) {   // рампа доходит до t и там останавливается
            e.time = t;
            e.value = v;
            insert(e);
            return;
        }
    }
    ParamEvent s;
    s.type = EvSet;
    s.time = t;
    s.value = v;
    insert(s);
}

static inline float curveAt(const float *cv, int len, double x) {   // x — доля 0..1
    if (len <= 0) return 0;
    if (x <= 0) return cv[0];
    const double p = x * (len - 1);
    const int i = (int)p;
    if (i >= len - 1) return cv[len - 1];
    const float f = (float)(p - i);
    return cv[i] + (cv[i + 1] - cv[i]) * f;
}

float Param::step(double t) {
    auto cur = [this](double tt) -> float {
        if (mode == 1) return tgt + (v0 - tgt) * (float)std::exp(-(tt - t0) / tc);
        if (mode == 2) return cDur > 0 ? curveAt(cv, cLen, (tt - cStart) / cDur) : (cLen ? cv[cLen - 1] : v0);
        return v0;
    };
    while (nev > 0) {
        const ParamEvent &e = ev[0];
        if (e.type == EvLinear || e.type == EvExp) {
            double ts = t0;
            if (!anchorEvent || mode != 0) ts = std::max(t0, e.insT);
            if (mode == 2) ts = std::max(ts, cStart + cDur);
            if (t >= e.time) {
                v0 = e.value; t0 = e.time; mode = 0; anchorEvent = true;
                for (int i = 1; i < nev; i++) ev[i - 1] = ev[i];
                nev--;
                continue;
            }
            if (t < ts) return cur(t);
            const float vs = cur(ts);
            const double span = e.time - ts;
            const double x = span > 0 ? (t - ts) / span : 1.0;
            if (e.type == EvLinear) return vs + (e.value - vs) * (float)x;
            if (vs == 0.f || (vs > 0) != (e.value > 0)) return vs;   // как в спецификации
            return vs * (float)std::pow((double)e.value / vs, x);
        }
        if (t < e.time) return cur(t);
        const float vAt = cur(e.time);
        if (e.type == EvSet) {
            v0 = e.value; mode = 0; t0 = e.time;
        } else if (e.type == EvTarget) {
            if (e.tc > 0) { v0 = vAt; tgt = e.value; tc = e.tc; mode = 1; t0 = e.time; }
            else { v0 = e.value; mode = 0; t0 = e.time; }
        } else {                                   // кривая
            cv = e.curve; cLen = e.curveLen; cStart = e.time; cDur = e.tc;
            mode = 2; t0 = e.time + e.tc; v0 = cLen ? cv[cLen - 1] : vAt;
        }
        anchorEvent = true;
        for (int i = 1; i < nev; i++) ev[i - 1] = ev[i];
        nev--;
    }
    if (mode == 2 && t >= cStart + cDur) mode = 0;     // кривая закончилась: держим последнее значение
    if (mode == 1 && t - t0 > tc * 30) { v0 = tgt; mode = 0; t0 = t; }   // экспонента дошла до цели
    return cur(t);
}

void Param::compute(double tStart, double dt, int n) {
    if (nev == 0 && mode == 0) {
        buf[0] = v0;
        constant = true;
        return;
    }
    if (!aRate) {
        buf[0] = step(tStart);
        constant = true;
        return;
    }
    for (int i = 0; i < n; i++) buf[i] = step(tStart + dt * i);
    constant = false;
}

// ===================== Управляющий поток =====================

Node *Graph::find(int jsId) const {
    auto it = mMap.find(jsId);
    return it == mMap.end() ? nullptr : it->second;
}

bool Graph::push(const Cmd &c) {
    const uint32_t h = mHead.load(std::memory_order_relaxed);
    if (h - mTail.load(std::memory_order_acquire) >= kQ) return false;
    mQueue[h & (kQ - 1)] = c;
    mHead.store(h + 1, std::memory_order_release);
    return true;
}

static void setParam(Param &p, float v, float mn, float mx, bool aRate) {
    p.v0 = v; p.minV = mn; p.maxV = mx; p.aRate = aRate;
}

Node *Graph::create(int type, int jsId, int ctx, int nIn, int nOut, double maxDelay) {
    if ((int)mMap.size() >= kMaxNodes || find(jsId) || jsId <= 0) return nullptr;
    if (ctx < 0 || ctx >= kMaxCtx || type < NDest || type > NConst) return nullptr;
    const float rate = (float)mRate.load();
    const float nyq = rate * 0.5f;
    Node *n = new Node();
    n->id = jsId; n->type = type; n->ctx = ctx;
    n->outs.reserve(4); n->ins.reserve(4); n->pouts.reserve(2); n->pins.reserve(2);
    int outs = 1;
    n->nIn = 1;
    switch (type) {
        case NOsc:
            n->nParams = 2; n->params = new Param[2];
            setParam(n->params[0], 440, -nyq, nyq, true);
            setParam(n->params[1], 0, -153600, 153600, true);
            n->nIn = 0;
            break;
        case NGain:
            n->nParams = 1; n->params = new Param[1];
            setParam(n->params[0], 1, -3.4e38f, 3.4e38f, true);
            break;
        case NPan:
            n->nParams = 1; n->params = new Param[1];
            setParam(n->params[0], 0, -1, 1, true);
            break;
        case NDelay: {
            if (!(maxDelay > 0)) maxDelay = 1;
            if (maxDelay > kMaxDelaySec) maxDelay = kMaxDelaySec;
            const int len = (int)std::ceil(maxDelay * rate) + Q + 4;
            const int64_t bytes = (int64_t)len * 2 * sizeof(float);
            if (mDelayBytes + bytes > kMaxDelayBytes) { delete n; return nullptr; }
            mDelayBytes += bytes; n->delayBytes = bytes;
            n->dl[0].assign(len, 0.f); n->dl[1].assign(len, 0.f);
            n->dlLen = len;
            n->nParams = 1; n->params = new Param[1];
            setParam(n->params[0], 0, 0, (float)maxDelay, true);
            break;
        }
        case NBiquad:
            n->nParams = 4; n->params = new Param[4];
            setParam(n->params[0], 350, 0, nyq, true);
            setParam(n->params[1], 0, -153600, 153600, true);
            setParam(n->params[2], 1, -3.4e38f, 3.4e38f, true);
            setParam(n->params[3], 0, -3.4e38f, 1541, true);
            break;
        case NComp:
            n->nParams = 5; n->params = new Param[5];
            setParam(n->params[0], -24, -100, 0, false);
            setParam(n->params[1], 30, 0, 40, false);
            setParam(n->params[2], 12, 1, 20, false);
            setParam(n->params[3], 0.003f, 0, 1, false);
            setParam(n->params[4], 0.25f, 0, 1, false);
            break;
        case NBufSrc:
            n->nParams = 2; n->params = new Param[2];
            setParam(n->params[0], 1, -3.4e38f, 3.4e38f, false);
            setParam(n->params[1], 0, -3.4e38f, 3.4e38f, false);
            n->nIn = 0;
            break;
        case NConst:
            n->nParams = 1; n->params = new Param[1];
            setParam(n->params[0], 1, -3.4e38f, 3.4e38f, true);
            n->nIn = 0;
            break;
        case NMerger:
            n->nIn = std::max(1, std::min(nIn, 32));
            break;
        case NSplitter:
            outs = std::max(1, std::min(nOut, kMaxOut));
            break;
        case NConv:
            for (int c = 0; c < 2; c++) {
                for (int k = 0; k < 8; k++)
                    n->cb[c][k].assign((size_t)std::max(16.f, (kComb[k] + c * kSpread) * rate / 44100.f), 0.f);
                for (int k = 0; k < 4; k++)
                    n->ap[c][k].assign((size_t)std::max(8.f, (kAp[k] + c * kSpread) * rate / 44100.f), 0.f);
            }
            break;
        case NAnalyser:
            n->ring.assign(32768, 0.f);
            break;
        case NTap:
            n->ring.assign(2 * 131072, 0.f);
            break;
        case NMic:
            n->nIn = 0;
            mMicNodes++;
            break;
        default:
            break;
    }
    n->out.resize(outs);
    for (auto &b : n->out) b.zero(1);
    mMap[jsId] = n;
    return n;
}

void Graph::destroy(Node *n) {
    if (n->cbuf) {
        BufData *b = n->cbuf;
        if (--b->refs <= 0 && !b->jsAlive) {
            mBufBytes -= (int64_t)b->len * b->ch * sizeof(float);
            mDeadBufs.erase(std::remove(mDeadBufs.begin(), mDeadBufs.end(), b), mDeadBufs.end());
            delete b;
        }
    }
    mDelayBytes -= n->delayBytes;
    if (n->type == NMic) mMicNodes--;
    delete[] n->params;
    delete n;
}

int Graph::apply(const double *c, int n) {
    collect();
    int done = 0;
    for (int i = 0; i + 8 <= n; i += 8) {
        const double *x = c + i;
        bool ok = true;
        for (int k = 0; k < 8; k++) if (!fin(x[k])) ok = false;
        if (!ok) continue;
        const int type = (int)x[0], a = (int)x[1], b = (int)x[2], cc = (int)x[3], d = (int)x[4];
        const double t = x[5], v = x[6], w = x[7];
        Cmd m;
        m.type = type;
        switch (type) {
            case CCtxOpen:
            case CCloseCtx:
            case CCtxRun:
                if (a < 0 || a >= kMaxCtx) continue;
                if (type == CCloseCtx) {
                    for (auto it = mMap.begin(); it != mMap.end();) {
                        if (it->second->ctx == a) it = mMap.erase(it); else ++it;
                    }
                }
                m.a = a; m.b = b;
                break;
            case CAdd: {
                Node *nn = create(b, a, cc, d & 0xff, (d >> 8) & 0xff, t);
                if (!nn) continue;
                m.n = nn;
                if (!push(m)) { mMap.erase(a); destroy(nn); continue; }
                done++;
                continue;
            }
            case CConnect:
            case CConnectParam:
            case CDisconnect:
            case CDisconnectParam: {
                Node *s = find(a);
                Node *dd = b ? find(b) : nullptr;
                if (!s || (b && !dd)) continue;
                if (dd && dd->ctx != s->ctx) continue;
                if (type != CDisconnect && !dd) continue;
                if (cc >= (int)s->out.size()) continue;
                if ((type == CConnect) && (cc < 0 || d < 0 || d >= dd->nIn)) continue;
                if ((type == CConnectParam || type == CDisconnectParam) && (cc < 0 || d < 0 || d >= dd->nParams)) continue;
                m.n = s; m.m = dd; m.a = cc; m.b = d;
                break;
            }
            case CEvent:
            case CCancel:
            case CCancelHold:
            case CSetValue: {
                Node *nn = find(a);
                if (!nn || b < 0 || b >= nn->nParams) continue;
                m.n = nn; m.a = b; m.b = cc; m.t = t; m.v = v; m.w = w;
                if (type == CEvent) {
                    if (cc < EvSet || cc > EvTarget) continue;
                    if (cc == EvExp && v == 0) continue;
                    if (cc == EvTarget && w < 0) continue;
                }
                break;
            }
            case CCurve: {
                Node *nn = find(a);
                const int len = cc;
                if (len < 0 || i + 8 + len > n) return done;   // повреждённый пакет
                const double *vals = x + 8;
                i += len;
                if (!nn || b < 0 || b >= nn->nParams || len < 2 || len > kMaxCurveLen || !(v > 0)) continue;
                if ((int)nn->curves.size() >= kMaxCurves) continue;
                std::vector<float> cv(len);
                bool good = true;
                for (int k = 0; k < len; k++) { if (!fin(vals[k])) good = false; cv[k] = (float)vals[k]; }
                if (!good) continue;
                nn->curves.push_back(std::move(cv));
                m.n = nn; m.a = b; m.t = t; m.v = v;
                m.data = nn->curves.back().data(); m.len = len;
                break;
            }
            case CSetType:
            case CStart:
            case CStop:
            case CSetLoop:
            case CReverb:
            case CRelease:
            case CSetChannels: {
                Node *nn = find(a);
                if (!nn) continue;
                m.n = nn; m.a = b; m.b = cc; m.t = t; m.v = v; m.w = w;
                if (type == CRelease) mMap.erase(a);
                break;
            }
            case CSetBuffer: {
                Node *nn = find(a);
                auto it = mBufs.find(b);
                if (!nn || nn->type != NBufSrc || nn->cbuf || it == mBufs.end()) continue;
                nn->cbuf = it->second;
                it->second->refs++;
                m.n = nn; m.buf = it->second;
                break;
            }
            case CResetAll:
                resetAll();
                done++;
                continue;
            case 30:                               // JS больше не держит буфер
                releaseBuffer(a);
                done++;
                continue;
            default:
                continue;
        }
        if (push(m)) done++;
    }
    return done;
}

int Graph::addBuffer(int id, const float *l, const float *r, int ch, int len, float rate) {
    if (id <= 0 || ch < 1 || ch > 2 || len < 1 || !(rate >= 3000 && rate <= 384000)) return -1;
    const int64_t bytes = (int64_t)len * ch * sizeof(float);
    if (mBufBytes + bytes > kMaxBufBytes) return -2;
    if (mBufs.count(id)) return -3;
    BufData *b = new BufData();
    b->ch = ch; b->len = len; b->rate = rate;
    b->d[0].assign(l, l + len);
    for (auto &s : b->d[0]) if (!std::isfinite(s)) s = 0;
    if (ch == 2) {
        b->d[1].assign(r, r + len);
        for (auto &s : b->d[1]) if (!std::isfinite(s)) s = 0;
    }
    mBufBytes += bytes;
    mBufs[id] = b;
    return 0;
}

void Graph::releaseBuffer(int id) {
    auto it = mBufs.find(id);
    if (it == mBufs.end()) return;
    BufData *b = it->second;
    mBufs.erase(it);
    b->jsAlive = false;
    if (b->refs <= 0) {
        mBufBytes -= (int64_t)b->len * b->ch * sizeof(float);
        delete b;
    } else {
        mDeadBufs.push_back(b);
    }
}

void Graph::resetAll() {
    Cmd m;
    m.type = CResetAll;
    push(m);
    mMap.clear();
    for (auto &kv : mBufs) {
        BufData *b = kv.second;
        b->jsAlive = false;
        if (b->refs <= 0) { mBufBytes -= (int64_t)b->len * b->ch * sizeof(float); delete b; }
        else mDeadBufs.push_back(b);
    }
    mBufs.clear();
}

void Graph::collect() {
    uint32_t t = mGTail.load(std::memory_order_relaxed);
    const uint32_t h = mGHead.load(std::memory_order_acquire);
    while (t != h) {
        destroy(mGarbage[t & (kG - 1)]);
        t++;
    }
    mGTail.store(t, std::memory_order_release);
}

int Graph::pollEnded(int *ids, int max) {
    int k = 0;
    uint32_t t = mETail.load(std::memory_order_relaxed);
    const uint32_t h = mEHead.load(std::memory_order_acquire);
    while (t != h && k < max) ids[k++] = mEnded[(t++) & (kE - 1)];
    mETail.store(t, std::memory_order_release);
    return k;
}

int Graph::readRing(int id, float *dst, int n) {
    Node *nn = find(id);
    if (!nn || nn->type != NAnalyser || n <= 0) return 0;
    const int size = (int)nn->ring.size();
    if (n > size) n = size;
    const uint64_t end = nn->ringPos.load(std::memory_order_acquire);
    const uint64_t start = end - (uint64_t)n;
    for (int i = 0; i < n; i++) dst[i] = nn->ring[(size_t)((start + i) & (uint64_t)(size - 1))];
    return n;
}

int Graph::drainTap(int id, float *dst, int maxFrames) {
    Node *nn = find(id);
    if (!nn || nn->type != NTap || maxFrames <= 0) return 0;
    const uint64_t frames = nn->ring.size() / 2;
    const uint64_t end = nn->ringPos.load(std::memory_order_acquire);
    uint64_t from = nn->tapRead;
    if (end - from > frames - Q) from = end - (frames - Q);   // опоздали: старое уже перезаписано
    uint64_t cnt = end - from;
    if (cnt > (uint64_t)maxFrames) cnt = maxFrames;
    for (uint64_t i = 0; i < cnt; i++) {
        const size_t p = (size_t)((from + i) & (frames - 1));
        dst[i * 2] = nn->ring[p * 2];
        dst[i * 2 + 1] = nn->ring[p * 2 + 1];
    }
    nn->tapRead = from + cnt;
    return (int)cnt;
}

int64_t Graph::ctxFrame(int ctx) const {
    if (ctx < 0 || ctx >= kMaxCtx) return 0;
    return mCtx[ctx].frame.load(std::memory_order_acquire);
}

// ===================== Аудиопоток =====================

void Graph::prepare(int sampleRate) {
    if (sampleRate < 8000) sampleRate = 48000;
    mRate.store(sampleRate);
    mRateD = sampleRate;
    mAll.reserve(kMaxNodes);
    mPullers.reserve(256);
}

void Graph::render(float *out, int frames, int channels, MicFn mic, void *user) {
    mMicFn = mic;
    mMicUser = user;
    int done = 0;
    while (done < frames) {
        if (mOutPos >= Q) { quantum(); mOutPos = 0; }
        const int n = std::min(frames - done, Q - mOutPos);
        float *o = out + (size_t)done * channels;
        for (int i = 0; i < n; i++) {
            const float l = mOut[0][mOutPos + i], r = mOut[1][mOutPos + i];
            if (channels >= 2) { o[0] += l; o[1] += r; }
            else o[0] += 0.5f * (l + r);
            o += channels;
        }
        mOutPos += n;
        done += n;
    }
}

void Graph::kill(Node *n) {
    if (n->dead) return;
    disconnectAll(n);
    n->dead = true;
    auto it = std::find(mPullers.begin(), mPullers.end(), n);
    if (it != mPullers.end()) { *it = mPullers.back(); mPullers.pop_back(); }
    for (auto &c : mCtx) if (c.dest == n) c.dest = nullptr;
    const uint32_t h = mGHead.load(std::memory_order_relaxed);
    if (h - mGTail.load(std::memory_order_acquire) < kG) {
        mGarbage[h & (kG - 1)] = n;
        mGHead.store(h + 1, std::memory_order_release);
    }
    // очередь мусора полна — узел остаётся в памяти (утечка лучше, чем падение)
}

void Graph::removeOut(Node *src, Node *dst, int out, int in) {
    for (size_t i = 0; i < src->outs.size();) {
        Conn &c = src->outs[i];
        if ((!dst || c.node == dst) && (out < 0 || c.out == out) && (in < 0 || c.in == in)) {
            Node *d = c.node;
            const int o = c.out, ii = c.in;
            for (size_t j = 0; j < d->ins.size(); j++) {
                if (d->ins[j].node == src && d->ins[j].out == o && d->ins[j].in == ii) {
                    d->ins.erase(d->ins.begin() + j);
                    break;
                }
            }
            src->outs.erase(src->outs.begin() + i);
        } else {
            i++;
        }
    }
}

void Graph::removePOut(Node *src, Node *dst, int param, int out) {
    for (size_t i = 0; i < src->pouts.size();) {
        PConn &c = src->pouts[i];
        if ((!dst || c.node == dst) && (param < 0 || c.param == param) && (out < 0 || c.out == out)) {
            Node *d = c.node;
            const int p = c.param, o = c.out;
            for (size_t j = 0; j < d->pins.size(); j++) {
                if (d->pins[j].node == src && d->pins[j].param == p && d->pins[j].out == o) {
                    d->pins.erase(d->pins.begin() + j);
                    break;
                }
            }
            src->pouts.erase(src->pouts.begin() + i);
        } else {
            i++;
        }
    }
}

void Graph::disconnectAll(Node *n) {
    removeOut(n, nullptr, -1, -1);
    removePOut(n, nullptr, -1, -1);
    while (!n->ins.empty()) {
        Conn c = n->ins.back();
        removeOut(c.node, n, c.out, c.in);
        if (!n->ins.empty() && n->ins.back().node == c.node && n->ins.back().out == c.out && n->ins.back().in == c.in)
            n->ins.pop_back();                     // на всякий случай: не зацикливаемся
    }
    while (!n->pins.empty()) {
        PConn c = n->pins.back();
        removePOut(c.node, n, c.param, c.out);
        if (!n->pins.empty() && n->pins.back().node == c.node && n->pins.back().param == c.param)
            n->pins.pop_back();
    }
}

void Graph::exec(const Cmd &c) {
    Node *n = c.n;
    if (n && n->dead && c.type != CAdd) return;
    switch (c.type) {
        case CAdd:
            mAll.push_back(n);
            if (n->type == NAnalyser || n->type == NTap) mPullers.push_back(n);
            if (n->type == NDest) mCtx[n->ctx].dest = n;
            for (int p = 0; p < n->nParams; p++) n->params[p].t0 = now(n->ctx);
            break;
        case CCtxOpen:
            mCtx[c.a].open = true;
            mCtx[c.a].running = false;
            mCtx[c.a].frame.store(0, std::memory_order_release);
            mCtxFrame[c.a] = 0;
            break;
        case CCtxRun:
            mCtx[c.a].running = mCtx[c.a].open && c.b != 0;
            break;
        case CCloseCtx:
            for (size_t i = 0; i < mAll.size();) {
                if (mAll[i]->ctx == c.a) { kill(mAll[i]); mAll[i] = mAll.back(); mAll.pop_back(); }
                else i++;
            }
            mCtx[c.a].open = false;
            mCtx[c.a].running = false;
            mCtx[c.a].dest = nullptr;
            break;
        case CResetAll:
            for (Node *x : mAll) kill(x);
            mAll.clear();
            for (int i = 0; i < kMaxCtx; i++) { mCtx[i].open = false; mCtx[i].running = false; mCtx[i].dest = nullptr; }
            break;
        case CConnect: {
            Node *d = c.m;
            if (d->dead) break;
            for (auto &x : n->outs) if (x.node == d && x.out == c.a && x.in == c.b) return;   // уже соединены
            n->outs.push_back({d, c.a, c.b});
            d->ins.push_back({n, c.a, c.b});
            break;
        }
        case CConnectParam: {
            Node *d = c.m;
            if (d->dead) break;
            for (auto &x : n->pouts) if (x.node == d && x.param == c.b && x.out == c.a) return;
            n->pouts.push_back({d, c.b, c.a});
            d->pins.push_back({n, c.b, c.a});
            break;
        }
        case CDisconnect:
            removeOut(n, c.m, c.a, c.b);
            if (!c.m && c.b < 0) removePOut(n, nullptr, -1, c.a);   // disconnect() без аргументов — и параметры
            break;
        case CDisconnectParam:
            removePOut(n, c.m, c.b, c.a);
            break;
        case CEvent: {
            ParamEvent e;
            e.type = c.b; e.time = c.t; e.value = (float)c.v; e.tc = c.w; e.insT = now(n->ctx);
            n->params[c.a].insert(e);
            break;
        }
        case CCurve: {
            ParamEvent e;
            e.type = EvCurve; e.time = c.t; e.tc = c.v; e.curve = c.data; e.curveLen = c.len; e.insT = now(n->ctx);
            n->params[c.a].insert(e);
            break;
        }
        case CSetValue: {
            Param &p = n->params[c.a];
            if (p.nev == 0) {                      // без расписания — просто новое значение
                p.v0 = (float)c.v; p.mode = 0; p.t0 = now(n->ctx); p.anchorEvent = false;
            } else {
                ParamEvent e;
                e.type = EvSet; e.time = now(n->ctx); e.value = (float)c.v; e.insT = e.time;
                p.insert(e);
            }
            break;
        }
        case CCancel:
            n->params[c.a].cancel(c.t);
            break;
        case CCancelHold:
            n->params[c.a].cancelAndHold(c.t);
            break;
        case CSetType:
            if (n->type == NOsc) n->wave = std::max(0, std::min(c.a, 3));
            else if (n->type == NBiquad) { n->ftype = std::max(0, std::min(c.a, 7)); n->cf = -1; }
            break;
        case CStart:
            if (!isSource(n->type) || n->started) break;
            n->started = true;
            n->startF = std::max<int64_t>(0, (int64_t)std::llround(std::max(0.0, c.t) * mRateD));
            n->startOffset = std::max(0.0, c.v);
            if (c.w > 0 && n->type == NBufSrc) n->playDur = c.w;
            break;
        case CStop: {
            if (!isSource(n->type) || n->ended) break;
            const int64_t f = (int64_t)std::llround(std::max(0.0, c.t) * mRateD);
            n->stopF = f;
            break;
        }
        case CSetBuffer:
            if (!n->buf) n->buf = c.buf;
            break;
        case CSetLoop:
            n->loop = c.a != 0;
            n->loopStart = std::max(0.0, c.t);
            n->loopEnd = std::max(0.0, c.v);
            break;
        case CReverb: {
            // t — время затухания RT60 (с), v — уровень (L2-норма импульса после нормировки), w — затухание ВЧ
            const double rt = std::max(0.05, std::min(30.0, c.t));
            n->rvDamp = clampf((float)c.w, 0.f, 0.9f);
            const double d = n->rvDamp;
            // Мощность для белого шума: гребёнка с ФНЧ в петле ≈ среднее по частоте 1/(1 - fb²·|LP|²),
            // общий множитель (сумма гребёнок и всепропускающие фильтры) измерен на белом шуме
            double sumP = 0;
            for (int k = 0; k < 8; k++) {
                const double len = n->cb[0][k].size();
                const double fb = std::min(0.995, std::pow(10.0, -3.0 * len / (rt * mRateD)));
                n->rvFb[k] = (float)fb;
                double acc = 0;
                for (int q = 0; q < 64; q++) {
                    const double w = kPi * (q + 0.5) / 64;
                    const double lp2 = (1 - d) * (1 - d) / (1 - 2 * d * std::cos(w) + d * d);
                    acc += 1.0 / (1.0 - fb * fb * lp2);
                }
                sumP += acc / 64;
            }
            sumP *= 28.1;                          // подобрано по белому шуму (rvcal): выход = уровень импульса
            n->rvWet = (float)(std::max(0.0, std::min(8.0, c.v)) / std::sqrt(sumP));
            n->rvOn = true;
            break;
        }
        case CRelease:
            n->orphan = true;
            break;
        case CSetChannels:
            n->fixedCh = (c.a == 1 || c.a == 2) ? c.a : 0;
            break;
        default:
            break;
    }
}

int Graph::inputChannels(Node *n, int in) {
    int ch = 0;
    for (auto &c : n->ins) if (c.in == in) ch = std::max(ch, c.node->out[c.out].ch);
    return ch;
}

void Graph::mixInputs(Node *n, int in, Bus &dst, int wantCh) {
    dst.zero(wantCh);
    for (auto &c : n->ins) {
        if (c.in != in) continue;
        const Bus &s = c.node->out[c.out];
        if (s.ch == dst.ch) {
            for (int k = 0; k < s.ch; k++) for (int i = 0; i < Q; i++) dst.d[k][i] += s.d[k][i];
        } else if (s.ch == 1) {
            for (int i = 0; i < Q; i++) { dst.d[0][i] += s.d[0][i]; dst.d[1][i] += s.d[0][i]; }
        } else {
            for (int i = 0; i < Q; i++) dst.d[0][i] += 0.5f * (s.d[0][i] + s.d[1][i]);
        }
    }
}

void Graph::params(Node *n, int p) {
    Param &pr = n->params[p];
    pr.compute(now(n->ctx), 1.0 / mRateD, Q);
    bool mod = false;
    for (auto &c : n->pins) if (c.param == p) { mod = true; break; }
    if (mod) {
        if (pr.constant) { const float v = pr.buf[0]; for (int i = 1; i < Q; i++) pr.buf[i] = v; }
        for (auto &c : n->pins) {
            if (c.param != p) continue;
            const Bus &s = c.node->out[c.out];
            if (s.ch == 1) for (int i = 0; i < Q; i++) pr.buf[i] += s.d[0][i];
            else for (int i = 0; i < Q; i++) pr.buf[i] += 0.5f * (s.d[0][i] + s.d[1][i]);
        }
        if (!pr.aRate) {                           // k-rate: одно значение на блок
            const float v = pr.buf[0];
            for (int i = 1; i < Q; i++) pr.buf[i] = v;
        }
        pr.constant = false;
    }
    if (pr.constant) pr.buf[0] = clampf(pr.buf[0], pr.minV, pr.maxV);
    else for (int i = 0; i < Q; i++) pr.buf[i] = clampf(std::isfinite(pr.buf[i]) ? pr.buf[i] : 0.f, pr.minV, pr.maxV);
}

static inline float pv(const Param &p, int i) { return p.constant ? p.buf[0] : p.buf[i]; }

void Graph::pull(Node *n) {
    if (n->renderedQ == mQ || n->inProgress) return;   // уже посчитан / цикл (берём прошлый блок)
    n->inProgress = true;
    for (size_t i = 0; i < n->pins.size(); i++) pull(n->pins[i].node);
    if (n->type == NDelay) {
        params(n, 0);
        float mn = 1e9f;
        const Param &p = n->params[0];
        if (p.constant) mn = p.buf[0];
        else for (int i = 0; i < Q; i++) mn = std::min(mn, p.buf[i]);
        if (mn * mRateD >= Q) {                    // задержка не короче блока: сначала выход (так работают петли)
            delayProc(n, 1);
            n->renderedQ = mQ;
            for (size_t i = 0; i < n->ins.size(); i++) pull(n->ins[i].node);
            delayProc(n, 2);
        } else {
            for (size_t i = 0; i < n->ins.size(); i++) pull(n->ins[i].node);
            delayProc(n, 0);
        }
    } else {
        for (size_t i = 0; i < n->ins.size(); i++) pull(n->ins[i].node);
        process(n);
    }
    n->renderedQ = mQ;
    n->inProgress = false;
}

void Graph::sourceRange(Node *n, int &a, int &b) {
    a = b = 0;
    if (!n->started || n->ended) return;
    const int64_t f0 = mCtxFrame[n->ctx];
    const int64_t s = n->startF - f0, e = n->stopF == INT64_MAX ? Q : n->stopF - f0;
    a = (int)std::max<int64_t>(0, std::min<int64_t>(Q, s));
    b = (int)std::max<int64_t>(0, std::min<int64_t>(Q, e));
    if (b < a) b = a;
}

void Graph::process(Node *n) {
    Bus &o = n->out[0];
    switch (n->type) {
        case NDest:
            mixInputs(n, 0, o, 2);
            break;
        case NGain: {
            const int ch = n->fixedCh ? n->fixedCh : inputChannels(n, 0);
            if (ch == 0) { o.zero(1); n->quietQ++; break; }
            n->quietQ = 0;
            mixInputs(n, 0, o, ch);
            params(n, 0);
            const Param &g = n->params[0];
            if (g.constant) {
                const float v = g.buf[0];
                if (v != 1.f) for (int k = 0; k < ch; k++) for (int i = 0; i < Q; i++) o.d[k][i] *= v;
            } else {
                for (int k = 0; k < ch; k++) for (int i = 0; i < Q; i++) o.d[k][i] *= g.buf[i];
            }
            break;
        }
        case NPan:
            panProc(n);
            break;
        case NMerger: {
            const int ch = std::min(2, n->nIn);
            o.zero(ch);
            for (int k = 0; k < ch; k++) {
                mixInputs(n, k, mTmp, 1);
                std::memcpy(o.d[k], mTmp.d[0], sizeof(float) * Q);
            }
            break;
        }
        case NSplitter: {
            const int ich = inputChannels(n, 0);
            mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
            for (size_t k = 0; k < n->out.size(); k++) {
                n->out[k].zero(1);
                if ((int)k < (ich == 0 ? 0 : mTmp.ch)) std::memcpy(n->out[k].d[0], mTmp.d[k], sizeof(float) * Q);
            }
            break;
        }
        case NOsc:
            oscProc(n);
            break;
        case NConst: {
            o.zero(1);
            int a, b;
            sourceRange(n, a, b);
            params(n, 0);
            for (int i = a; i < b; i++) o.d[0][i] = pv(n->params[0], i);
            break;
        }
        case NBufSrc:
            bufProc(n);
            break;
        case NBiquad:
            biquadProc(n);
            break;
        case NComp:
            compProc(n);
            break;
        case NConv:
            convProc(n);
            break;
        case NAnalyser: {
            const int ch = inputChannels(n, 0);
            mixInputs(n, 0, o, ch ? ch : 1);
            uint64_t pos = n->ringPos.load(std::memory_order_relaxed);
            const size_t mask = n->ring.size() - 1;
            for (int i = 0; i < Q; i++) {
                n->ring[(size_t)(pos & mask)] = o.ch == 2 ? 0.5f * (o.d[0][i] + o.d[1][i]) : o.d[0][i];
                pos++;
            }
            n->ringPos.store(pos, std::memory_order_release);
            break;
        }
        case NTap: {
            mixInputs(n, 0, mTmp, 2);
            uint64_t pos = n->ringPos.load(std::memory_order_relaxed);
            const size_t mask = n->ring.size() / 2 - 1;
            for (int i = 0; i < Q; i++) {
                const size_t p = (size_t)(pos & mask);
                n->ring[p * 2] = mTmp.d[0][i];
                n->ring[p * 2 + 1] = mTmp.d[1][i];
                pos++;
            }
            n->ringPos.store(pos, std::memory_order_release);
            o.zero(1);
            break;
        }
        case NMic:
            if (mMicQ != mQ) {
                mMicQ = mQ;
                if (mMicFn) mMicFn(mMicUser, mMicBuf, Q);
                else std::memset(mMicBuf, 0, sizeof(mMicBuf));
            }
            o.zero(1);
            std::memcpy(o.d[0], mMicBuf, sizeof(mMicBuf));
            break;
        default:
            o.zero(1);
            break;
    }
}

void Graph::oscProc(Node *n) {
    Bus &o = n->out[0];
    o.zero(1);
    int a, b;
    sourceRange(n, a, b);
    if (a >= b) return;
    params(n, 0);
    params(n, 1);
    const Param &fp = n->params[0], &dp = n->params[1];
    const double inv = 1.0 / mRateD;
    const bool constF = fp.constant && dp.constant;
    double fc = constF ? fp.buf[0] * std::pow(2.0, dp.buf[0] / 1200.0) : 0;
    double ph = n->phase;
    for (int i = a; i < b; i++) {
        double f = constF ? fc : pv(fp, i) * (dp.constant && dp.buf[0] == 0 ? 1.0 : std::pow(2.0, pv(dp, i) / 1200.0));
        const double nyq = mRateD * 0.5;
        if (f > nyq) f = nyq; else if (f < -nyq) f = -nyq;
        const double dt = std::fabs(f) * inv;
        double v;
        switch (n->wave) {
            case 1: {                              // square
                v = ph < 0.5 ? 1.0 : -1.0;
                v += polyBlep(ph, dt);
                v -= polyBlep(frac(ph + 0.5), dt);
                v *= 0.849;                        // браузер нормирует пик с «эффектом Гиббса»
                break;
            }
            case 2: {                              // sawtooth: с нуля вверх, как в браузере
                const double p2 = frac(ph + 0.5);
                v = (2.0 * p2 - 1.0 - polyBlep(p2, dt)) * 0.849;
                break;
            }
            case 3:                                // triangle
                v = 1.0 - 4.0 * std::fabs(frac(ph + 0.25) - 0.5);
                break;
            default:
                v = std::sin(2.0 * kPi * ph);
        }
        o.d[0][i] = (float)v;
        ph = frac(ph + f * inv);
    }
    n->phase = ph;
}

void Graph::bufProc(Node *n) {
    BufData *bd = n->buf;
    Bus &o = n->out[0];
    o.zero(bd ? bd->ch : 1);
    int a, b;
    sourceRange(n, a, b);
    if (a >= b || !bd || bd->len < 1) return;
    params(n, 0);
    params(n, 1);
    const double rate = n->params[0].buf[0] * std::pow(2.0, n->params[1].buf[0] / 1200.0) * bd->rate / mRateD;
    const double len = bd->len;
    if (!n->posInit) {
        n->posInit = true;
        n->pos = n->startOffset * bd->rate;
        if (n->playDur > 0) {
            const int64_t endF = n->startF + (int64_t)std::llround(n->playDur * mRateD / std::max(1e-6, std::fabs(rate) * mRateD / bd->rate));
            if (endF < n->stopF) n->stopF = endF;
        }
    }
    double ls = 0, le = len;
    if (n->loop) {
        ls = n->loopStart * bd->rate;
        le = n->loopEnd > 0 ? n->loopEnd * bd->rate : len;
        if (le > len) le = len;
        if (ls >= le) { ls = 0; le = len; }
        if (n->pos >= le) n->pos = ls + std::fmod(n->pos - ls, le - ls);
    }
    double p = n->pos;
    const int ch = bd->ch;
    for (int i = a; i < b; i++) {
        if (!n->loop && (p >= len || p < 0)) { n->stopF = std::min<int64_t>(n->stopF, mCtxFrame[n->ctx] + i); break; }
        const int i0 = (int)p;
        const float f = (float)(p - i0);
        int i1 = i0 + 1;
        if (n->loop) { if (i1 >= (int)le) i1 = (int)ls; }
        else if (i1 >= bd->len) i1 = bd->len - 1;
        for (int k = 0; k < ch; k++) {
            const float s0 = bd->d[k][i0 < bd->len ? i0 : bd->len - 1], s1 = bd->d[k][i1];
            o.d[k][i] = s0 + (s1 - s0) * f;
        }
        p += rate;
        if (n->loop) {
            if (p >= le) p -= (le - ls);
            else if (p < ls && rate < 0) p += (le - ls);
        }
    }
    n->pos = p;
}

void Graph::delayProc(Node *n, int phase) {
    // phase: 0 — запись и чтение (короткая задержка), 1 — только чтение, 2 — только запись
    Bus &o = n->out[0];
    const Param &p = n->params[0];
    const int len = n->dlLen;
    if (phase != 2) {
        const int ch = std::max(1, o.ch);
        if (phase == 0) {
            const int ich = inputChannels(n, 0);
            mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
            for (int i = 0; i < Q; i++) {
                const int w = (n->dlw + i) % len;
                n->dl[0][w] = mTmp.d[0][i];
                n->dl[1][w] = mTmp.ch == 2 ? mTmp.d[1][i] : mTmp.d[0][i];
            }
            const int och = std::max(ch, mTmp.ch);
            o.zero(och);
        } else {
            o.zero(ch);
        }
        for (int i = 0; i < Q; i++) {
            double d = pv(p, i) * mRateD;
            if (d < 0) d = 0;
            if (d > len - Q - 2) d = len - Q - 2;
            double rp = (double)(n->dlw + i) - d;
            while (rp < 0) rp += len;
            const int i0 = (int)rp;
            const float f = (float)(rp - i0);
            const int j0 = i0 % len, j1 = (i0 + 1) % len;
            for (int k = 0; k < o.ch; k++) o.d[k][i] = n->dl[k][j0] + (n->dl[k][j1] - n->dl[k][j0]) * f;
        }
        if (phase == 0) { n->dlw = (n->dlw + Q) % len; return; }
    }
    if (phase == 2) {
        const int ich = inputChannels(n, 0);
        mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
        for (int i = 0; i < Q; i++) {
            const int w = (n->dlw + i) % len;
            n->dl[0][w] = mTmp.d[0][i];
            n->dl[1][w] = mTmp.ch == 2 ? mTmp.d[1][i] : mTmp.d[0][i];
        }
        if (ich == 2 && o.ch == 1) o.ch = 2, std::memcpy(o.d[1], o.d[0], sizeof(float) * Q);   // со следующего блока — стерео
        n->dlw = (n->dlw + Q) % len;
    }
}

void Graph::biquadProc(Node *n) {
    Bus &o = n->out[0];
    const int ich = inputChannels(n, 0);
    mixInputs(n, 0, o, ich ? ich : 1);
    for (int p = 0; p < 4; p++) params(n, p);
    const double nyq = mRateD * 0.5;
    auto coeffs = [&](float fr, float det, float q, float gain) {
        if (fr == n->cf && q == n->cq && gain == n->cg && det == n->cd) return;
        n->cf = fr; n->cq = q; n->cg = gain; n->cd = det;
        double f0 = fr * std::pow(2.0, det / 1200.0);
        f0 = std::max(1.0, std::min(nyq * 0.9999, f0));
        const double w0 = 2 * kPi * f0 / mRateD, cw = std::cos(w0), sw = std::sin(w0);
        const double A = std::pow(10.0, gain / 40.0);
        double b0, b1, b2, a0, a1, a2;
        switch (n->ftype) {
            case 0: case 1: {                      // lowpass / highpass: Q в дБ
                const double al = sw / (2 * std::pow(10.0, q / 20.0));
                if (n->ftype == 0) { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
                else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
                a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
                break;
            }
            case 2: {                              // bandpass
                const double al = sw / (2 * std::max(1e-4, (double)q));
                b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
                break;
            }
            case 3: case 4: {                      // lowshelf / highshelf (S = 1)
                const double al = sw / 2 * std::sqrt(2.0), sa = 2 * std::sqrt(A) * al;
                if (n->ftype == 3) {
                    b0 = A * ((A + 1) - (A - 1) * cw + sa); b1 = 2 * A * ((A - 1) - (A + 1) * cw);
                    b2 = A * ((A + 1) - (A - 1) * cw - sa); a0 = (A + 1) + (A - 1) * cw + sa;
                    a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - sa;
                } else {
                    b0 = A * ((A + 1) + (A - 1) * cw + sa); b1 = -2 * A * ((A - 1) + (A + 1) * cw);
                    b2 = A * ((A + 1) + (A - 1) * cw - sa); a0 = (A + 1) - (A - 1) * cw + sa;
                    a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - sa;
                }
                break;
            }
            case 5: {                              // peaking
                const double al = sw / (2 * std::max(1e-4, (double)q));
                b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A;
                break;
            }
            case 6: {                              // notch
                const double al = sw / (2 * std::max(1e-4, (double)q));
                b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
                break;
            }
            default: {                             // allpass
                const double al = sw / (2 * std::max(1e-4, (double)q));
                b0 = 1 - al; b1 = -2 * cw; b2 = 1 + al; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
            }
        }
        n->b0 = b0 / a0; n->b1 = b1 / a0; n->b2 = b2 / a0; n->a1 = a1 / a0; n->a2 = a2 / a0;
    };
    const Param *P = n->params;
    const bool constAll = P[0].constant && P[1].constant && P[2].constant && P[3].constant;
    for (int s = 0; s < Q; s += 16) {               // меняющаяся частота: коэффициенты каждые 16 кадров
        if (constAll && s > 0) { /* те же коэффициенты */ }
        else coeffs(pv(P[0], s), pv(P[1], s), pv(P[2], s), pv(P[3], s));
        for (int k = 0; k < o.ch; k++) {
            double *z = n->bz[k];
            float *x = o.d[k];
            for (int i = s; i < s + 16; i++) {
                const double in = x[i];
                double y = n->b0 * in + n->b1 * z[0] + n->b2 * z[1] - n->a1 * z[2] - n->a2 * z[3];
                if (std::fabs(y) < 1e-25) y = 0;
                z[1] = z[0]; z[0] = in; z[3] = z[2]; z[2] = y;
                x[i] = (float)y;
            }
        }
    }
    if (o.ch == 1) { n->bz[1][0] = n->bz[0][0]; n->bz[1][1] = n->bz[0][1]; n->bz[1][2] = n->bz[0][2]; n->bz[1][3] = n->bz[0][3]; }
}

namespace {
inline float lin2db(float x) { return x <= 0 ? -1000.f : 20.f * std::log10(x); }
inline float db2lin(float x) { return std::pow(10.f, x / 20.f); }
struct CompCurve {
    float lin, kneeThr, kneeDb, yKneeDb, slope, k;
    float knee(float x, float kk) const { return x < lin ? x : lin + (1.f - std::exp(-kk * (x - lin))) / kk; }
    float sat(float x) const {
        if (x < kneeThr) return knee(x, k);
        return db2lin(yKneeDb + slope * (lin2db(x) - kneeDb));
    }
    float slopeAt(float x, float kk) const {
        if (x < lin) return 1.f;
        const float x2 = x * 1.001f;
        const float xDb = lin2db(x), x2Db = lin2db(x2);
        const float yDb = lin2db(knee(x, kk)), y2Db = lin2db(knee(x2, kk));
        return (y2Db - yDb) / (x2Db - xDb);
    }
};
}

void Graph::compProc(Node *n) {
    Bus &o = n->out[0];
    const int ich = inputChannels(n, 0);
    mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
    o.zero(mTmp.ch);
    for (int p = 0; p < 5; p++) params(n, p);
    const float T = n->params[0].buf[0], W = n->params[1].buf[0], R = std::max(1.f, n->params[2].buf[0]);
    const float att = n->params[3].buf[0], rel = n->params[4].buf[0];
    CompCurve cc;
    cc.lin = db2lin(T); cc.slope = 1.f / R;
    cc.kneeDb = T + W; cc.kneeThr = db2lin(cc.kneeDb);
    if (T != n->compT || W != n->compW || R != n->compR) {   // подбор крутизны «колена» (как kAtSlope в Chromium)
        n->compT = T; n->compW = W; n->compR = R;
        float mn = 0.1f, mx = 10000.f, k = 5.f;
        for (int i = 0; i < 15; i++) {
            if (cc.slopeAt(cc.kneeThr, k) < cc.slope) mx = k; else mn = k;
            k = std::sqrt(mn * mx);
        }
        n->compK = k;
    }
    cc.k = n->compK;
    cc.yKneeDb = lin2db(cc.knee(cc.kneeThr, cc.k));
    const float makeup = std::pow(1.f / cc.sat(1.f), 0.6f);
    const float sr = (float)mRateD;
    const float attackFrames = std::max(0.001f, att) * sr;
    const float releaseFrames = sr * rel;
    const float satReleaseFrames = 0.0025f * sr;
    const float y1 = releaseFrames * 0.09f, y2 = releaseFrames * 0.16f, y3 = releaseFrames * 0.42f, y4 = releaseFrames * 0.98f;
    const float kA = 0.9999999999999998f * y1 + 1.8432219684323923e-16f * y2 - 1.9373394351676423e-16f * y3 + 8.824516011816245e-18f * y4;
    const float kB = -1.5788320352845888f * y1 + 2.3305837032074286f * y2 - 0.9141194204840429f * y3 + 0.1623677525612032f * y4;
    const float kC = 0.5334142869106424f * y1 - 1.272736789213631f * y2 + 0.9258856042207512f * y3 - 0.18656310191776226f * y4;
    const float kD = 0.08783463138207234f * y1 - 0.1694162967925622f * y2 + 0.08588057951595272f * y3 - 0.00429891410546283f * y4;
    const float kE = -0.042416883008123074f * y1 + 0.1115693827987602f * y2 - 0.09764676325265872f * y3 + 0.028494263462021576f * y4;
    const int pre = std::min(1023, (int)(0.006f * sr));
    float det = n->compDet, gain = n->compGain;
    for (int s = 0; s < Q; s += 32) {
        const float desired = std::min(1.f, std::max(0.f, det));
        const float scaled = std::asin(desired) / (float)(kPi / 2);
        float envRate;
        const bool releasing = scaled > gain;
        float diffDb = lin2db(gain / scaled);
        if (!std::isfinite(diffDb)) diffDb = releasing ? -1.f : 1000.f;
        if (releasing) {
            n->compMaxDiff = -1;
            float x = std::max(-12.f, std::min(0.f, diffDb));
            x = 0.25f * (x + 12.f);
            const float x2 = x * x, x3 = x2 * x, x4 = x2 * x2;
            const float rf = kA + kB * x + kC * x2 + kD * x3 + kE * x4;
            envRate = db2lin(5.f / std::max(1.f, rf));
        } else {
            if (n->compMaxDiff == -1 || n->compMaxDiff < diffDb) n->compMaxDiff = diffDb;
            const float eff = std::max(0.5f, n->compMaxDiff);
            envRate = 1.f - std::pow(0.25f / eff, 1.f / attackFrames);
        }
        for (int i = s; i < s + 32; i++) {
            float in = std::fabs(mTmp.d[0][i]);
            if (mTmp.ch == 2) in = std::max(in, std::fabs(mTmp.d[1][i]));
            const float shaped = cc.sat(in);
            const float atten = in <= 0.0001f ? 1.f : shaped / in;
            const float attDb = std::max(2.f, -lin2db(atten));
            const float satRate = db2lin(attDb / satReleaseFrames) - 1.f;
            det += (atten - det) * (atten > det ? satRate : 1.f);
            det = std::min(1.f, det);
            if (!std::isfinite(det)) det = 1.f;
            if (envRate < 1.f) gain += (scaled - gain) * envRate;
            else { gain *= envRate; gain = std::min(1.f, gain); }
            const float total = makeup * std::sin((float)(kPi / 2) * gain);
            for (int c = 0; c < mTmp.ch; c++) {
                const int r = (n->pdw - pre + 1024) & 1023;
                n->pd[c][n->pdw] = mTmp.d[c][i];
                o.d[c][i] = n->pd[c][r] * total;
            }
            n->pdw = (n->pdw + 1) & 1023;
        }
    }
    n->compDet = det;
    n->compGain = std::isfinite(gain) ? gain : 1.f;
}

void Graph::convProc(Node *n) {
    Bus &o = n->out[0];
    const int ich = inputChannels(n, 0);
    if (ich == 0) n->quietQ++; else n->quietQ = 0;
    mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
    o.zero(2);
    if (!n->rvOn) return;
    const float damp = n->rvDamp, wet = n->rvWet;
    for (int c = 0; c < 2; c++) {
        const float *in = mTmp.d[mTmp.ch == 2 ? c : 0];
        float *y = o.d[c];
        for (int k = 0; k < 8; k++) {
            std::vector<float> &bf = n->cb[c][k];
            int idx = n->cbi[c][k];
            float st = n->cbs[c][k];
            const float fb = n->rvFb[k];
            const int L = (int)bf.size();
            for (int i = 0; i < Q; i++) {
                const float out = bf[idx];
                st = out * (1.f - damp) + st * damp;
                if (std::fabs(st) < 1e-20f) st = 0;
                bf[idx] = in[i] + st * fb;
                if (++idx >= L) idx = 0;
                y[i] += out;
            }
            n->cbi[c][k] = idx;
            n->cbs[c][k] = st;
        }
        for (int k = 0; k < 4; k++) {
            std::vector<float> &bf = n->ap[c][k];
            int idx = n->api[c][k];
            const int L = (int)bf.size();
            for (int i = 0; i < Q; i++) {
                const float bo = bf[idx];
                const float x = y[i];
                bf[idx] = x + bo * 0.5f;
                y[i] = bo - x;
                if (++idx >= L) idx = 0;
            }
            n->api[c][k] = idx;
        }
        for (int i = 0; i < Q; i++) y[i] *= wet;
    }
}

void Graph::panProc(Node *n) {
    Bus &o = n->out[0];
    const int ich = inputChannels(n, 0);
    mixInputs(n, 0, mTmp, ich == 2 ? 2 : 1);
    params(n, 0);
    const Param &p = n->params[0];
    o.zero(2);
    for (int i = 0; i < Q; i++) {
        const float pan = pv(p, i);
        if (mTmp.ch == 1) {
            const float x = (pan + 1.f) * 0.5f;
            o.d[0][i] = mTmp.d[0][i] * std::cos(x * (float)kPi * 0.5f);
            o.d[1][i] = mTmp.d[0][i] * std::sin(x * (float)kPi * 0.5f);
        } else if (pan <= 0) {
            const float x = pan + 1.f;
            const float gl = std::cos(x * (float)kPi * 0.5f), gr = std::sin(x * (float)kPi * 0.5f);
            o.d[0][i] = mTmp.d[0][i] + mTmp.d[1][i] * gl;
            o.d[1][i] = mTmp.d[1][i] * gr;
        } else {
            const float gl = std::cos(pan * (float)kPi * 0.5f), gr = std::sin(pan * (float)kPi * 0.5f);
            o.d[0][i] = mTmp.d[0][i] * gl;
            o.d[1][i] = mTmp.d[1][i] + mTmp.d[0][i] * gr;
        }
    }
}

bool Graph::collectable(Node *n) const {
    switch (n->type) {
        case NDest: case NMic: return false;
        case NOsc: case NBufSrc: case NConst: return n->ended || !n->started;
        case NDelay: case NConv:                   // ждём, пока затихнет «хвост» (~10 с)
            return n->ins.empty() && n->pins.empty() && n->quietQ * (double)Q > 10.0 * mRateD;
        default:
            return n->ins.empty() && n->pins.empty();
    }
}

void Graph::quantum() {
    // 1. команды
    uint32_t t = mTail.load(std::memory_order_relaxed);
    const uint32_t h = mHead.load(std::memory_order_acquire);
    while (t != h) { exec(mQueue[t & (kQ - 1)]); t++; }
    mTail.store(t, std::memory_order_release);

    mQ++;
    for (int c = 0; c < kMaxCtx; c++) mCtxFrame[c] = mCtx[c].frame.load(std::memory_order_relaxed);
    std::memset(mOut, 0, sizeof(mOut));
    // 2. выходы контекстов и «всегда считаемые» узлы
    for (int c = 0; c < kMaxCtx; c++) {
        Ctx &x = mCtx[c];
        if (!x.running || !x.dest) continue;
        pull(x.dest);
        const Bus &b = x.dest->out[0];
        for (int i = 0; i < Q; i++) { mOut[0][i] += b.d[0][i]; mOut[1][i] += b.d[b.ch == 2 ? 1 : 0][i]; }
    }
    for (size_t i = 0; i < mPullers.size(); i++) {
        Node *p = mPullers[i];
        if (mCtx[p->ctx].running) pull(p);
    }
    for (int i = 0; i < Q; i++) {
        if (!std::isfinite(mOut[0][i])) mOut[0][i] = 0;
        if (!std::isfinite(mOut[1][i])) mOut[1][i] = 0;
    }
    // 3. окончание источников, уборка ненужных узлов
    for (size_t i = 0; i < mAll.size();) {
        Node *n = mAll[i];
        const bool run = mCtx[n->ctx].running;
        if (run && n->renderedQ != mQ && n->type == NDelay) n->quietQ++;
        if (run && isSource(n->type) && n->started && !n->ended && n->type != NMic &&
            mCtxFrame[n->ctx] + Q >= n->stopF) {
            n->ended = true;
            removeOut(n, nullptr, -1, -1);         // молчит навсегда: отключаем от графа
            removePOut(n, nullptr, -1, -1);
            const uint32_t eh = mEHead.load(std::memory_order_relaxed);
            if (eh - mETail.load(std::memory_order_acquire) < kE) {
                mEnded[eh & (kE - 1)] = n->id;
                mEHead.store(eh + 1, std::memory_order_release);
            }
        }
        if (n->orphan && collectable(n)) {
            kill(n);
            mAll[i] = mAll.back();
            mAll.pop_back();
            continue;
        }
        i++;
    }
    for (int c = 0; c < kMaxCtx; c++)
        if (mCtx[c].running) mCtx[c].frame.store(mCtxFrame[c] + Q, std::memory_order_release);
}

} // namespace graph
} // namespace mw
