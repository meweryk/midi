/* Нативный Web Audio для Android-приложения.
   Подключается из native.js только в APK. Подменяет AudioContext объектом с тем же интерфейсом,
   который не считает звук в WebView, а пересылает граф (узлы, связи, расписание параметров)
   в нативный движок C++/Oboe (плагин MwAudio, Graph.cpp). Код страниц при этом не меняется.

   Что считается нативно: Oscillator, Gain, StereoPanner, Delay, BiquadFilter, DynamicsCompressor,
   Convolver (заменён алгоритмическим ревербератором с тем же временем затухания), AudioBufferSource,
   ConstantSource, ChannelMerger/Splitter, Analyser, MediaStreamSource (микрофон),
   ScriptProcessor (только чтение входа — для записи WAV).
   В браузере остаются: OfflineAudioContext (рендер в файл), decodeAudioData (декодирование),
   AudioBuffer — это обычные объекты браузера, поэтому их можно смешивать с нативным графом.
   Отключить: настройка «Нативный звук» в меню или new AudioContext({ mwBrowser: true }). */
(function () {
  'use strict';
  var MW = self.MW = self.MW || {};
  var BrowserCtx = window.AudioContext || window.webkitAudioContext;
  var backend = window.__mwGraphBackend || null;           // для тестов
  var Cap = window.Capacitor;
  var AudioP = null;
  if (!backend) {
    if (!(Cap && Cap.isNativePlatform && Cap.isNativePlatform())) return;
    try { AudioP = (Cap.Plugins && Cap.Plugins.MwAudio) || Cap.registerPlugin('MwAudio'); } catch (e) { return; }
    if (!AudioP) return;
  }
  // Страницы со своим нативным звуком (генератор, Organic Studio, тюнер) и обработчики аудиофайлов:
  // там играет загруженный трек целиком — его выгоднее отдать штатному плееру, чем копировать в движок
  var page = document.documentElement.getAttribute('data-mw-page') ||
    (location.pathname.split('/').pop() || 'index').replace(/\.html?$/, '');
  var EXCLUDE = { index: 1, '': 1, OrganicStudioFinal: 1, tuner: 1, processorG: 1, Spector_bin: 1 };
  if (EXCLUDE[page] && !backend) return;

  var RATE_KEY = 'mw_native_rate';
  var rate = 48000;
  try { rate = +localStorage.getItem(RATE_KEY) || 48000; } catch (e) {}
  if (backend && backend.rate) rate = backend.rate;

  // Частота движка становится известна после запуска; при первом запуске на телефоне не с 48 кГц
  // часы контекстов сразу переводятся на настоящую частоту (иначе время шло бы с ошибкой)
  function setRate(r) {
    r = +r;
    if (!(r >= 8000 && r <= 192000) || r === rate) return;
    rate = r;
    try { localStorage.setItem(RATE_KEY, String(r)); } catch (e) {}
    ctxSlots.forEach(function (c) {
      if (!c || c.sampleRate === r) return;
      var t = c.currentTime;
      c.sampleRate = r;
      c._f = t * r; c._ft = performance.now();
    });
  }

  /* ---------- транспорт ---------- */
  var queue = [], bufQueue = [], flushing = false, started = null;
  function b64(f32) {
    var u8 = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength), s = '';
    for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(s) {
    if (!s) return new Float32Array(0);
    var bin = atob(s), u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Float32Array(u8.buffer, 0, u8.length >> 2);
  }
  function ensureEngine() {
    if (backend) return Promise.resolve();
    if (!started) {
      started = AudioP.start({ background: false }).then(function (info) {
        if (info && info.sampleRate) setRate(info.sampleRate);
        return info;
      }).catch(function (e) { started = null; console.warn('[MW graph] start', e && e.message); });
    }
    return started;
  }
  function cmd(type, a, b, c, d, t, v, w) {
    queue.push(type, a || 0, b || 0, c || 0, d || 0, t || 0, v || 0, w || 0);
    if (!flushing) { flushing = true; Promise.resolve().then(flush); }
  }
  function flush() {
    flushing = false;
    if (!queue.length && !bufQueue.length) return;
    var c = queue, bufs = bufQueue;
    queue = []; bufQueue = [];
    if (backend) { backend.send(c, bufs); return; }
    var enc = bufs.map(function (b) { return { id: b.id, ch: b.ch, len: b.len, rate: b.rate, l: b64(b.l), r: b.r ? b64(b.r) : '' }; });
    ensureEngine().then(function () {
      return AudioP.graph({ c: c, b: enc });
    }).catch(function (e) { console.warn('[MW graph]', e && e.message); });
  }
  MW.graphFlush = flush;

  var nextId = 1;
  var nodeReg = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(function (id) { cmd(13, id); }) : null;
  var bufReg = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(function (id) { cmd(30, id); }) : null;
  var bufIds = new WeakMap();
  function bufferId(buf) {                                   // AudioBuffer браузера → номер в движке
    var id = bufIds.get(buf);
    if (id) return id;
    id = nextId++;
    bufIds.set(buf, id);
    var ch = Math.min(2, buf.numberOfChannels);
    bufQueue.push({ id: id, ch: ch, len: buf.length, rate: buf.sampleRate, l: buf.getChannelData(0).slice(), r: ch > 1 ? buf.getChannelData(1).slice() : null });
    if (bufReg) bufReg.register(buf, id);
    return id;
  }

  /* ---------- контексты и опрос движка ---------- */
  var ctxSlots = [];                                         // индекс → контекст
  var playing = new Map();                                   // источники до окончания (как в браузере, живут сами)
  var analysers = new Set(), taps = new Set();
  var pollBusy = false, pollTimer = 0, lastPoll = 0;
  function anyOpen() { for (var i = 0; i < ctxSlots.length; i++) if (ctxSlots[i] && ctxSlots[i].state !== 'closed') return true; return false; }
  function schedulePoll() {
    if (pollTimer || backend && backend.manual) return;
    pollTimer = setInterval(poll, 20);
  }
  function poll() {
    if (!anyOpen()) { clearInterval(pollTimer); pollTimer = 0; return; }
    if (pollBusy) return;
    // Тишина и никто не ждёт данных — опрашиваем реже (батарея): раз в ~100 мс вместо 20
    var need = playing.size > 0;
    analysers.forEach(function (ref) { var a = ref.deref(); if (a && a._want) need = true; });
    taps.forEach(function (ref) { var t = ref.deref(); if (t && (t.onaudioprocess || t._listeners)) need = true; });
    var nowMs = performance.now();
    if (!need && nowMs - lastPoll < 100) return;
    lastPoll = nowMs;
    pollBusy = true;
    var req = { ctx: [], rings: [], taps: [] };
    ctxSlots.forEach(function (c, i) { if (c && c.state !== 'closed') req.ctx.push(i); });
    analysers.forEach(function (ref) {
      var a = ref.deref();
      if (!a) { analysers.delete(ref); return; }
      if (a._want) { a._want = false; req.rings.push([a._id, a.fftSize]); }
    });
    taps.forEach(function (ref) {
      var t = ref.deref();
      if (!t) { taps.delete(ref); return; }
      if (t.onaudioprocess || t._listeners) req.taps.push(t._id);
    });
    var p = backend ? backend.poll(req) : ensureEngine().then(function () { return AudioP.graphPoll(req); });
    Promise.resolve(p).then(function (r) { if (r) onPoll(r, req); })
      .catch(function (e) { console.warn('[MW graph] poll', e && e.message); })
      .then(function () { pollBusy = false; });
  }
  MW.graphPoll = poll;
  function onPoll(r, req) {
    var now = performance.now();
    if (r.rate && r.rate !== rate) setRate(r.rate);
    var fr = r.frames || {};
    req.ctx.forEach(function (i) {
      var c = ctxSlots[i];
      if (c && fr[i] != null) { c._f = +fr[i]; c._ft = now; }
    });
    (r.ended || []).forEach(function (id) {
      var n = playing.get(id);
      if (!n) return;
      playing.delete(id);
      n._ended();
    });
    var rings = r.rings || {};
    analysers.forEach(function (ref) {
      var a = ref.deref();
      if (a && rings[a._id] != null) a._setData(typeof rings[a._id] === 'string' ? unb64(rings[a._id]) : Float32Array.from(rings[a._id]));
    });
    var td = r.taps || {};
    taps.forEach(function (ref) {
      var t = ref.deref();
      if (t && td[t._id] != null) t._push(typeof td[t._id] === 'string' ? unb64(td[t._id]) : Float32Array.from(td[t._id]));
    });
  }

  function err(name, msg) { try { return new DOMException(msg, name); } catch (e) { var x = new Error(msg); x.name = name; return x; } }
  function num(v, what) {
    v = Number(v);
    if (!isFinite(v)) throw new TypeError('Не конечное число: ' + what);
    return v;
  }

  /* ---------- AudioParam ---------- */
  function NParam(node, idx, def, min, max, kRate) {
    this._n = node; this._i = idx;
    this.defaultValue = def; this.minValue = min; this.maxValue = max;
    this._rate = kRate ? 'k-rate' : 'a-rate';
    // та же модель расписания, что в движке: якорь + события; нужна для чтения .value
    this._v0 = def; this._t0 = 0; this._mode = 0; this._tgt = 0; this._tc = 0; this._ev = []; this._anchorEv = false;
    this._cv = null; this._cS = 0; this._cD = 0;
  }
  NParam.prototype = {
    get automationRate() { return this._rate; },
    set automationRate(v) { if (v === 'a-rate' || v === 'k-rate') this._rate = v; },
    get value() { return this._step(this._n.context.currentTime); },
    set value(v) {
      v = Number(v);
      if (!isFinite(v)) return;
      this._step(this._n.context.currentTime);
      if (!this._ev.length) { this._v0 = v; this._mode = 0; this._t0 = this._n.context.currentTime; this._anchorEv = false; }
      else this._ins({ type: 0, time: this._n.context.currentTime, value: v, insT: this._n.context.currentTime });
      cmd(7, this._n._id, this._i, 0, 0, 0, v, 0);
    },
    _cur: function (t) {
      if (this._mode === 1) return this._tgt + (this._v0 - this._tgt) * Math.exp(-(t - this._t0) / this._tc);
      if (this._mode === 2) {
        var cv = this._cv, x = this._cD > 0 ? (t - this._cS) / this._cD : 1;
        if (x <= 0) return cv[0];
        var p = x * (cv.length - 1), i = Math.floor(p);
        if (i >= cv.length - 1) return cv[cv.length - 1];
        return cv[i] + (cv[i + 1] - cv[i]) * (p - i);
      }
      return this._v0;
    },
    _step: function (t) {
      var ev = this._ev;
      while (ev.length) {
        var e = ev[0];
        if (e.type === 1 || e.type === 2) {
          var ts = this._t0;
          if (!this._anchorEv || this._mode !== 0) ts = Math.max(this._t0, e.insT);
          if (this._mode === 2) ts = Math.max(ts, this._cS + this._cD);
          if (t >= e.time) { this._v0 = e.value; this._t0 = e.time; this._mode = 0; this._anchorEv = true; ev.shift(); continue; }
          if (t < ts) return this._clamp(this._cur(t));
          var vs = this._cur(ts), span = e.time - ts, x = span > 0 ? (t - ts) / span : 1;
          if (e.type === 1) return this._clamp(vs + (e.value - vs) * x);
          if (vs === 0 || (vs > 0) !== (e.value > 0)) return this._clamp(vs);
          return this._clamp(vs * Math.pow(e.value / vs, x));
        }
        if (t < e.time) return this._clamp(this._cur(t));
        var vAt = this._cur(e.time);
        if (e.type === 0) { this._v0 = e.value; this._mode = 0; this._t0 = e.time; }
        else if (e.type === 3) {
          if (e.tc > 0) { this._v0 = vAt; this._tgt = e.value; this._tc = e.tc; this._mode = 1; this._t0 = e.time; }
          else { this._v0 = e.value; this._mode = 0; this._t0 = e.time; }
        } else { this._cv = e.curve; this._cS = e.time; this._cD = e.tc; this._mode = 2; this._t0 = e.time + e.tc; this._v0 = e.curve[e.curve.length - 1]; }
        this._anchorEv = true;
        ev.shift();
      }
      if (this._mode === 2 && t >= this._cS + this._cD) this._mode = 0;
      if (this._mode === 1 && t - this._t0 > this._tc * 30) { this._v0 = this._tgt; this._mode = 0; this._t0 = t; }
      return this._clamp(this._cur(t));
    },
    _clamp: function (v) { return v < this.minValue ? this.minValue : (v > this.maxValue ? this.maxValue : v); },
    _ins: function (e) {
      var ev = this._ev, i = ev.length;
      if (i >= 32) return;                                   // как в движке: не больше 32 событий
      while (i > 0 && ev[i - 1].time > e.time) i--;
      ev.splice(i, 0, e);
    },
    _event: function (type, v, t, tc) {
      var now = this._n.context.currentTime;
      this._step(now);
      this._ins({ type: type, time: t, value: v, tc: tc || 0, insT: now });
      cmd(5, this._n._id, this._i, type, 0, t, v, tc || 0);
      return this;
    },
    setValueAtTime: function (v, t) { v = num(v, 'value'); t = num(t, 'time'); if (t < 0) throw new RangeError('time < 0'); return this._event(0, v, t); },
    linearRampToValueAtTime: function (v, t) { v = num(v, 'value'); t = num(t, 'time'); if (t < 0) throw new RangeError('time < 0'); return this._event(1, v, t); },
    exponentialRampToValueAtTime: function (v, t) {
      v = num(v, 'value'); t = num(t, 'time');
      if (v === 0) throw new RangeError('Экспонента не может идти к 0');
      if (t < 0) throw new RangeError('time < 0');
      return this._event(2, v, t);
    },
    setTargetAtTime: function (v, t, tc) {
      v = num(v, 'value'); t = num(t, 'time'); tc = num(tc, 'timeConstant');
      if (t < 0 || tc < 0) throw new RangeError('time < 0');
      return this._event(3, v, t, tc);
    },
    setValueCurveAtTime: function (values, t, dur) {
      t = num(t, 'time'); dur = num(dur, 'duration');
      var n = values.length;
      if (n < 2) throw err('InvalidStateError', 'Кривая короче 2 точек');
      if (dur <= 0 || t < 0) throw new RangeError('duration <= 0');
      var arr = new Float32Array(n);
      for (var i = 0; i < n; i++) { arr[i] = num(values[i], 'curve'); }
      if (n > 16384) {                                     // движок принимает до 16384 точек: прореживаем
        var m = 16384, out = new Float32Array(m);
        for (var k = 0; k < m; k++) out[k] = arr[Math.round(k * (n - 1) / (m - 1))];
        arr = out; n = m;
      }
      var now = this._n.context.currentTime;
      this._step(now);
      this._ins({ type: 4, time: t, tc: dur, curve: arr, insT: now });
      queue.push(17, this._n._id, this._i, n, 0, t, dur, 0);
      for (var j = 0; j < n; j++) queue.push(arr[j]);
      if (!flushing) { flushing = true; Promise.resolve().then(flush); }
      return this;
    },
    cancelScheduledValues: function (t) {
      t = num(t, 'time');
      this._ev = this._ev.filter(function (e) { return e.time < t; });
      cmd(6, this._n._id, this._i, 0, 0, t);
      return this;
    },
    cancelAndHoldAtTime: function (t) {
      t = num(t, 'time');
      var now = this._n.context.currentTime;
      this._step(now);
      // значение в момент t — по копии состояния
      var c = Object.create(NParam.prototype);
      for (var k in this) if (Object.prototype.hasOwnProperty.call(this, k)) c[k] = this[k];
      c._ev = this._ev.slice();
      var v = c._step(t);
      var first = -1;
      for (var i = 0; i < this._ev.length; i++) if (this._ev[i].time >= t) { first = i; break; }
      if (first >= 0) {
        var e = this._ev[first];
        this._ev.length = first;
        if (e.type === 1 || e.type === 2) this._ins({ type: e.type, time: t, value: v, insT: e.insT });
        else this._ins({ type: 0, time: t, value: v, insT: now });
      } else this._ins({ type: 0, time: t, value: v, insT: now });
      cmd(18, this._n._id, this._i, 0, 0, t);
      return this;
    }
  };

  /* ---------- узлы ---------- */
  var TYPES = { dest: 0, osc: 1, gain: 2, pan: 3, merger: 4, splitter: 5, delay: 6, biquad: 7, comp: 8, conv: 9, buf: 10, analyser: 11, mic: 12, tap: 13, constant: 14 };
  function NNode(ctx, type, nIn, nOut, extra) {
    if (ctx.state === 'closed') throw err('InvalidStateError', 'Контекст закрыт');
    this.context = ctx;
    this._id = nextId++;
    this.numberOfInputs = nIn;
    this.numberOfOutputs = nOut;
    this._cc = 2; this._ccm = 'max'; this._ci = 'speakers';
    this._listeners = null;
    cmd(1, this._id, TYPES[type], ctx._idx, (nIn & 0xff) | ((nOut & 0xff) << 8), extra || 0);
    if (nodeReg && type !== 'dest') nodeReg.register(this, this._id);
  }
  NNode.prototype = {
    get channelCount() { return this._cc; },
    set channelCount(v) { v = v | 0; if (v >= 1 && v <= 32) { this._cc = v; this._syncCh(); } },
    get channelCountMode() { return this._ccm; },
    set channelCountMode(v) { this._ccm = v; this._syncCh(); },
    get channelInterpretation() { return this._ci; },
    set channelInterpretation(v) { this._ci = v; },
    _syncCh: function () { cmd(22, this._id, this._ccm === 'explicit' ? Math.min(2, this._cc) : 0); },
    connect: function (dest, output, input) {
      output = output | 0; input = input | 0;
      if (dest instanceof NParam) {
        if (dest._n.context !== this.context) throw err('InvalidAccessError', 'Другой контекст');
        cmd(3, this._id, dest._n._id, output, dest._i);
        return undefined;
      }
      if (!dest || !(dest instanceof NNode)) {
        if (dest && typeof dest.connect === 'function') return dest;   // заглушки (например, AudioWorkletNode)
        throw err('InvalidAccessError', 'Нельзя соединить с этим объектом');
      }
      if (dest.context !== this.context) throw err('InvalidAccessError', 'Другой контекст');
      if (output >= this.numberOfOutputs || input >= dest.numberOfInputs) throw err('IndexSizeError', 'Нет такого входа/выхода');
      cmd(2, this._id, dest._id, output, input);
      return dest;
    },
    disconnect: function (a, b, c) {
      if (a === undefined) { cmd(4, this._id, 0, -1, -1); return; }
      if (typeof a === 'number') { cmd(4, this._id, 0, a | 0, -1); return; }
      if (a instanceof NParam) { cmd(19, this._id, a._n._id, b === undefined ? -1 : b | 0, a._i); return; }
      if (a instanceof NNode) { cmd(4, this._id, a._id, b === undefined ? -1 : b | 0, c === undefined ? -1 : c | 0); }
    },
    addEventListener: function (type, fn) {
      if (typeof fn !== 'function' && !(fn && fn.handleEvent)) return;
      (this._listeners = this._listeners || {})[type] = (this._listeners[type] || []).concat([fn]);
    },
    removeEventListener: function (type, fn) {
      if (!this._listeners || !this._listeners[type]) return;
      this._listeners[type] = this._listeners[type].filter(function (f) { return f !== fn; });
    },
    dispatchEvent: function (ev) {
      var h = this['on' + ev.type];
      try { if (typeof h === 'function') h.call(this, ev); } catch (e) { console.error(e); }
      var ls = this._listeners && this._listeners[ev.type];
      if (ls) ls.slice().forEach(function (f) {
        try { typeof f === 'function' ? f.call(this, ev) : f.handleEvent(ev); } catch (e) { console.error(e); }
      }, this);
      return true;
    }
  };
  function inherit(C) {
    C.prototype = Object.create(NNode.prototype);
    C.prototype.constructor = C;
    for (var i = 1; i < arguments.length; i++) {
      var props = arguments[i];
      Object.getOwnPropertyNames(props).forEach(function (k) {
        Object.defineProperty(C.prototype, k, Object.getOwnPropertyDescriptor(props, k));
      });
    }
    return C;
  }
  function P(node, idx, def, min, max, k) { return new NParam(node, idx, def, min, max, k); }
  var NYQ = function (ctx) { return ctx.sampleRate / 2; };

  function Dest(ctx) { NNode.call(this, ctx, 'dest', 1, 0); this.maxChannelCount = 2; }
  inherit(Dest);

  // источники: start/stop/onended
  var sourceProps = {
    start: function (when, offset, duration) {
      if (this._started) throw err('InvalidStateError', 'start() уже вызывался');
      when = when === undefined ? 0 : num(when, 'when');
      if (when < 0) throw new RangeError('when < 0');
      this._started = true;
      playing.set(this._id, this);
      cmd(9, this._id, 0, 0, 0, when, offset === undefined ? 0 : Math.max(0, +offset || 0),
        duration === undefined ? -1 : Math.max(0, +duration || 0));
    },
    stop: function (when) {
      if (!this._started) throw err('InvalidStateError', 'stop() до start()');
      when = when === undefined ? 0 : num(when, 'when');
      if (when < 0) throw new RangeError('when < 0');
      if (this._endedFired) return;
      cmd(10, this._id, 0, 0, 0, when);
    },
    _ended: function () {
      if (this._endedFired) return;
      this._endedFired = true;
      var ev;
      try { ev = new Event('ended'); } catch (e) { ev = { type: 'ended' }; }
      try { Object.defineProperty(ev, 'target', { value: this }); } catch (e) {}
      this.dispatchEvent(ev);
    }
  };

  var WAVES = { sine: 0, square: 1, sawtooth: 2, triangle: 3 };
  function Osc(ctx, o) {
    NNode.call(this, ctx, 'osc', 0, 1);
    this.frequency = P(this, 0, 440, -NYQ(ctx), NYQ(ctx));
    this.detune = P(this, 1, 0, -153600, 153600);
    this._type = 'sine';
    this.onended = null;
    if (o) {
      if (o.type) this.type = o.type;
      if (o.frequency != null) this.frequency.value = o.frequency;
      if (o.detune != null) this.detune.value = o.detune;
      if (o.periodicWave) this.setPeriodicWave(o.periodicWave);
    }
  }
  inherit(Osc, {
    get type() { return this._type; },
    set type(t) {
      if (WAVES[t] == null) { if (t === 'custom') throw err('InvalidStateError', 'custom — через setPeriodicWave'); return; }
      this._type = t; cmd(8, this._id, WAVES[t]);
    },
    setPeriodicWave: function (w) {
      // Простейшее приближение: волна выбирается по преобладающим гармоникам
      var t = (w && w._mwType) || 'sine';
      this._type = 'custom'; cmd(8, this._id, WAVES[t] || 0);
    }
  }, sourceProps);

  function Gain(ctx, o) {
    NNode.call(this, ctx, 'gain', 1, 1);
    this.gain = P(this, 0, 1, -3.4028234663852886e38, 3.4028234663852886e38);
    if (o && o.gain != null) this.gain.value = o.gain;
  }
  inherit(Gain);

  function Pan(ctx, o) {
    NNode.call(this, ctx, 'pan', 1, 1);
    this.pan = P(this, 0, 0, -1, 1);
    this._ccm = 'clamped-max';
    if (o && o.pan != null) this.pan.value = o.pan;
  }
  inherit(Pan);

  function Delay(ctx, maxDelay) {
    maxDelay = maxDelay === undefined ? 1 : num(maxDelay, 'maxDelayTime');
    if (maxDelay <= 0 || maxDelay >= 180) throw err('NotSupportedError', 'maxDelayTime вне (0, 180)');
    NNode.call(this, ctx, 'delay', 1, 1, maxDelay);
    this.delayTime = P(this, 0, 0, 0, maxDelay);
  }
  inherit(Delay);

  var FTYPES = { lowpass: 0, highpass: 1, bandpass: 2, lowshelf: 3, highshelf: 4, peaking: 5, notch: 6, allpass: 7 };
  function Biquad(ctx, o) {
    NNode.call(this, ctx, 'biquad', 1, 1);
    this.frequency = P(this, 0, 350, 0, NYQ(ctx));
    this.detune = P(this, 1, 0, -153600, 153600);
    this.Q = P(this, 2, 1, -3.4028234663852886e38, 3.4028234663852886e38);
    this.gain = P(this, 3, 0, -3.4028234663852886e38, 1541);
    this._type = 'lowpass';
    if (o) ['type'].concat(['frequency', 'detune', 'Q', 'gain']).forEach(function (k) {
      if (o[k] == null) return;
      if (k === 'type') this.type = o.type; else this[k].value = o[k];
    }, this);
  }
  inherit(Biquad, {
    get type() { return this._type; },
    set type(t) { if (FTYPES[t] == null) return; this._type = t; cmd(8, this._id, FTYPES[t]); },
    getFrequencyResponse: function (freqs, mag, phase) {
      var sr = this.context.sampleRate, ft = FTYPES[this._type];
      var f0 = this.frequency.value * Math.pow(2, this.detune.value / 1200), q = this.Q.value, g = this.gain.value;
      f0 = Math.max(1, Math.min(sr / 2 * 0.9999, f0));
      var w0 = 2 * Math.PI * f0 / sr, cw = Math.cos(w0), sw = Math.sin(w0), A = Math.pow(10, g / 40), al, b0, b1, b2, a0, a1, a2;
      if (ft <= 1) {
        al = sw / (2 * Math.pow(10, q / 20));
        if (ft === 0) { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; } else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
        a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
      } else if (ft === 3 || ft === 4) {
        al = sw / 2 * Math.SQRT2; var sa = 2 * Math.sqrt(A) * al;
        if (ft === 3) { b0 = A * ((A + 1) - (A - 1) * cw + sa); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - sa); a0 = (A + 1) + (A - 1) * cw + sa; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - sa; }
        else { b0 = A * ((A + 1) + (A - 1) * cw + sa); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - sa); a0 = (A + 1) - (A - 1) * cw + sa; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - sa; }
      } else {
        al = sw / (2 * Math.max(1e-4, q));
        if (ft === 2) { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
        else if (ft === 5) { b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A; }
        else if (ft === 6) { b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
        else { b0 = 1 - al; b1 = -2 * cw; b2 = 1 + al; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
      }
      for (var i = 0; i < freqs.length; i++) {
        var f = freqs[i];
        if (!(f >= 0 && f <= sr / 2)) { mag[i] = NaN; if (phase) phase[i] = NaN; continue; }
        var w = 2 * Math.PI * f / sr, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
        var nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2), dr = a0 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
        var dd = dr * dr + di * di, re = (nr * dr + ni * di) / dd, im = (ni * dr - nr * di) / dd;
        mag[i] = Math.sqrt(re * re + im * im);
        if (phase) phase[i] = Math.atan2(im, re);
      }
    }
  });

  function Comp(ctx, o) {
    NNode.call(this, ctx, 'comp', 1, 1);
    this.threshold = P(this, 0, -24, -100, 0, true);
    this.knee = P(this, 1, 30, 0, 40, true);
    this.ratio = P(this, 2, 12, 1, 20, true);
    this.attack = P(this, 3, 0.003, 0, 1, true);
    this.release = P(this, 4, 0.25, 0, 1, true);
    this.reduction = 0;
    this._ccm = 'clamped-max';
    if (o) ['threshold', 'knee', 'ratio', 'attack', 'release'].forEach(function (k) { if (o[k] != null) this[k].value = o[k]; }, this);
  }
  inherit(Comp);

  // Свёртка → ревербератор: из импульса берём время затухания (RT60) и общий уровень
  function irStats(buf, normalize) {
    var ch = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
    var power = 0, sums = [];
    for (var c = 0; c < ch; c++) {
      var d = buf.getChannelData(c), s = 0;
      for (var i = 0; i < len; i++) s += d[i] * d[i];
      sums.push(s); power += s;
    }
    var scale = 1;
    if (normalize) {                                         // как в Chromium (Reverb::CalculateNormalizationScale)
      var pw = Math.sqrt(power / (ch * len));
      if (!isFinite(pw) || pw < 0.000125) pw = 0.000125;
      scale = (1 / pw) * 0.00125 * (44100 / sr);
      if (ch === 4) scale *= 0.5;
    }
    var mean = 0;
    for (var k = 0; k < sums.length; k++) mean += sums[k];
    mean /= Math.max(1, sums.length);
    var wet = scale * Math.sqrt(mean);
    // Кривая затухания Шрёдера по первому каналу
    var d0 = buf.getChannelData(0), edc = new Float64Array(len), acc = 0;
    for (var j = len - 1; j >= 0; j--) { acc += d0[j] * d0[j]; edc[j] = acc; }
    var total = edc[0] || 1e-12, t5 = -1, t25 = -1, t35 = -1;
    for (var m = 0; m < len; m++) {
      var db = 10 * Math.log10(edc[m] / total + 1e-30);
      if (t5 < 0 && db <= -5) t5 = m;
      if (t25 < 0 && db <= -25) t25 = m;
      if (t35 < 0 && db <= -35) { t35 = m; break; }
    }
    var rt;
    if (t5 >= 0 && t35 > t5) rt = 2 * (t35 - t5) / sr;
    else if (t5 >= 0 && t25 > t5) rt = 3 * (t25 - t5) / sr;
    else rt = len / sr;
    // затухание ВЧ: насколько «гладкий» хвост (доля энергии разностей во второй половине)
    var half = len >> 1, eD = 0, eS = 0;
    for (var q = half + 1; q < len; q++) { var df = d0[q] - d0[q - 1]; eD += df * df; eS += d0[q] * d0[q]; }
    var bright = eS > 0 ? Math.min(2, eD / eS) : 1;           // белый шум ≈ 2, тёмный хвост → 0
    var damp = Math.max(0, Math.min(0.7, 0.5 - 0.25 * bright + 0.2));
    return { rt: Math.max(0.05, Math.min(30, rt)), wet: wet, damp: damp };
  }
  function Conv(ctx, o) {
    NNode.call(this, ctx, 'conv', 1, 1);
    this._buf = null;
    this.normalize = !(o && o.disableNormalization);
    this._ccm = 'clamped-max';
    if (o && o.buffer) this.buffer = o.buffer;
  }
  inherit(Conv, {
    get buffer() { return this._buf; },
    set buffer(b) {
      this._buf = b || null;
      if (!b) { cmd(14, this._id, 0, 0, 0, 1, 0, 0.3); return; }
      var s = irStats(b, this.normalize);
      cmd(14, this._id, 0, 0, 0, s.rt, s.wet, s.damp);
    }
  });

  function BufSrc(ctx, o) {
    NNode.call(this, ctx, 'buf', 0, 1);
    this.playbackRate = P(this, 0, 1, -3.4028234663852886e38, 3.4028234663852886e38, true);
    this.detune = P(this, 1, 0, -3.4028234663852886e38, 3.4028234663852886e38, true);
    this._buf = null; this._loop = false; this._ls = 0; this._le = 0;
    this.onended = null;
    if (o) {
      if (o.buffer) this.buffer = o.buffer;
      if (o.loop) this.loop = true;
      if (o.loopStart) this.loopStart = o.loopStart;
      if (o.loopEnd) this.loopEnd = o.loopEnd;
      if (o.playbackRate != null) this.playbackRate.value = o.playbackRate;
      if (o.detune != null) this.detune.value = o.detune;
    }
  }
  inherit(BufSrc, {
    get buffer() { return this._buf; },
    set buffer(b) {
      if (!b) return;
      if (this._buf) throw err('InvalidStateError', 'buffer уже задан');
      this._buf = b;
      cmd(11, this._id, bufferId(b));
    },
    get loop() { return this._loop; },
    set loop(v) { this._loop = !!v; this._syncLoop(); },
    get loopStart() { return this._ls; },
    set loopStart(v) { this._ls = Math.max(0, +v || 0); this._syncLoop(); },
    get loopEnd() { return this._le; },
    set loopEnd(v) { this._le = Math.max(0, +v || 0); this._syncLoop(); },
    _syncLoop: function () { cmd(12, this._id, this._loop ? 1 : 0, 0, 0, this._ls, this._le); }
  }, sourceProps);

  function Const(ctx, o) {
    NNode.call(this, ctx, 'constant', 0, 1);
    this.offset = P(this, 0, 1, -3.4028234663852886e38, 3.4028234663852886e38);
    this.onended = null;
    if (o && o.offset != null) this.offset.value = o.offset;
  }
  inherit(Const, sourceProps);

  function Merger(ctx, n) {
    n = n === undefined ? 6 : n | 0;
    if (n < 1 || n > 32) throw err('IndexSizeError', 'numberOfInputs');
    NNode.call(this, ctx, 'merger', n, 1);
  }
  inherit(Merger);
  function Splitter(ctx, n) {
    n = n === undefined ? 6 : n | 0;
    if (n < 1 || n > 32) throw err('IndexSizeError', 'numberOfOutputs');
    NNode.call(this, ctx, 'splitter', 1, Math.min(n, 8));
    this.numberOfOutputs = n;
  }
  inherit(Splitter, {
    connect: function (dest, output, input) {
      if ((output | 0) >= 8) return dest;                    // выходы 8+ всегда молчат
      return NNode.prototype.connect.call(this, dest, output, input);
    }
  });

  // Анализатор: данные приходят из движка при каждом опросе (раз в ~20 мс), спектр считается здесь
  function fftMag(re, im) {
    var n = re.length, i, j = 0, k;
    for (i = 1; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var len = 2; len <= n; len <<= 1) {
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < len / 2; k++) {
          var ar = re[i + k + len / 2], ai = im[i + k + len / 2];
          var br = ar * cr - ai * ci, bi = ar * ci + ai * cr;
          re[i + k + len / 2] = re[i + k] - br; im[i + k + len / 2] = im[i + k] - bi;
          re[i + k] += br; im[i + k] += bi;
          var ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }
  function Analyser(ctx, o) {
    NNode.call(this, ctx, 'analyser', 1, 1);
    this._fft = 2048; this.minDecibels = -100; this.maxDecibels = -30; this.smoothingTimeConstant = 0.8;
    this._td = new Float32Array(2048); this._seq = 0; this._fseq = -1; this._mag = null; this._db = null; this._want = true;
    analysers.add(new WeakRef(this));
    if (o) ['fftSize', 'minDecibels', 'maxDecibels', 'smoothingTimeConstant'].forEach(function (k) { if (o[k] != null) this[k] = o[k]; }, this);
  }
  inherit(Analyser, {
    get fftSize() { return this._fft; },
    set fftSize(v) {
      v = v | 0;
      if (v < 32 || v > 32768 || (v & (v - 1))) throw err('IndexSizeError', 'fftSize');
      this._fft = v; this._td = new Float32Array(v); this._mag = null; this._want = true;
    },
    get frequencyBinCount() { return this._fft / 2; },
    _setData: function (d) {
      var n = this._fft;
      if (d.length >= n) this._td.set(d.subarray(d.length - n));
      else { this._td.copyWithin(0, d.length); this._td.set(d, n - d.length); }
      this._seq++;
    },
    _spectrum: function () {
      this._want = true;
      if (this._fseq === this._seq && this._db) return this._db;
      this._fseq = this._seq;
      var n = this._fft, re = new Float64Array(n), im = new Float64Array(n), td = this._td;
      for (var i = 0; i < n; i++) {
        var w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / n) + 0.08 * Math.cos(4 * Math.PI * i / n);   // окно Блэкмана
        re[i] = td[i] * w;
      }
      fftMag(re, im);
      var half = n / 2, tau = Math.max(0, Math.min(1, +this.smoothingTimeConstant || 0));
      if (!this._mag || this._mag.length !== half) this._mag = new Float32Array(half);
      if (!this._db || this._db.length !== half) this._db = new Float32Array(half);
      for (var k = 0; k < half; k++) {
        var m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / n;
        var s = tau * this._mag[k] + (1 - tau) * m;
        if (!isFinite(s)) s = 0;
        this._mag[k] = s;
        this._db[k] = s > 0 ? 20 * Math.log10(s) : -Infinity;
      }
      return this._db;
    },
    getFloatTimeDomainData: function (arr) {
      this._want = true;
      var n = Math.min(arr.length, this._fft);
      for (var i = 0; i < n; i++) arr[i] = this._td[i];
    },
    getByteTimeDomainData: function (arr) {
      this._want = true;
      var n = Math.min(arr.length, this._fft);
      for (var i = 0; i < n; i++) { var v = Math.floor(128 * (1 + this._td[i])); arr[i] = v < 0 ? 0 : (v > 255 ? 255 : v); }
    },
    getFloatFrequencyData: function (arr) {
      var db = this._spectrum(), n = Math.min(arr.length, db.length);
      for (var i = 0; i < n; i++) arr[i] = db[i];
    },
    getByteFrequencyData: function (arr) {
      var db = this._spectrum(), n = Math.min(arr.length, db.length), mn = this.minDecibels, rg = this.maxDecibels - mn;
      for (var i = 0; i < n; i++) { var v = Math.floor(255 / rg * (db[i] - mn)); arr[i] = v < 0 || !isFinite(v) ? 0 : (v > 255 ? 255 : v); }
    }
  });

  // ScriptProcessor: только чтение входа (страницы пишут его в WAV); выход молчит
  function Tap(ctx, size, inCh) {
    size = size | 0 || 4096;
    if ([256, 512, 1024, 2048, 4096, 8192, 16384].indexOf(size) < 0) throw err('IndexSizeError', 'bufferSize');
    NNode.call(this, ctx, 'tap', 1, 1);
    this.bufferSize = size;
    this._inCh = Math.max(1, Math.min(2, inCh === undefined ? 2 : inCh | 0));
    this.onaudioprocess = null;
    this._acc = []; this._accN = 0; this._played = 0;
    taps.add(new WeakRef(this));
  }
  inherit(Tap, {
    _push: function (d) {
      var frames = d.length >> 1;
      if (!frames) return;
      this._acc.push(d); this._accN += frames;
      var size = this.bufferSize;
      while (this._accN >= size) {
        var ib = new AudioBuffer({ length: size, numberOfChannels: this._inCh, sampleRate: this.context.sampleRate });
        var ob = new AudioBuffer({ length: size, numberOfChannels: this._inCh, sampleRate: this.context.sampleRate });
        var L = ib.getChannelData(0), R = this._inCh > 1 ? ib.getChannelData(1) : null, w = 0;
        while (w < size) {
          var head = this._acc[0], hf = head.length >> 1, take = Math.min(hf, size - w);
          for (var i = 0; i < take; i++) {
            if (R) { L[w + i] = head[i * 2]; R[w + i] = head[i * 2 + 1]; }
            else L[w + i] = 0.5 * (head[i * 2] + head[i * 2 + 1]);
          }
          w += take;
          if (take === hf) this._acc.shift(); else this._acc[0] = head.subarray(take * 2);
        }
        this._accN -= size;
        var ev = { type: 'audioprocess', inputBuffer: ib, outputBuffer: ob, playbackTime: this._played / this.context.sampleRate, target: this };
        this._played += size;
        this.dispatchEvent(ev);
      }
    }
  });

  function Mic(ctx, stream) {
    NNode.call(this, ctx, 'mic', 0, 1);
    this.mediaStream = stream;
    this._micOn();
  }
  // Полное отключение узла выключает и сам микрофон телефона, если он больше никому не нужен
  var mics = new Set();
  inherit(Mic, {
    _micOn: function () {
      if (mics.has(this._id)) return;
      mics.add(this._id);
      if (AudioP && mics.size === 1) AudioP.startInput().catch(function (e) { console.warn('[MW graph] mic', e && e.message); });
    },
    connect: function (dest, output, input) {
      this._micOn();
      return NNode.prototype.connect.call(this, dest, output, input);
    },
    disconnect: function (a, b, c) {
      NNode.prototype.disconnect.call(this, a, b, c);
      if (a === undefined && mics.delete(this._id) && !mics.size && AudioP) AudioP.stopInput().catch(function () {});
    }
  });

  /* ---------- AudioContext ---------- */
  function NativeAudioContext(opts) {
    var idx = -1;
    for (var i = 0; i < 16; i++) if (!ctxSlots[i] || ctxSlots[i].state === 'closed') { idx = i; break; }
    if (idx < 0) throw err('NotSupportedError', 'Слишком много AudioContext');
    ctxSlots[idx] = this;
    this._idx = idx;
    this._state = 'running';
    this._f = 0; this._ft = performance.now(); this._last = 0;
    this.sampleRate = rate;
    this.baseLatency = 0.01;
    this.outputLatency = 0.02;
    this.onstatechange = null;
    this._listeners = null;
    this.audioWorklet = undefined;                           // страницы переходят на запасной путь без AudioWorklet
    this.listener = { positionX: {}, positionY: {}, positionZ: {}, setPosition: function () {}, setOrientation: function () {} };
    this.__mwNative = true;
    cmd(21, idx);
    this.destination = new Dest(this);
    cmd(16, idx, 1);
    ensureEngine();
    schedulePoll();
    MW._graphLive && MW._graphLive(this, true);
  }
  NativeAudioContext.prototype = {
    get state() { return this._state; },
    get currentTime() {
      var f;
      if (backend && backend.clock) f = backend.clock(this._idx);
      else {
        f = this._f;
        if (this._state === 'running') f += Math.min(5, (performance.now() - this._ft) / 1000) * this.sampleRate;
      }
      var t = Math.floor(f / 128) * 128 / this.sampleRate;     // как в браузере: шаг 128 кадров
      if (t < this._last) t = this._last;
      this._last = t;
      return t;
    },
    _setState: function (s) {
      if (this._state === s) return;
      this._state = s;
      var ev;
      try { ev = new Event('statechange'); } catch (e) { ev = { type: 'statechange' }; }
      NNode.prototype.dispatchEvent.call(this, ev);
      MW._graphLive && MW._graphLive(this, s === 'running');
    },
    addEventListener: NNode.prototype.addEventListener,
    removeEventListener: NNode.prototype.removeEventListener,
    dispatchEvent: NNode.prototype.dispatchEvent,
    resume: function () {
      if (this._state === 'closed') return Promise.reject(err('InvalidStateError', 'Контекст закрыт'));
      cmd(16, this._idx, 1);
      this._ft = performance.now();
      this._setState('running');
      return Promise.resolve(ensureEngine()).then(function () {});
    },
    suspend: function () {
      if (this._state === 'closed') return Promise.reject(err('InvalidStateError', 'Контекст закрыт'));
      cmd(16, this._idx, 0);
      this._f = this.currentTime * this.sampleRate;
      this._setState('suspended');
      return Promise.resolve();
    },
    close: function () {
      if (this._state === 'closed') return Promise.resolve();
      cmd(15, this._idx);
      this._setState('closed');
      return Promise.resolve();
    },
    getOutputTimestamp: function () { return { contextTime: this.currentTime, performanceTime: performance.now() }; },
    createGain: function () { return new Gain(this); },
    createOscillator: function () { return new Osc(this); },
    createStereoPanner: function () { return new Pan(this); },
    createDelay: function (m) { return new Delay(this, m); },
    createBiquadFilter: function () { return new Biquad(this); },
    createDynamicsCompressor: function () { return new Comp(this); },
    createConvolver: function () { return new Conv(this); },
    createBufferSource: function () { return new BufSrc(this); },
    createConstantSource: function () { return new Const(this); },
    createChannelMerger: function (n) { return new Merger(this, n); },
    createChannelSplitter: function (n) { return new Splitter(this, n); },
    createAnalyser: function () { return new Analyser(this); },
    createScriptProcessor: function (size, inCh) { return new Tap(this, size, inCh); },
    createMediaStreamSource: function (s) { return new Mic(this, s); },
    createMediaElementSource: function () { throw err('NotSupportedError', 'В нативном звуке плеер подключается иначе'); },
    createPeriodicWave: function (real, imag) {
      // Грубое приближение: какая стандартная волна ближе всего
      var r = real || [], im = imag || [], h = [];
      for (var i = 1; i < Math.min(8, Math.max(r.length, im.length)); i++) h[i] = Math.hypot(r[i] || 0, im[i] || 0);
      var t = 'sine';
      if ((h[2] || 0) > 0.2 * (h[1] || 1)) t = 'sawtooth';
      else if ((h[3] || 0) > 0.2 * (h[1] || 1)) t = 'square';
      return { _mwType: t };
    },
    createBuffer: function (ch, len, sr) { return new AudioBuffer({ numberOfChannels: ch, length: len, sampleRate: sr }); },
    decodeAudioData: function (data, ok, fail) {
      var off;
      try { off = new OfflineAudioContext(1, 1, this.sampleRate); } catch (e) { off = null; }
      var p = off ? off.decodeAudioData(data) : Promise.reject(err('NotSupportedError', 'decodeAudioData'));
      return p.then(function (b) { if (ok) ok(b); return b; }, function (e) { if (fail) fail(e); throw e; });
    }
  };

  // Конструкторы узлов (new GainNode(ctx, {...})) для нативного контекста
  function wrapCtor(name, make) {
    var Orig = window[name];
    if (!Orig) return;
    var W = function (ctx, o) {
      if (ctx && ctx.__mwNative) return make(ctx, o || {});
      return new Orig(ctx, o);
    };
    W.prototype = Orig.prototype;
    window[name] = W;
  }
  wrapCtor('GainNode', function (c, o) { return new Gain(c, o); });
  wrapCtor('OscillatorNode', function (c, o) { return new Osc(c, o); });
  wrapCtor('StereoPannerNode', function (c, o) { return new Pan(c, o); });
  wrapCtor('DelayNode', function (c, o) { var d = new Delay(c, o.maxDelayTime); if (o.delayTime != null) d.delayTime.value = o.delayTime; return d; });
  wrapCtor('BiquadFilterNode', function (c, o) { return new Biquad(c, o); });
  wrapCtor('DynamicsCompressorNode', function (c, o) { return new Comp(c, o); });
  wrapCtor('ConvolverNode', function (c, o) { return new Conv(c, o); });
  wrapCtor('AudioBufferSourceNode', function (c, o) { return new BufSrc(c, o); });
  wrapCtor('ConstantSourceNode', function (c, o) { return new Const(c, o); });
  wrapCtor('AnalyserNode', function (c, o) { return new Analyser(c, o); });
  wrapCtor('ChannelMergerNode', function (c, o) { return new Merger(c, o.numberOfInputs); });
  wrapCtor('ChannelSplitterNode', function (c, o) { return new Splitter(c, o.numberOfOutputs); });
  wrapCtor('MediaStreamAudioSourceNode', function (c, o) { return new Mic(c, o.mediaStream); });

  /* ---------- подмена AudioContext ---------- */
  function nativeWanted(opts) {
    if (opts && opts.mwBrowser) return false;
    if (backend) return true;
    try { return !MW.audioSettings || MW.audioSettings.get().native !== false; } catch (e) { return true; }
  }
  function MWContext(opts) {
    if (nativeWanted(opts)) return new NativeAudioContext(opts);
    var o = {};
    if (opts) for (var k in opts) if (k !== 'mwBrowser') o[k] = opts[k];
    return new BrowserCtx(o);
  }
  MWContext.prototype = BrowserCtx ? BrowserCtx.prototype : NativeAudioContext.prototype;
  window.AudioContext = MWContext;
  window.webkitAudioContext = MWContext;
  MW.NativeAudioContext = NativeAudioContext;
  MW.graphActive = true;

  // Новая страница — чистый граф (узлы прошлой страницы не звучат и не занимают память)
  cmd(20);
  window.addEventListener('pagehide', function () { cmd(20); flush(); });
})();
