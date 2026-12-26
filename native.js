/* Мост к возможностям телефона и общие настройки звука (для всех страниц).
   Подключается в <head> сразу после splash.js:  <script src="native.js"></script>  ("../native.js" в container)

   На сайте (PWA) работает только то, что умеет браузер:
     - MW.audioSettings: выбор буфера Web Audio (меньше задержка ↔ без треска);
     - MW.saveFile(name, blob|text): скачивание файла;
     - MW.data.exportAll() / importFile(file): перенос пресетов файлом между ПК, телефоном и приложением.
   В Android-приложении (APK) дополнительно:
     - MW.native.audio — нативный синтезатор и анализ микрофона (C++/Oboe, плагин MwAudio);
     - весь Web Audio страниц (AudioContext) считается в нативном движке — см. native-webaudio.js;
     - копия всех пресетов в SQLite (плагин MwStore), восстанавливается сама, если WebView очистили;
     - сохранение файлов в «Загрузки/MIDI Bells» вместо скачивания (WebView не умеет <a download>);
     - звук продолжает играть при выключенном экране. */
(function () {
  'use strict';
  var MW = self.MW = self.MW || {};
  var Cap = window.Capacitor;
  var isApp = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());
  MW.isApp = isApp;

  function plugin(name) {
    if (!isApp) return null;
    try { return (Cap.Plugins && Cap.Plugins[name]) || (Cap.registerPlugin ? Cap.registerPlugin(name) : null); }
    catch (e) { return null; }
  }
  var AudioP = plugin('MwAudio');
  var StoreP = plugin('MwStore');
  var LS = null;
  try { LS = window.localStorage; } catch (e) {}

  /* ===================== Настройки звука ===================== */
  var SET_KEY = 'mw_audio_settings_v1';
  // Страницы, где важна мгновенная реакция на касание (играете сами)
  var INTERACTIVE = ['Handpan_Acoustic_Simulator_432Hz', 'kolokol0018', 'OrganicStudioFinal'];
  var defaults = { latency: 'auto', native: true };
  function readSettings() {
    try {
      var s = JSON.parse((LS && LS.getItem(SET_KEY)) || '{}');
      return {
        latency: ['auto', 'interactive', 'balanced', 'playback'].indexOf(s.latency) >= 0 ? s.latency : defaults.latency,
        native: typeof s.native === 'boolean' ? s.native : defaults.native
      };
    } catch (e) { return { latency: defaults.latency, native: defaults.native }; }
  }
  MW.audioSettings = {
    get: readSettings,
    set: function (patch) {
      var s = readSettings();
      for (var k in patch) if (Object.prototype.hasOwnProperty.call(defaults, k)) s[k] = patch[k];
      try { LS && LS.setItem(SET_KEY, JSON.stringify(s)); } catch (e) {}
      return s;
    },
    // Буфер для Web Audio на этой странице
    latencyHint: function () {
      var l = readSettings().latency;
      if (l !== 'auto') return l;
      var page = document.documentElement.getAttribute('data-mw-page') || '';
      return INTERACTIVE.indexOf(page) >= 0 ? (isApp ? 'balanced' : 'interactive') : 'playback';
    }
  };

  /* ===== AudioContext с выбранным буфером: 'playback' — крупный буфер, треска нет даже на слабых телефонах ===== */
  var live = new Set();            // открытые контексты (закрытые удаляются — без утечек)
  var keepAliveOn = false;
  function updateKeepAlive() {
    if (!AudioP) return;
    var any = false;
    live.forEach(function (c) { if (c.state === 'running') any = true; });
    if (nativeActive) any = true;
    if (any !== keepAliveOn) {
      keepAliveOn = any;
      AudioP.keepAlive({ on: any }).catch(function () {});
    }
  }
  (function patchAudioContext() {
    var Orig = window.AudioContext || window.webkitAudioContext;
    if (!Orig || Orig.__mwPatched) return;
    function MWAudioContext(opts) {
      var o = {};
      if (opts && typeof opts === 'object') for (var k in opts) o[k] = opts[k];
      // «Авто» уважает выбор страницы; явный выбор в меню важнее страницы
      if (o.latencyHint == null || readSettings().latency !== 'auto') o.latencyHint = MW.audioSettings.latencyHint();
      // В WebView приложения самый маленький буфер ('interactive') трещит заметнее, чем в Chrome: берём 'balanced'
      else if (isApp && o.latencyHint === 'interactive') o.latencyHint = 'balanced';
      var ctx;
      try { ctx = new Orig(o); } catch (e) { ctx = new Orig(); }
      if (isApp) {
        live.add(ctx);
        ctx.addEventListener('statechange', function () {
          if (ctx.state === 'closed') live.delete(ctx);
          updateKeepAlive();
        });
      }
      return ctx;
    }
    MWAudioContext.prototype = Orig.prototype;
    MWAudioContext.__mwPatched = true;
    MWAudioContext.__orig = Orig;
    try { Object.setPrototypeOf(MWAudioContext, Orig); } catch (e) {}
    window.AudioContext = MWAudioContext;
    if (window.webkitAudioContext) window.webkitAudioContext = MWAudioContext;
  })();

  /* ===== Приложение: весь Web Audio страниц считается нативно (native-webaudio.js → C++/Oboe) ===== */
  // Нативные контексты тоже держат приложение живым в фоне, пока звучат
  MW._graphLive = function (ctx) {
    if (ctx.state === 'closed') live.delete(ctx); else live.add(ctx);
    updateKeepAlive();
  };
  if (isApp && document.readyState === 'loading') {
    var me = document.currentScript;
    var shim = me && me.src ? me.src.replace(/native\.js([?#].*)?$/, 'native-webaudio.js') : 'native-webaudio.js';
    document.write('<script src="' + shim + '"><\/script>');
  }

  /* ===================== Нативный синтезатор (только APK) ===================== */
  var WAVES = { sine: 0, square: 1, sawtooth: 2, triangle: 3 };
  var MAX_SLOTS = 128;
  var freeSlots = [];
  for (var i = MAX_SLOTS - 1; i >= 0; i--) freeSlots.push(i);
  var nativeActive = false, startPromise = null, engineInfo = null, stopGen = 0;
  var fmFreq = 0;

  function call(method, args) {
    return AudioP[method](args || {}).catch(function (e) { console.warn('[MwAudio] ' + method, e && e.message); });
  }

  function param(initial, onSet) {
    var p = { value: initial };
    var v = initial;
    Object.defineProperty(p, 'value', {
      get: function () { return v; },
      set: function (x) { x = Number(x); if (isFinite(x)) { v = x; onSet(x); } }
    });
    p.setValueAtTime = function (x) { p.value = x; return p; };
    p.linearRampToValueAtTime = p.setValueAtTime;
    p.exponentialRampToValueAtTime = p.setValueAtTime;
    p.setTargetAtTime = function (x) { p.value = x; return p; };
    p.cancelScheduledValues = function () { return p; };
    return p;
  }

  // Правки голосов за один такт страницы уходят одним пакетом: движок применяет их в одном аудиоблоке,
  // и сдвиг фаз между L и R не «уползает», когда частоту или девиацию меняют на ходу
  var voiceEdits = {}, voiceFlush = false;
  function flushVoices() {
    voiceFlush = false;
    var list = Object.keys(voiceEdits).map(function (k) { return voiceEdits[k]; });
    voiceEdits = {};
    if (list.length) call('setVoices', { voices: list });
  }

  // Голос с тем же устройством, что у цепочки Web Audio в генераторе частот:
  // { oscillator, gainNode, panner, delayNode, fmGain }, чтобы код страницы почти не менялся.
  function createVoice(o) {
    if (!freeSlots.length) { console.warn('[MwAudio] больше 128 голосов'); return null; }
    var slot = freeSlots.pop();
    var st = {
      slot: slot, freq: +o.freq || 0, gain: o.gain == null ? 1 : +o.gain, pan: +o.pan || 0,
      wave: WAVES[o.type] != null ? WAVES[o.type] : 0, phase: +o.phase || 0, fmDev: +o.fmDev || 0,
      started: false, stopped: false
    };
    // Сдвиг φ — отставание, как у задержки в браузере и в записи WAV; движок фазу прибавляет, поэтому знак меняем
    function push(restart) {
      if (!st.started || st.stopped) return;
      var was = voiceEdits[slot];
      voiceEdits[slot] = { slot: slot, freq: st.freq, gain: st.gain, pan: st.pan, wave: st.wave, phase: (360 - st.phase % 360) % 360,
                           fmDev: st.fmDev, restart: !!restart || !!(was && was.restart) };
      if (!voiceFlush) { voiceFlush = true; Promise.resolve().then(flushVoices); }
    }
    var osc = {
      frequency: param(st.freq, function (x) { st.freq = x; push(); }),
      start: function () { if (st.started) return; st.started = true; ensureStarted().then(function () { push(true); }); },
      stop: function () {
        if (st.stopped) return;
        st.stopped = true;
        delete voiceEdits[slot];
        if (st.started) call('releaseVoice', { slot: slot });
        freeSlots.push(slot);
      },
      connect: function () {}, disconnect: function () {}
    };
    Object.defineProperty(osc, 'type', {
      get: function () { for (var k in WAVES) if (WAVES[k] === st.wave) return k; return 'sine'; },
      set: function (t) { if (WAVES[t] != null) { st.wave = WAVES[t]; push(); } }
    });
    var voice = {
      native: true,
      oscillator: osc,
      gainNode: { gain: param(st.gain, function (x) { st.gain = x; push(); }), connect: function () {}, disconnect: function () {} },
      panner: { pan: param(st.pan, function (x) { st.pan = x; push(); }), connect: function () {}, disconnect: function () {} },
      // delayTime (с) переводится в сдвиг фазы (°) — как DelayNode в браузерной версии
      delayNode: {
        delayTime: param(0, function (x) { st.phase = st.freq > 0 ? (x * 360 * st.freq) % 360 : 0; push(); }),
        connect: function () {}, disconnect: function () {}
      },
      fmGain: null,
      setFmDev: function (dev) { st.fmDev = Math.max(0, +dev || 0); push(); }
    };
    return voice;
  }

  function ensureStarted() {
    stopGen++;                                           // отменяет отложенную остановку
    if (nativeActive) return Promise.resolve(engineInfo);
    if (startPromise) return startPromise;
    startPromise = AudioP.start({ background: true }).then(function (info) {
      engineInfo = info; nativeActive = true; startPromise = null;
      call('setFm', { freq: fmFreq });
      updateKeepAlive();
      return info;
    }, function (e) { startPromise = null; throw e; });
    return startPromise;
  }

  // Осциллограф: объекты с интерфейсом AnalyserNode (getByteTimeDomainData / getFloatTimeDomainData)
  var scope = { left: new Float32Array(2048), right: new Float32Array(2048), busy: false, at: 0 };
  function refreshScope(frames) {
    var now = performance.now();
    if (scope.busy || now - scope.at < 15 || !nativeActive) return;
    scope.busy = true;
    AudioP.scope({ frames: frames }).then(function (r) {
      if (r && r.left && r.left.length) {
        if (scope.left.length !== r.left.length) { scope.left = new Float32Array(r.left.length); scope.right = new Float32Array(r.left.length); }
        scope.left.set(r.left); scope.right.set(r.right);
      }
    }).catch(function () {}).then(function () { scope.busy = false; scope.at = performance.now(); });
  }
  function analyser(channel) {
    var a = {
      fftSize: 2048, frequencyBinCount: 1024, smoothingTimeConstant: 0.8,
      connect: function () {}, disconnect: function () {},
      getFloatTimeDomainData: function (out) {
        refreshScope(a.fftSize);
        var src = channel === 0 ? scope.left : scope.right;
        var n = Math.min(out.length, src.length), off = src.length - n;
        for (var i = 0; i < n; i++) out[i] = src[off + i];
      },
      getByteTimeDomainData: function (out) {
        refreshScope(a.fftSize);
        var src = channel === 0 ? scope.left : scope.right;
        var n = Math.min(out.length, src.length), off = src.length - n;
        for (var i = 0; i < n; i++) {
          var v = Math.round(128 + src[off + i] * 127);
          out[i] = v < 0 ? 0 : (v > 255 ? 255 : v);
        }
      }
    };
    return a;
  }

  MW.native = {
    available: !!AudioP,
    store: !!StoreP,
    audio: AudioP ? {
      // включён ли нативный движок для генераторов (настройка в меню)
      enabled: function () { return readSettings().native; },
      start: ensureStarted,
      // Плавная остановка: голоса затухают (~50 мс), затем аудиопоток закрывается и фоновая служба снимается
      stop: function () {
        if (!nativeActive) return Promise.resolve();
        var gen = ++stopGen;
        voiceEdits = {};
        call('releaseAll');
        return new Promise(function (r) { setTimeout(r, 120); }).then(function () {
          if (gen !== stopGen || freeSlots.length < MAX_SLOTS || !nativeActive) return;   // за это время снова включили звук
          nativeActive = false;
          return call('stop').then(updateKeepAlive);
        });
      },
      info: function () { return AudioP.info(); },
      createVoice: createVoice,
      releaseAll: function () { return call('releaseAll'); },
      setMaster: function (g) { return call('setMaster', { gain: g }); },
      setFm: function (f) { fmFreq = Math.max(0, +f || 0); return nativeActive ? call('setFm', { freq: fmFreq }) : Promise.resolve(); },
      analysers: function () { return [analyser(0), analyser(1)]; },
      sampleRate: function () { return (engineInfo && engineInfo.sampleRate) || 48000; },
      // Ноты (Organic Studio): все ноты одного такта JS уходят одним вызовом — секвенция звучит ровно
      note: function (n) {
        noteQueue.push(n);
        if (noteQueue.length >= 512) flushNotes();
        else if (!noteFlush) { noteFlush = true; Promise.resolve().then(flushNotes); }
        var end = (n.delay || 0) + (n.att || 0) + (n.dec || 0) + (n.rel || 0);
        notesBusyUntil = Math.max(notesBusyUntil, performance.now() + end * 1000 + 2500);   // + хвост реверба
        markNotesBusy();
      },
      stopNotes: function () { noteQueue = []; notesBusyUntil = 0; return call('stopNotes'); },
      notesConfig: function (master, reverb) { return call('notesConfig', { master: master, reverb: reverb }); },
      // Запись выхода в WAV (нативно, в «Загрузки/MIDI Bells»)
      recStart: function () { return AudioP.recStart(); },
      recStop: function (name) { return AudioP.recStop({ name: name, share: true }); },
      // Микрофон и анализ частот
      startInput: function () { return AudioP.startInput(); },
      stopInput: function () { return AudioP.stopInput(); },
      analyze: function (opts) { return AudioP.analyze(opts || {}); }
    } : null
  };

  var noteQueue = [], noteFlush = false, notesBusyUntil = 0, notesStarted = false, idleTimer = 0, notesKeep = false;
  function flushNotes() {
    noteFlush = false;
    if (!noteQueue.length) return;
    var batch = noteQueue; noteQueue = [];
    if (!notesStarted) {                                 // поток открывается один раз и остаётся открытым, пока страница видна
      notesStarted = true;
      AudioP.start({ background: false }).then(function (info) { engineInfo = info; }).catch(function () { notesStarted = false; });
    }
    call('notes', { notes: batch });
  }
  // Пока звучат ноты — фоновая служба (экран можно выключить); через 2,5 с тишины — снимаем
  function markNotesBusy() {
    if (!notesKeep) { notesKeep = true; AudioP.keepAlive({ on: true }).catch(function () {}); }
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function check() {
      var left = notesBusyUntil - performance.now();
      if (left > 0) { idleTimer = setTimeout(check, Math.min(left, 5000)); return; }
      notesKeep = false;
      if (!nativeActive) AudioP.keepAlive({ on: false }).catch(function () {});
    }, Math.max(100, notesBusyUntil - performance.now()));
  }
  // Страница скрыта и ничего не звучит — закрываем аудиопоток (батарея)
  document.addEventListener('visibilitychange', function () {
    if (!AudioP || document.visibilityState !== 'hidden') return;
    if (notesStarted && !notesKeep && !nativeActive) { notesStarted = false; AudioP.stop().catch(function () {}); }
  });

  // Ушли со страницы — освобождаем нативные голоса и микрофон (без утечек между страницами)
  window.addEventListener('pagehide', function () {
    if (!AudioP) return;
    if (nativeActive || notesStarted) { nativeActive = false; notesStarted = false; AudioP.stop().catch(function () {}); }
    AudioP.stopInput().catch(function () {});
    if (keepAliveOn) { keepAliveOn = false; AudioP.keepAlive({ on: false }).catch(function () {}); }
  });

  /* ===================== Сохранение файлов ===================== */
  var MAX_SAVE = 64 * 1024 * 1024;
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { var s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
      r.onerror = function () { reject(r.error); };
      r.readAsDataURL(blob);
    });
  }
  function browserDownload(name, blob) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    a.__mwNative = true;
    document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 1000);
  }
  // MW.saveFile(имя, Blob | строка, { share: true }) -> Promise
  MW.saveFile = function (name, data, opts) {
    var blob = data instanceof Blob ? data : new Blob([String(data)], { type: 'text/plain;charset=utf-8' });
    if (!StoreP) { browserDownload(name, blob); return Promise.resolve({ path: name }); }
    if (blob.size > MAX_SAVE) return Promise.reject(new Error('Файл больше 64 МБ'));
    return blobToBase64(blob).then(function (b64) {
      return StoreP.saveFile({ name: name, base64: b64, share: !!(opts && opts.share) });
    }).then(function (r) {
      if (MW.toast) MW.toast('Сохранено: ' + r.path);
      return r;
    }, function (e) {
      if (MW.alert) MW.alert('Не удалось сохранить файл: ' + (e && e.message || e));
      throw e;
    });
  };

  // Поправка громкости осциллятора браузера: в верхней трети октавы перед sampleRate/2 (на 48 кГц — выше 19 кГц)
  // он плавно теряет уровень до нуля, поэтому 20 кГц звучали бы тише. Нативный движок считает синус точно.
  // Выбранное n режима Bi (разность каналов F/2^n): общее для генератора и вортекса, помнится до закрытия вкладки
  MW.biN = {
    get: function () { try { return clampBiN(sessionStorage.getItem('mwBiN')); } catch (e) { return 9; } },
    set: function (n) {
      n = clampBiN(n);
      try { sessionStorage.setItem('mwBiN', n); } catch (e) {}
      return n;
    }
  };
  function clampBiN(n) { return Math.min(14, Math.max(5, Math.round(n) || 9)); }

  MW.oscLevel = function (ctx, freq) {
    if (MW.NativeAudioContext && ctx instanceof MW.NativeAudioContext) return 1;
    var level = -3 * Math.log2(freq / (ctx.sampleRate / 2));
    return 1 / Math.min(1, Math.max(0.1, level));
  };

  // Сдвиг фазы синуса задержкой без потери громкости. DelayNode берёт дробный отсчёт линейной интерполяцией:
  // на высоких частотах она меняет и уровень (20 кГц — до 4 раз), и саму фазу. Поэтому дробная часть подбирается
  // так, чтобы фаза вышла точной, а gain возвращает уровень. -> { time: с, gain, max }
  // max — длина буфера для createDelay: в длинном буфере браузер округляет дробную часть слишком грубо
  MW.phaseDelay = function (ctx, freq, deg) {
    var sr = ctx.sampleRate, w = 2 * Math.PI * freq / sr, level = MW.oscLevel(ctx, freq);
    var phi = (((deg % 360) + 360) % 360) * Math.PI / 180;
    if (!(w > 0 && w < Math.PI)) return { time: freq > 0 ? phi / (2 * Math.PI * freq) : 0, gain: level, max: 1 };
    var k = Math.floor(phi / w + 1e-9), th = Math.max(0, phi - k * w);
    var a = Math.sin(th), s = a + Math.sin(w - th);
    return { time: (k + a / s) / sr, gain: level * Math.min(10, s / Math.sin(w)), max: freq > 2000 ? 0.05 : 1 };
  };

  // Два канала Float32Array -> WAV (Blob). bitDepth: 32 (float) или 24 (PCM). Кусками, чтобы страница не замирала
  MW.wavBlob = async function (left, right, sampleRate, bitDepth) {
    var isFloat = bitDepth !== 24, bytes = isFloat ? 4 : 3, n = left.length, data = n * 2 * bytes;
    var buf = new ArrayBuffer(44 + data), v = new DataView(buf), p = 44;
    function str(at, t) { for (var i = 0; i < t.length; i++) v.setUint8(at + i, t.charCodeAt(i)); }
    str(0, 'RIFF'); v.setUint32(4, 36 + data, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, isFloat ? 3 : 1, true); v.setUint16(22, 2, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2 * bytes, true);
    v.setUint16(32, 2 * bytes, true); v.setUint16(34, bytes * 8, true);
    str(36, 'data'); v.setUint32(40, data, true);
    for (var i = 0; i < n; i++) {
      for (var c = 0; c < 2; c++) {
        var s = Math.max(-1, Math.min(1, (c ? right : left)[i]));
        if (isFloat) v.setFloat32(p, s, true);
        else { var q = Math.round(s * 8388607); v.setUint16(p, q & 0xFFFF, true); v.setInt8(p + 2, q >> 16); }
        p += bytes;
      }
      if (i % 1000000 === 999999) await new Promise(function (r) { setTimeout(r); });
    }
    return new Blob([buf], { type: 'audio/wav' });
  };

  // Открыть запись в «Спектрах биений» поверх страницы. Файл передаётся объектом, поэтому работает и в приложении.
  // Кнопка закрытия — в самом анализаторе: он убирает фрейм #spectorIframe.
  var spectorUrl = document.currentScript && document.currentScript.src
    ? new URL('container/Spector_bin.html', document.currentScript.src).href : 'container/Spector_bin.html';
  MW.openSpectrum = function (blob, name) {
    var old = document.getElementById('spectorIframe');
    if (old) old.remove();
    window.__mwSpectorFile = new File([blob], name, { type: 'audio/wav' });
    var f = document.createElement('iframe');
    f.id = 'spectorIframe';
    f.src = spectorUrl + '?from=player&v=' + Date.now();
    f.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;border:none;z-index:99999';
    document.body.appendChild(f);
  };

  /* ===================== Последняя рассчитанная запись (csv-sound.js) =====================
     Лежит в IndexedDB (одна, новая заменяет старую), чтобы её открыла другая страница: ?from=csv.
     MW.recording.put({ blob, name, dur }), get(), remove(), openIn(страница), feed(запись) — отдать этой странице,
     как будто файл выбрали в её поле «Файл». */
  var FILE_INPUTS = { processorG: 'fileInput', 'Vortex-gen': 'fileIn', 'chladni-vortex': 'fileInput', hladni: 'audioFileInput', Optifreq: 'audioFileInput' };
  function recStore(mode, work) {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open('midi-recording', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('rec'); };
      req.onerror = function () { reject(req.error); };
      req.onsuccess = function () {
        var db = req.result, tx, r;
        try { tx = db.transaction('rec', mode); r = work(tx.objectStore('rec')); } catch (e) { db.close(); reject(e); return; }
        tx.oncomplete = function () { db.close(); resolve(r && r.result); };
        tx.onabort = tx.onerror = function () { db.close(); reject(tx.error); };
      };
    });
  }
  MW.recording = {
    put: function (r) { return recStore('readwrite', function (s) { return s.put({ blob: r.blob, name: r.name, dur: r.dur }, 'last'); }); },
    get: function () { return recStore('readonly', function (s) { return s.get('last'); }); },
    remove: function () { return recStore('readwrite', function (s) { return s.delete('last'); }); },
    openIn: function (page) { location.href = new URL(page + '.html?from=csv', spectorUrl).href; },
    feed: function (r) {
      var input = document.getElementById(FILE_INPUTS[document.documentElement.getAttribute('data-mw-page')]);
      if (!input) return;
      var dt = new DataTransfer();
      dt.items.add(new File([r.blob], r.name, { type: 'audio/wav' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };
  if (new URLSearchParams(location.search).get('from') === 'csv') {
    window.addEventListener('load', function () {
      setTimeout(function () {                             // после обработчиков load самой страницы
        history.replaceState(history.state, '', location.pathname + location.hash);      // обновление страницы не откроет запись второй раз
        MW.recording.get().then(function (r) {
          if (r) MW.recording.feed(r); else MW.alert('Запись не найдена. Рассчитайте её ещё раз.');
        }).catch(function (e) { MW.alert('Не удалось открыть запись: ' + (e && e.message || e)); });
      });
    });
  }

  if (StoreP) {
    // Страницы скачивают файлы через <a download> — в приложении перехватываем и сохраняем нативно
    var origClick = HTMLAnchorElement.prototype.click;
    function nativeDownload(a) {
      var href = a.href || '';
      if (a.__mwNative || !a.hasAttribute('download') || !/^(blob:|data:)/.test(href)) return false;
      var name = a.getAttribute('download') || 'file';
      fetch(href).then(function (r) { return r.blob(); })
        .then(function (b) { return MW.saveFile(name, b); })
        .catch(function (e) { console.warn('[MW] download', e); });
      return true;
    }
    HTMLAnchorElement.prototype.click = function () {
      if (nativeDownload(this)) return;
      return origClick.apply(this, arguments);
    };
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
      if (a && nativeDownload(a)) e.preventDefault();
    }, true);
  }

  /* ===================== Копия пресетов в SQLite (только APK) ===================== */
  var MAX_KEY = 256, MAX_VALUE = 2 * 1024 * 1024, BATCH = 400;
  var SKIP_KEYS = {};                                    // служебные ключи, которые не нужно хранить
  if (StoreP && LS) {
    var pendingSet = new Map(), pendingDel = new Set(), timer = 0;
    var flush = function () {
      clearTimeout(timer); timer = 0;
      if (!pendingSet.size && !pendingDel.size) return;
      var set = [], rem = [];
      pendingSet.forEach(function (v, k) { set.push({ k: k, v: v }); });
      pendingDel.forEach(function (k) { rem.push(k); });
      pendingSet.clear(); pendingDel.clear();
      for (var i = 0; i < Math.max(set.length, rem.length); i += BATCH) {
        StoreP.putMany({ set: set.slice(i, i + BATCH), remove: rem.slice(i, i + BATCH) })
          .catch(function (e) { console.warn('[MwStore]', e && e.message); });
      }
    };
    var schedule = function () { if (!timer) timer = setTimeout(flush, 400); };
    var okKey = function (k) { return typeof k === 'string' && k.length > 0 && k.length <= MAX_KEY && !SKIP_KEYS[k]; };
    var origSet = Storage.prototype.setItem, origRemove = Storage.prototype.removeItem, origClear = Storage.prototype.clear;
    Storage.prototype.setItem = function (k, v) {
      origSet.apply(this, arguments);                     // если места нет — исключение уйдёт странице, как обычно
      if (this === LS && okKey(String(k))) {
        var s = String(v);
        if (s.length <= MAX_VALUE) { pendingDel.delete(String(k)); pendingSet.set(String(k), s); schedule(); }
      }
    };
    Storage.prototype.removeItem = function (k) {
      origRemove.apply(this, arguments);
      if (this === LS && okKey(String(k))) { pendingSet.delete(String(k)); pendingDel.add(String(k)); schedule(); }
    };
    Storage.prototype.clear = function () {
      var keys = this === LS ? Object.keys(LS) : [];
      origClear.apply(this, arguments);
      keys.forEach(function (k) { if (okKey(k)) { pendingSet.delete(k); pendingDel.add(k); } });
      if (keys.length) schedule();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(); });

    // При запуске: WebView очищен, а в базе есть данные — восстанавливаем; иначе досылаем то, чего в базе нет
    StoreP.getAll().then(function (r) {
      var items = (r && r.items) || [];
      var inDb = new Map();
      items.forEach(function (it) { inDb.set(it.k, it.v); });
      if (LS.length === 0 && items.length && !sessionStorage.getItem('mwRestored')) {
        items.forEach(function (it) { try { origSet.call(LS, it.k, it.v); } catch (e) {} });
        sessionStorage.setItem('mwRestored', '1');
        location.reload();
        return;
      }
      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i);
        if (!okKey(k)) continue;
        var v = LS.getItem(k);
        if (v != null && v.length <= MAX_VALUE && inDb.get(k) !== v) pendingSet.set(k, v);
      }
      schedule();
    }).catch(function (e) { console.warn('[MwStore] getAll', e && e.message); });
  }

  /* ===================== Экспорт / импорт всех данных (синхронизация файлом) ===================== */
  var FORMAT = 'midi-bells-backup';
  var MAX_IMPORT_BYTES = 20 * 1024 * 1024, MAX_IMPORT_KEYS = 5000;
  // Только ключи страниц midi. На сайте localStorage общий для всех проектов на meweryk.github.io,
  // поэтому без списка в файл попадали чужие данные. mw_native_rate не переносим: он свой у каждого устройства.
  // Новый ключ на странице — добавить сюда, иначе он не попадёт в экспорт.
  var MW_KEYS = {
    savedFrequencyLists: 1,                                          // index (генератор частот)
    savedFrequencySets: 1,                                           // kolokol0018
    organicPresets: 1,                                               // OrganicStudioFinal
    vortex_lib: 1, vortex_playlist_v1: 1,                            // Vortex-gen
    handpan_settings: 1, handpan_user_presets_v1: 1,                 // Handpan
    Helmholtz_Ayurvedic_Matrices: 1,                                 // HelmgoltzFormGenDrop
    spectraDatabase: 1,                                              // Raman-ir-uv
    spector_ray_cm: 1,                                               // Spector_bin
    binG_record: 1,                                                  // binGenCod90
    dna_saved_sequences_v1: 1, dna_saved_sequences_v2: 1, dna_saved_sequences: 1, dna_ir_spectrum_v1: 1, // dna
    flicker_presets: 1, flicker_frequency: 1, flicker_colors_seq: 1, // genCvetZvukPro
    flicker_frequencies_seq: 1, flicker_volumes_seq: 1, flicker_sound_enabled: 1,
    tuner_log_v1: 1, tuner_ref_v1: 1,                                // tuner
    chladni_vortex_v1: 1,                                            // chladni-vortex
    vortex_rodin_v1: 1,                                              // Vortex-gen (катушка Родина, режим 3D 24)
    mw_audio_settings_v1: 1                                          // native.js (настройки звука)
  };
  var MW_KEY_PREFIXES = ['Helmholtz_Order_'];
  function isMwKey(k) {
    if (Object.prototype.hasOwnProperty.call(MW_KEYS, k)) return true;
    for (var i = 0; i < MW_KEY_PREFIXES.length; i++) if (k.indexOf(MW_KEY_PREFIXES[i]) === 0) return true;
    return false;
  }
  function collect() {
    var data = {}, n = 0;
    if (!LS) return { data: data, count: 0 };
    for (var i = 0; i < LS.length; i++) {
      var k = LS.key(i);
      if (typeof k !== 'string' || k.length > MAX_KEY || !isMwKey(k)) continue;
      var v = LS.getItem(k);
      if (v == null || v.length > MAX_VALUE) continue;
      data[k] = v; n++;
    }
    return { data: data, count: n };
  }
  function stamp() {
    var d = new Date(), p = function (x) { return (x < 10 ? '0' : '') + x; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes());
  }
  MW.data = {
    exportAll: function () {
      var c = collect();
      var payload = {
        format: FORMAT, version: 1, app: self.MW_VERSION || '', exported: new Date().toISOString(),
        source: isApp ? 'android' : 'web', count: c.count, data: c.data
      };
      var json = JSON.stringify(payload, null, 1);
      return MW.saveFile('midi-bells-' + stamp() + '.json', new Blob([json], { type: 'application/json' }), { share: true })
        .then(function () { return c.count; });
    },
    // Проверка файла: формат, размер, число и длина ключей; значения — только строки
    parse: function (text) {
      if (text.length > MAX_IMPORT_BYTES) throw new Error('Файл больше 20 МБ');
      var obj = JSON.parse(text);
      if (!obj || obj.format !== FORMAT || typeof obj.data !== 'object' || obj.data === null || Array.isArray(obj.data)) {
        throw new Error('Это не файл экспорта MIDI Bells');
      }
      var out = {}, n = 0;
      Object.keys(obj.data).forEach(function (k) {
        var v = obj.data[k];
        if (n >= MAX_IMPORT_KEYS || k.length === 0 || k.length > MAX_KEY || typeof v !== 'string' || v.length > MAX_VALUE) return;
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
        if (!isMwKey(k)) return;                          // старые файлы могли содержать чужие ключи — не загружаем их
        out[k] = v; n++;
      });
      return { data: out, count: n, exported: obj.exported, app: obj.app, source: obj.source };
    },
    importFile: function (file) {
      if (!file) return Promise.resolve(0);
      if (file.size > MAX_IMPORT_BYTES) return Promise.reject(new Error('Файл больше 20 МБ'));
      return file.text().then(function (text) {
        var parsed = MW.data.parse(text);
        if (!parsed.count) throw new Error('В файле нет данных');
        var when = parsed.exported ? new Date(parsed.exported).toLocaleString('ru-RU') : '?';
        var q = 'Загрузить ' + parsed.count + ' записей (экспорт от ' + when + ', ' +
          (parsed.source === 'android' ? 'из приложения' : 'с сайта') + ')?\n\nСовпадающие пресеты будут заменены, остальные останутся.';
        var ask = MW.confirm ? MW.confirm(q) : Promise.resolve(window.confirm(q));
        return ask.then(function (ok) {
          if (!ok) return 0;
          var done = 0, failed = 0;
          Object.keys(parsed.data).forEach(function (k) {
            try { LS.setItem(k, parsed.data[k]); done++; } catch (e) { failed++; }
          });
          if (failed && MW.alert) MW.alert('Не поместилось ' + failed + ' записей: не хватает места в хранилище.');
          return done;
        });
      });
    }
  };
})();
