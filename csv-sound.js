/* Частоты из файла (CSV / TXT) -> звук: расчёт записи WAV без осцилляторов.
   MW.csvSound.open({ shift, bi, n, stop })  — окно: выбор файла, расчёт, передача записи на другие страницы.
     shift — сдвиг правого канала в градусах, bi / n — режим Bi, stop — остановить звук страницы.

   Файл читает parseText(): это единственное место, которое знает о столбцах. Новый формат = правка только там.
   Результат разбора один из двух:
     { kind: 'list',   f, a, p | null }          все частоты звучат одновременно (p — фаза в долях оборота)
     { kind: 'frames', t, start, f, a }          частоты по времени: кадр k = элементы start[k] … start[k+1]-1
   Таблицу кадров можно озвучить двумя способами: все частоты всех кадров сразу (как список) или по времени.

   Расчёт идёт в Web Worker блоками, поэтому страница не замирает и память не зависит от длины записи. */
(function () {
  'use strict';
  const MW = self.MW = self.MW || {};

  /* ===================================================================== Worker */
  function workerMain() {
    'use strict';
    const TAU = 2 * Math.PI, BI_MIN = 100, MAX_TONES = 4e6;

    /* ---------- чтение файла ---------- */
    function decode(buf) {
      const b = new Uint8Array(buf);
      if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf);
      if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf);
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
      catch (e) { return new TextDecoder('windows-1251').decode(buf); }
    }
    const NUM = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
    function num(s) {
      if (s === undefined) return NaN;
      s = s.trim();
      if (s === '') return NaN;
      if (s.indexOf(',') >= 0 && s.indexOf('.') < 0) s = s.replace(',', '.');
      if (!NUM.test(s)) {
        s = s.replace(/[\s\u00a0\u202f]/g, '').replace(/^\u2212/, '-');
        if (!NUM.test(s)) return NaN;
      }
      return Number(s);
    }
    function splitLine(line, sep) {
      if (sep === ' ') return line.trim().split(/\s+/);
      if (line.indexOf('"') < 0) return line.split(sep);
      const out = []; let cur = '', q = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
        else if (c === '"') q = true;
        else if (c === sep) { out.push(cur); cur = ''; }
        else cur += c;
      }
      out.push(cur);
      return out;
    }

    // Разделитель столбцов. comma: '' — решить самим, 'sep' — запятая делит столбцы, 'dec' — это десятичная запятая
    function findSeparator(lines, comma) {
      const s = lines.slice(0, 200).map(l => l.trim().replace(/;+$/, '')).filter(Boolean);
      const has = c => s.some(l => l.indexOf(c) >= 0);
      if (has('\t')) return { sep: '\t' };
      if (has(';')) return { sep: ';' };
      const data = s.filter(l => /^[+-]?[\d.]/.test(l));
      if (!has(',')) return { sep: ' ' };
      if (data.some(l => /\d\s+[+\-.\d]/.test(l) && !/,\s/.test(l))) return { sep: ' ' };
      if (s.some(l => !/^[+-]?[\d.]/.test(l) && l.indexOf(',') >= 0)) return { sep: ',' };            // заголовок через запятую
      if (data.some(l => l.indexOf('.') >= 0 || l.split(',').length > 2)) return { sep: ',' };
      // остались строки вида «432,5»: дробное число или «частота,громкость»
      if (data.some(l => { const r = (l.split(',')[1] || '').trim(); return Number(r) > 100 || /^0\d/.test(r); })) return { sep: ' ' };
      return { sep: comma === 'dec' ? ' ' : ',', ambiguous: true };
    }

    const isDb = h => /дб|db/i.test(h);
    const LEVEL = /^(vol|gain|amp|level|mag|громк|ампл|уров|дб|db|a$|v$)/i;

    function parseText(text, comma) {
      const all = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
      const lines = [];
      for (const l of all) { const c = l.charCodeAt(0); if (l.trim() && c !== 35 /* # */) lines.push(l); }
      if (!lines.length) throw new Error('Файл пустой.');
      if (/^"?preset_name\b/i.test(lines[0])) throw new Error('Это файл пресетов генератора. Его загружают кнопкой «Импорт» под списком частот.');
      let { sep, ambiguous } = findSeparator(lines, comma);

      // заголовок — последняя нечисловая строка перед числами
      let first = 0;
      while (first < lines.length && !isFinite(num(splitLine(lines[first], sep)[0]))) {
        first++;
        if (first > 200) break;
      }
      if (first >= lines.length || first > 200) throw new Error('Не нашёл чисел. Нужна таблица, где частоты записаны в столбце.');
      const head = first ? splitLine(lines[first - 1], sep).map(h => h.trim()) : null;

      // строка самой программы: «528,100; 264,60; 1056,20»
      if (!head && sep === ';') {
        const w = lines.map(l => l.trim().replace(/;+$/, '').split(';').length);
        if (lines.length === 1 || lines.slice(0, 200).some(l => /;\s+[\d.]/.test(l)) || Math.max(...w.slice(0, 1000)) > 3 || w.some(x => x !== w[0])) {
          const out = [];
          for (const l of lines) for (const c of l.split(';')) {
            const x = c.trim();
            if (x) out.push(comma === 'dec' ? [x] : x.split(','));
          }
          return listOf(out, { f: 0, v: 1, p: 2 }, { ambiguous: true });
        }
      }

      const rows = { length: lines.length - first, at: i => splitLine(lines[first + i], sep) };
      if (head) {
        const timeCol = head.findIndex(h => /^(время|time|сек|t$|t[ ,(\[])/i.test(h));
        const cols = [];
        head.forEach((h, i) => {
          const m = /^(?:f|freq|frequency|частота)\s*_?(\d+)\s*(?:$|[,(\[])/i.exec(h);
          if (m) cols.push({ n: m[1], f: i, v: -1 });
        });
        for (const c of cols) c.v = head.findIndex(h => new RegExp('^(?:дб|db|громкость|уровень|амплитуда|vol|volume|amp|level|a|v)\\s*_?' + c.n + '\\s*(?:$|[,(\\[])', 'i').test(h));
        const fCol = head.findIndex(h => /^(f$|f[ ,(\[]|freq|част|hz|гц)/i.test(h));
        const vCol = head.findIndex(h => LEVEL.test(h));
        if (timeCol >= 0 && (cols.length || fCol >= 0))
          return framesOf(rows, timeCol, cols.length ? cols : [{ f: fCol, v: vCol }], head);
        if (fCol >= 0 || cols.length)
          return listOf(rows, { f: fCol >= 0 ? fCol : cols[0].f, v: vCol, p: head.findIndex(h => /^(phase|фаз|φ|ph$|ph[ ,(\[])/i.test(h)) },
            { db: vCol >= 0 && isDb(head[vCol]), rad: head.some(h => /^(phase|фаз|φ)/i.test(h) && /рад|rad/i.test(h)) });
        if (timeCol >= 0) throw new Error('В таблице есть время, но не нашёл столбцов частот (f1, f2 … или «Частота»).');
      }
      return listOf(rows, { f: 0, v: 1, p: 2 }, { ambiguous });
    }

    function listOf(rows, col, o) {
      const n = rows.length, at = rows.at && !Array.isArray(rows) ? rows.at : i => rows[i];
      if (n > MAX_TONES) throw new Error('В файле больше 4 миллионов частот.');
      const f = new Float64Array(n), a = new Float64Array(n), p = new Float64Array(n);
      let k = 0, bad = 0, hasP = false, neg = !!o.db, levels = false;
      for (let i = 0; i < n; i++) {
        const r = at(i), x = num(r[col.f]);
        if (!(x > 0) || x > 1e6) { bad++; continue; }
        const v = col.v >= 0 ? num(r[col.v]) : NaN, ph = col.p >= 0 ? num(r[col.p]) : NaN;
        f[k] = x; a[k] = v;
        if (v < 0) neg = true;
        if (isFinite(v)) levels = true;
        if (isFinite(ph)) { hasP = true; p[k] = o.rad ? ph / TAU : ph / 360; }
        k++;
      }
      if (!k) throw new Error('Не нашёл ни одной частоты больше нуля.');
      for (let i = 0; i < k; i++) a[i] = isFinite(a[i]) ? (neg ? Math.pow(10, a[i] / 20) : a[i]) : (neg ? 1 : 100);
      return { kind: 'list', f: f.slice(0, k), a: a.slice(0, k), p: hasP ? p.slice(0, k) : null, bad, ambiguous: !!o.ambiguous, db: neg, levels };
    }

    function framesOf(rows, timeCol, cols, head) {
      const n = rows.length, t = [], start = [];
      let cap = Math.min(MAX_TONES, n * cols.length), f = new Float64Array(cap), a = new Float64Array(cap);
      let k = 0, bad = 0, top = 0;
      if (n * cols.length > MAX_TONES * 4) throw new Error('Таблица слишком большая.');
      let neg = cols.some(c => c.v >= 0 && isDb(head[c.v]));
      for (let i = 0; i < n; i++) {
        const r = rows.at(i), x = num(r[timeCol]);
        if (!isFinite(x)) { bad++; continue; }
        const last = t[t.length - 1];
        if (x < last) throw new Error('Время в таблице идёт назад: после ' + last + ' с стоит ' + x + ' с.');
        if (x !== last) { t.push(x); start.push(k); }                  // строки с одинаковым временем — один кадр
        for (const c of cols) {
          const y = num(r[c.f]);
          if (!(y > 0) || y > 1e6) { if ((r[c.f] || '').trim()) bad++; continue; }
          if (k >= cap) throw new Error('В таблице больше 4 миллионов значений.');
          const v = c.v >= 0 ? num(r[c.v]) : NaN;
          if (v < 0) neg = true;
          f[k] = y; a[k++] = v;
        }
        top = Math.max(top, k - start[start.length - 1]);
      }
      start.push(k);
      if (!k) throw new Error('В таблице нет ни одной частоты.');
      if (t.length < 2) {                                              // один кадр — обычный список
        for (let i = 0; i < k; i++) a[i] = isFinite(a[i]) ? (neg ? Math.pow(10, a[i] / 20) : a[i]) : (neg ? 1 : 100);
        return { kind: 'list', f: f.slice(0, k), a: a.slice(0, k), p: null, bad, db: neg };
      }
      for (let i = 0; i < k; i++) a[i] = isFinite(a[i]) ? (neg ? Math.pow(10, a[i] / 20) : a[i]) : (neg ? 1 : 100);
      return { kind: 'frames', t: Float64Array.from(t), start: Int32Array.from(start), f: f.slice(0, k), a: a.slice(0, k), bad, top };
    }

    function describe(d) {
      let lo = Infinity, hi = 0;
      for (const x of d.f) { if (x < lo) lo = x; if (x > hi) hi = x; }
      const s = { kind: d.kind, count: d.f.length, lo, hi, bad: d.bad, ambiguous: !!d.ambiguous, hasPhase: !!d.p, db: !!d.db, levels: d.levels !== false, sample: [] };
      if (d.kind === 'frames') {
        s.frames = d.t.length; s.top = d.top; s.t0 = d.t[0]; s.t1 = d.t[d.t.length - 1]; s.hop = medianHop(d.t);
      } else for (let i = 0; i < Math.min(4, d.f.length); i++) s.sample.push([d.f[i], d.a[i]]);
      return s;
    }
    function medianHop(t) {
      const h = [];
      for (let i = 1; i < t.length; i++) h.push(t[i] - t[i - 1]);
      h.sort((x, y) => x - y);
      return h[h.length >> 1];
    }

    /* ---------- все частоты сразу ----------
       Сумма a·sin(2πft + фаза) по любому числу тонов через неравномерное быстрое преобразование Фурье:
       каждый тон размазывается по WID соседним узлам сетки гладким ядром, затем одно обратное БПФ на блок,
       затем поправка на ядро. Частоты НЕ округляются до сетки, ошибка около 10⁻⁷ (−140 дБ).
       Канал L — действительная часть, R — мнимая, поэтому оба получаются за одно преобразование. */
    const NB = 1 << 17, M = NB * 2, WID = 10, BETA = 2.3 * WID;
    const kernel = z => { const q = 1 - z * z; return q > 0 ? Math.exp(BETA * (Math.sqrt(q) - 1)) : 0; };

    function makeFft(n) {
      const bits = Math.log2(n), rev = new Uint32Array(n), wr = new Float64Array(n / 2), wi = new Float64Array(n / 2);
      for (let i = 1; i < n; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
      for (let i = 0; i < n / 2; i++) { wr[i] = Math.cos(TAU * i / n); wi[i] = Math.sin(TAU * i / n); }
      return function (re, im) {                                       // e^{+i}: обратное, без деления на n
        for (let i = 0; i < n; i++) {
          const j = rev[i];
          if (j > i) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; }
        }
        for (let size = 2; size <= n; size *= 2) {
          const h = size / 2, step = n / size;
          for (let s = 0; s < n; s += size) {
            for (let j = 0, k = 0; j < h; j++, k += step) {
              const a = s + j, b = a + h, cr = wr[k], ci = wi[k];
              const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
              re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
            }
          }
        }
      };
    }

    async function renderList(d, o, sink) {
      const sr = o.rate, shift = o.shift / 360;
      // тон -> одна запись (L и R на одной частоте) или две (Bi: своя частота у каждого канала)
      const F = [], A = [], P = [], W = [];                            // W: 0 — оба канала, 1 — L, 2 — R
      let cut = 0, seed = 12345;
      for (let i = 0; i < d.f.length; i++) {
        const f = d.f[i], h = o.bi && f >= BI_MIN ? 1 / Math.pow(2, o.n + 1) : 0;
        if (f * (1 + h) >= sr / 2) { cut++; continue; }
        if (!(d.a[i] > 0)) continue;
        let p = d.p ? d.p[i] : 0;
        if (!d.p && o.scatter) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; p = seed / 4294967296; }
        if (h) { F.push(f * (1 + h), f * (1 - h)); A.push(d.a[i], d.a[i]); P.push(p, p); W.push(1, 2); }
        else { F.push(f); A.push(d.a[i]); P.push(p); W.push(0); }
      }
      const n = F.length;
      if (!n) throw new Error(cut ? 'Все частоты выше половины дискретизации. Выберите дискретизацию больше.' : 'У всех частот громкость 0.');
      const weights = new Float32Array(n * WID), left = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const g = F[i] / sr * M, l = Math.ceil(g - WID / 2);
        left[i] = l;
        for (let j = 0; j < WID; j++) weights[i * WID + j] = kernel((l + j - g) * 2 / WID);
      }
      // преобразование Фурье ядра: z = sin θ, правило трапеций сходится очень быстро
      const Q = 64, fix = new Float64Array(NB / 2 + 1), qz = [], qw = [];
      for (let q = 0; q < Q; q++) {
        const th = Math.PI * ((q + 0.5) / Q - 0.5), z = Math.sin(th);
        qz.push(z); qw.push(kernel(z) * Math.cos(th) * Math.PI / Q * WID / 2);
      }
      for (let k = 0; k <= NB / 2; k++) {
        let s = 0;
        for (let q = 0; q < Q; q++) s += qw[q] * Math.cos(Math.PI * WID * qz[q] * k / M);
        fix[k] = 1 / s;
      }
      const fft = makeFft(M), re = new Float64Array(M), im = new Float64Array(M), mask = M - 1;
      const total = sink.total, blocks = Math.ceil(total / NB);
      for (let b = 0; b < blocks; b++) {
        re.fill(0); im.fill(0);
        const mid = b * NB + NB / 2;
        for (let i = 0; i < n; i++) {
          // целые секунды и остаток раздельно: фаза точна и на длинной записи
          const cyc = F[i] * (mid / sr) + P[i];
          const th = TAU * (cyc - Math.floor(cyc)), a = A[i] / 2, w = W[i];
          let pr = 0, pi = 0, mr = 0, mi = 0;                          // коэффициенты при e^{+iωt} и e^{−iωt}
          if (w !== 2) { const C = Math.cos(th) * a, S = Math.sin(th) * a; pr = S; pi = -C; mr = S; mi = C; }
          if (w !== 1) { const t2 = th - TAU * shift, C = Math.cos(t2) * a, S = Math.sin(t2) * a; pr += C; pi += S; mr -= C; mi += S; }
          const l = left[i], o0 = i * WID;
          for (let j = 0; j < WID; j++) {
            const k = weights[o0 + j], x = (l + j) & mask, y = (-l - j) & mask;
            re[x] += pr * k; im[x] += pi * k; re[y] += mr * k; im[y] += mi * k;
          }
        }
        fft(re, im);
        const len = Math.min(NB, total - b * NB), out = new Float32Array(len * 2);
        for (let k = 0; k < len; k++) {
          const m = k - NB / 2, x = m & mask, c = fix[m < 0 ? -m : m];
          out[2 * k] = re[x] * c; out[2 * k + 1] = im[x] * c;
        }
        sink.push(out);
        await sink.step((b + 1) / blocks);
      }
      return { cut, used: d.f.length - cut };
    }

    /* ---------- частоты по времени ----------
       Тоны соседних кадров с близкой частотой (до 3 % или 3 Гц) — один и тот же тон: частота и громкость плавно
       переходят от кадра к кадру, фаза не рвётся. Остальные плавно появляются и затухают за один шаг. Щелчков нет. */
    async function renderFrames(d, o, sink) {
      const sr = o.rate, shift = TAU * o.shift / 360, total = sink.total, speed = o.speed || 1;
      // скорость сжимает только время кадров; частоты тонов и разность Bi остаются прежними
      if (speed !== 1) d = Object.assign({}, d, { t: d.t.map(x => x / speed) });
      const hop = medianHop(d.t);
      if (hop > 120) throw new Error('Шаг между кадрами больше 2 минут.');
      let cut = 0;
      const half = f => o.bi && f >= BI_MIN ? 1 / Math.pow(2, o.n + 1) : 0;
      const frame = k => {
        const r = [];
        if (k < d.t.length) for (let i = d.start[k]; i < d.start[k + 1]; i++) {
          if (d.f[i] * (1 + half(d.f[i])) >= sr / 2) { cut++; continue; }
          if (d.a[i] > 0) r.push({ f: d.f[i], a: d.a[i], L: 0, R: 0 });
        }
        return r.sort((x, y) => x.f - y.f);
      };
      const near = (list, f) => {                                      // ближайший по частоте в отсортированном списке
        let lo = 0, hi = list.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].f < f) lo = m + 1; else hi = m; }
        if (lo === list.length) return lo - 1;
        return lo > 0 && f - list[lo - 1].f < list[lo].f - f ? lo - 1 : lo;
      };
      const origin = d.t[0] + o.from / speed, end = origin + total / sr;

      // один тон на отрезке [ta, tb]: частота f0->f1, громкость a0->a1, фазы на входе; возвращает фазы на выходе
      let buf, n0;
      function tone(ta, tb, f0, f1, a0, a1, phL, phR) {
        const D = tb - ta, len = buf.length / 2, out = [0, 0], tau = n0 / sr + origin - ta;
        for (let c = 0; c < 2; c++) {
          const s = c ? -1 : 1, g0 = f0 * (1 + s * half(f0)), g1 = f1 * (1 + s * half(f1)), ph = c ? phR : phL;
          const th = x => TAU * (g0 * x + (g1 - g0) * x * x / (2 * D)) + ph;
          const lag = c ? shift : 0, h0 = th(tau) - lag, h1 = th(tau + 1 / sr) - lag, dd = TAU * (g1 - g0) / D / (sr * sr);
          let zr = Math.cos(h0), zi = Math.sin(h0), wr = Math.cos(h1 - h0), wi = Math.sin(h1 - h0);
          const er = Math.cos(dd), ei = Math.sin(dd);
          let amp = a0 + (a1 - a0) * tau / D; const da = (a1 - a0) / D / sr;
          for (let i = c; i < 2 * len; i += 2) {
            buf[i] += zi * amp; amp += da;
            let x = zr * wr - zi * wi; zi = zr * wi + zi * wr; zr = x;
            x = wr * er - wi * ei; wi = wr * ei + wi * er; wr = x;
          }
          const q = (th(D) / TAU); out[c] = TAU * (q - Math.floor(q));
        }
        return out;
      }

      // отрезки времени; после долгого перерыва в таблице звук затухает за один шаг и так же появляется снова
      const segs = [];
      for (let k = 0; k < d.t.length; k++) {
        const a = d.t[k], b = k + 1 < d.t.length ? d.t[k + 1] : a + hop;
        if (k + 1 < d.t.length && b - a <= 5 * hop) segs.push([a, b, k, k + 1]);
        else {
          segs.push([a, a + hop, k, -1]);
          if (k + 1 < d.t.length) segs.push([a + hop, b - hop, -1, -1], [b - hop, b, -1, k + 1]);
        }
      }
      let cur = null, done = 0, lastTick = 0;
      for (const [ta, tb, ka, kb] of segs) {
        if (tb <= origin) continue;
        if (ta >= end || done >= total) break;
        if (!cur) cur = ka < 0 ? [] : frame(ka);
        const next = kb < 0 ? [] : frame(kb);
        const stop = Math.min(total, Math.ceil((tb - origin) * sr - 1e-6));
        // долгую тишину отдаём кусками, чтобы не занимать память
        if (!cur.length && !next.length) {
          while (done < stop) { const m = Math.min(1 << 18, stop - done); sink.push(new Float32Array(2 * m)); done += m; }
          cur = next; continue;
        }
        n0 = done; buf = new Float64Array(2 * Math.max(0, stop - done));
        const taken = new Uint8Array(next.length);
        for (let i = 0; i < cur.length; i++) {
          const c = cur[i];
          let j = next.length ? near(next, c.f) : -1;
          if (j >= 0 && (taken[j] || cur[near(cur, next[j].f)] !== c || Math.abs(next[j].f - c.f) > Math.max(3, 0.03 * c.f))) j = -1;
          if (j >= 0) {
            taken[j] = 1;
            const e = tone(ta, tb, c.f, next[j].f, c.a, next[j].a, c.L, c.R);
            next[j].L = e[0]; next[j].R = e[1];
          } else tone(ta, tb, c.f, c.f, c.a, 0, c.L, c.R);
        }
        for (let j = 0; j < next.length; j++) if (!taken[j]) {
          const e = tone(ta, tb, next[j].f, next[j].f, 0, next[j].a, 0, 0);
          next[j].L = e[0]; next[j].R = e[1];
        }
        sink.push(Float32Array.from(buf));
        done = stop; cur = next;
        if (done - lastTick > sr * 2) { lastTick = done; await sink.step(done / total); }
      }
      while (done < total) { const m = Math.min(1 << 18, total - done); sink.push(new Float32Array(2 * m)); done += m; }
      return { cut };
    }

    /* ---------- сборка WAV ----------
       Первый проход складывает звук в Blob (браузер держит его вне памяти страницы) и ищет пик,
       второй делит оба канала на один и тот же пик: файл громкий, фазы и соотношения прежние. */
    let cancelled = false;
    const pause = () => new Promise(r => setTimeout(r));
    async function render(d, o) {
      const total = Math.round(o.dur * o.rate), fade = Math.min(Math.round(o.rate * 0.01), total >> 1);
      if (!(total > 1)) throw new Error('Слишком короткий отрезок.');
      let parts = [], pend = [], pendLen = 0, pos = 0, peak = 0;
      const flush = () => { if (pendLen) { parts.push(new Blob(pend)); pend = []; pendLen = 0; } };
      const sink = {
        total,
        push(x) {
          const n = x.length / 2;
          for (let i = 0; i < n; i++) {
            const at = pos + i, e = Math.min(at, total - 1 - at);
            if (e < fade) { const g = 0.5 - 0.5 * Math.cos(Math.PI * e / fade); x[2 * i] *= g; x[2 * i + 1] *= g; }
            const l = Math.abs(x[2 * i]), r = Math.abs(x[2 * i + 1]);
            if (l > peak) peak = l; if (r > peak) peak = r;
          }
          pos += n; pend.push(x); pendLen += x.length;
          if (pendLen > 1 << 21) flush();
        },
        async step(p) {
          postMessage({ type: 'progress', p: p * 0.9 });
          await pause();
          if (cancelled) throw new Error('cancel');
        }
      };
      const info = d.kind === 'list' || o.together ? await renderList(d, o, sink) : await renderFrames(d, o, sink);
      flush();
      if (!(peak > 0)) throw new Error('В этом отрезке тишина: частот нет.');
      const bytes = o.bits / 8, size = total * 2 * bytes, h = new DataView(new ArrayBuffer(44));
      const str = (p, s) => { for (let i = 0; i < s.length; i++) h.setUint8(p + i, s.charCodeAt(i)); };
      str(0, 'RIFF'); h.setUint32(4, 36 + size, true); str(8, 'WAVE'); str(12, 'fmt '); h.setUint32(16, 16, true);
      h.setUint16(20, o.bits === 32 ? 3 : 1, true); h.setUint16(22, 2, true); h.setUint32(24, o.rate, true);
      h.setUint32(28, o.rate * 2 * bytes, true); h.setUint16(32, 2 * bytes, true); h.setUint16(34, o.bits, true);
      str(36, 'data'); h.setUint32(40, size, true);
      const out = [h.buffer], count = parts.length;
      for (let i = 0; i < count; i++) {
        const x = new Float32Array(await parts[i].arrayBuffer()), n = x.length;
        parts[i] = null;
        if (o.bits === 32) { for (let k = 0; k < n; k++) x[k] /= peak; out.push(new Blob([x])); }
        else if (o.bits === 16) {
          const y = new Int16Array(n);
          for (let k = 0; k < n; k++) y[k] = Math.round(x[k] / peak * 32767);
          out.push(new Blob([y]));
        } else {
          const y = new Uint8Array(n * 3);
          for (let k = 0, p = 0; k < n; k++) { const q = Math.round(x[k] / peak * 8388607); y[p++] = q; y[p++] = q >> 8; y[p++] = q >> 16; }
          out.push(new Blob([y]));
        }
        postMessage({ type: 'progress', p: 0.9 + 0.1 * (i + 1) / count });
        await pause();
        if (cancelled) throw new Error('cancel');
      }
      return { blob: new Blob(out, { type: 'audio/wav' }), cut: info.cut };
    }

    let data = null, text = null;
    onmessage = async e => {
      const m = e.data;
      if (m.type === 'cancel') { cancelled = true; return; }
      try {
        if (m.type === 'parse') {
          if (m.file) text = decode(await m.file.arrayBuffer());
          data = null;
          data = parseText(text, m.comma);
          if (!data.ambiguous) text = null;                            // больше не понадобится
          postMessage({ type: 'parsed', info: describe(data) });
        } else if (m.type === 'render') {
          cancelled = false;
          const r = await render(data, m.opts);
          postMessage({ type: 'done', blob: r.blob, cut: r.cut });
        }
      } catch (err) {
        postMessage({ type: 'error', cancelled: err.message === 'cancel', text: err.message || String(err) });
      }
    };
  }

  /* ===================================================================== Окно */
  const MB = 1024 * 1024, MAX_FILE = 150 * MB, MAX_WAV = 1024 * MB, APP_SAVE = 64 * MB;
  const phone = () => MW.isApp || matchMedia('(pointer: coarse)').matches;
  const comfort = () => MW.isApp ? APP_SAVE - MB : phone() ? 150 * MB : 400 * MB;        // отрезок по умолчанию
  const nf = (v, d = 3) => Number(v).toLocaleString('ru-RU', { maximumFractionDigits: d });
  const mb = b => b < MB ? Math.max(1, Math.round(b / 1024)) + ' КБ' : nf(b / MB, b < 10 * MB ? 1 : 0) + ' МБ';
  const clock = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

  const HTML = `
    <div class="mw-dialog csvs" role="dialog" aria-modal="true" aria-labelledby="csvsTitle">
      <div class="csvs-head"><b id="csvsTitle">Частоты из файла</b><button type="button" class="csvs-x" data-id="close" aria-label="Закрыть">×</button></div>
      <button type="button" class="mw-btn primary csvs-wide" data-id="pick">Выбрать файл CSV или TXT</button>
      <details class="csvs-help"><summary>Формат файла и примеры</summary>
        <p><b>1. Список частот.</b> Одна строка, одна частота. Звучат все сразу, хоть полмиллиона.</p>
        <pre>Частота, Гц;Громкость;Фаза, °
528;100;0
264,5;60;90
1056,125;20;</pre>
        <ul>
          <li><b>Частота</b> обязательна.</li>
          <li><b>Громкость</b> по желанию, без неё 100. Единицы любые, важно соотношение. Для децибел назовите столбец «дБ».</li>
          <li><b>Фаза</b> по желанию, в градусах: sin(2πft + фаза).</li>
          <li>Заголовок по желанию. Без него порядок столбцов как здесь.</li>
        </ul>
        <p><b>2. Частоты по времени.</b> Одна строка, один момент. Так устроена таблица кадров из «Вихрей Хладни».</p>
        <pre>Время, с;f1, Гц;дБ1;f2, Гц;дБ2
0;264;-6;528;-12
0,5;270;-6;;</pre>
        <ul>
          <li><b>Заголовок, Время и f1</b> обязательны. Время в секундах, по возрастанию.</li>
          <li><b>дБ1, f2, дБ2, f3…</b> по желанию. Пустая ячейка: этой частоты сейчас нет. Лишние столбцы не мешают.</li>
        </ul>
        <p><b>3. Строка из программы:</b> 528,100; 264,60; 1056,20.</p>
        <p>Файл CSV или TXT. Столбцы делит точка с запятой или табуляция, дробная часть через запятую или точку.</p>
        <div class="csvs-grid">
          <button type="button" class="mw-btn" data-id="ex1">Скачать: список</button>
          <button type="button" class="mw-btn" data-id="ex2">Скачать: по времени</button>
        </div>
      </details>
      <div class="csvs-info" data-id="info" aria-live="polite" hidden></div>
      <div data-id="opts" hidden>
        <label class="csvs-f" data-id="commaBox">Запятая в числах<select data-id="comma"><option value="sep">отделяет громкость: 528,100</option><option value="dec">десятичная: 432,5</option></select></label>
        <label class="csvs-f" data-id="modeBox">Как озвучить таблицу<select data-id="mode"><option value="all">1. Все частоты всех кадров сразу</option><option value="time">2. По времени, кадр за кадром</option></select></label>
        <div class="csvs-grid">
          <label class="csvs-f">Сдвиг правого канала, °<input type="number" data-id="shift" min="0" max="360" step="any"></label>
          <label class="csvs-f">Bi: разность F / 2ⁿ<select data-id="bi"><option value="0">выключен</option></select></label>
          <label class="csvs-f" data-id="speedBox">Скорость смены кадров<select data-id="speed"><option value="1">×1</option><option value="2">×2</option><option value="4">×4</option><option value="8">×8</option></select></label>
          <label class="csvs-f" data-id="fromBox">С какой секунды таблицы<input type="number" data-id="from" min="0" step="any" value="0"></label>
          <label class="csvs-f">Длительность записи, с<input type="number" data-id="dur" min="0.1" step="any" value="60"></label>
          <label class="csvs-f">Дискретизация<select data-id="rate"><option value="24000">24 кГц</option><option value="48000" selected>48 кГц</option><option value="96000">96 кГц</option><option value="192000">192 кГц</option></select></label>
          <label class="csvs-f csvs-two">Битность<select data-id="bits"><option value="16">16 бит</option><option value="24" selected>24 бит</option><option value="32">32 бит (float)</option></select></label>
          <label class="csvs-f csvs-two" data-id="scatterBox">Начальные фазы<select data-id="scatter"><option value="0">все с нуля, как в генераторе</option><option value="1">вразброс: громче, когда частот много</option></select></label>
        </div>
        <div class="csvs-note" data-id="est"></div>
        <button type="button" class="mw-btn primary csvs-wide" data-id="go">Рассчитать</button>
      </div>
      <div class="csvs-bar" data-id="bar" hidden><i></i></div>
      <div class="csvs-err" data-id="err" role="alert"></div>
      <div data-id="result" hidden>
        <div class="csvs-info" data-id="recInfo"></div>
        <audio controls data-id="audio" preload="metadata"></audio>
        <div class="csvs-cap">Открыть запись</div>
        <div class="csvs-grid" data-id="targets"></div>
        <div class="csvs-grid csvs-end">
          <button type="button" class="mw-btn" data-id="save">Сохранить WAV</button>
          <button type="button" class="mw-btn" data-id="drop">Удалить запись</button>
        </div>
      </div>
    </div>`;

  // Примеры файлов: по ним составляют свои. Строки с # программа пропускает
  const EXAMPLES = {
    ex1: ['primer-spisok-chastot.csv', [
      '# Список частот: все звучат одновременно',
      '# Частота - обязательно. Громкость и фаза - по желанию: пустая громкость = 100 и пустая фаза = 0',
      '# Громкость в любых единицах: важно только соотношение. Для децибел назовите столбец дБ',
      'Частота, Гц;Громкость;Фаза, °', '528;100;0', '264,5;60;90', '1056,125;20;', '60,987;;', '7000;12,5;45']],
    ex2: ['primer-po-vremeni.csv', [
      '# Частоты по времени: одна строка - один момент времени',
      '# Время и f1 - обязательно. Остальные столбцы f2 f3 и дальше - по желанию. Пустая ячейка = этой частоты сейчас нет',
      '# дБ1 дБ2 - громкость и тоже по желанию. 0 - самая большая и -20 - в 10 раз тише',
      'Время, с;f1, Гц;дБ1;f2, Гц;дБ2;f3, Гц;дБ3', '0;264;-6;528;-12;;', '0,5;264;-6;528;-10;1056;-20', '1;270;-6;540;-10;1056;-18',
      '1,5;276,5;-8;552;-10;;', '2;276,5;-12;552;-14;;']]
  };

  // Куда можно передать запись. max — предел самой страницы
  const TARGETS = [
    { page: 'processorG', title: 'Фазовращатель' },
    { page: 'Spector_bin', title: 'Спектры биений' },
    { page: 'Vortex-gen', title: 'Vortex' },
    { page: 'chladni-vortex', title: 'Вихри Хладни', max: 200 * MB },
    { page: 'hladni', title: 'Фигуры Хладни' },
    { page: 'Optifreq', title: 'Акусто-оптика' }
  ];

  let opened = false;
  function open(cfg) {
    if (opened) return;
    opened = true;
    cfg = cfg || {};
    const wrap = document.createElement('div');
    wrap.className = 'mw-modal';
    wrap.innerHTML = HTML;
    const $ = id => wrap.querySelector('[data-id="' + id + '"]');
    const before = document.activeElement;
    let worker = null, info = null, file = null, busy = false, rec = null, url = '', closed = false;

    for (let n = 5; n <= 14; n++) $('bi').add(new Option('n = ' + n, n));
    $('bi').value = cfg.bi ? cfg.n : 0;
    $('shift').value = isFinite(cfg.shift) ? cfg.shift : 90;

    const fail = t => { $('err').textContent = t || ''; };
    const val = (id, lo, hi, def) => { const v = parseFloat(String($(id).value).replace(',', '.')); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; };
    const byTime = () => info.kind === 'frames' && $('mode').value === 'time';
    const span = () => byTime() ? info.t1 - info.t0 + info.hop : 3600;
    function options() {
      const from = byTime() ? val('from', 0, Math.max(0, span() - 0.1), 0) : 0;
      const bi = +$('bi').value, speed = byTime() ? +$('speed').value : 1, max = (span() - from) / speed;
      return {
        from, speed, dur: val('dur', 0.1, max, Math.min(60, max)), rate: +$('rate').value, bits: +$('bits').value,
        shift: val('shift', -360, 360, 0), bi: bi > 0, n: bi, together: !byTime(), scatter: $('scatter').value === '1'
      };
    }
    const bytesOf = o => o.dur * o.rate * o.bits / 4;

    function estimate() {
      if (!info) return;
      const o = options(), size = bytesOf(o), top = info.hi * (1 + (o.bi ? Math.pow(2, -o.n - 1) : 0)), notes = [];
      notes.push('Запись ' + clock(o.dur) + ', файл ' + mb(size) + '.');
      if (byTime() && o.dur < (span() - o.from) / o.speed - 0.5) notes.push('Это отрезок: вся таблица ' + clock(span() / o.speed) + '.');
      if (byTime() && o.speed > 1) notes.push('Кадры идут быстрее в ' + o.speed + (o.speed === 8 ? ' раз' : ' раза') + ', частоты и биения те же.');
      if (top >= o.rate / 2) notes.push('Частоты от ' + nf(o.rate / 2000) + ' кГц в файл не попадут: возьмите дискретизацию больше.');
      if (size > MAX_WAV) notes.push('Слишком большой файл: уменьшите длительность.');
      else if (MW.isApp && size > APP_SAVE) notes.push('Приложение сохраняет файлы до 64 МБ.');
      else if (size > comfort()) notes.push(phone() ? 'Телефону может не хватить памяти.' : 'Большой файл: другим страницам может не хватить памяти.');
      $('est').textContent = notes.join(' ');
      $('go').disabled = !busy && size > MAX_WAV;
    }

    function setBusy(on) {
      busy = on;
      $('bar').hidden = !on;
      $('bar').firstChild.style.width = '0';
      $('go').textContent = on ? 'Остановить расчёт' : 'Рассчитать';
      $('pick').disabled = on;
      wrap.querySelectorAll('[data-id="opts"] input, [data-id="opts"] select').forEach(x => { x.disabled = on; });
      if (!on) estimate();
    }

    function startWorker() {
      if (worker) return;
      const src = URL.createObjectURL(new Blob(['(' + workerMain + ')()'], { type: 'text/javascript' }));
      worker = new Worker(src);
      URL.revokeObjectURL(src);
      worker.onmessage = e => { if (!closed) onWorker(e.data); };
      worker.onerror = e => {                                          // чаще всего не хватило памяти
        e.preventDefault();
        worker.terminate(); worker = null; info = null;
        setBusy(false); $('opts').hidden = true; $('info').hidden = true;
        fail('Расчёт прервался: ' + (e.message || 'не хватило памяти') + '. Выберите файл ещё раз и уменьшите длительность.');
      };
    }

    function onWorker(m) {
      if (m.type === 'progress') { $('bar').firstChild.style.width = Math.round(m.p * 100) + '%'; return; }
      if (m.type === 'parsed') { info = m.info; showInfo(); return; }
      if (m.type === 'error') {
        const wasRender = busy;
        setBusy(false);
        if (!wasRender) { info = null; $('info').hidden = true; $('opts').hidden = true; }
        fail(m.cancelled ? 'Расчёт остановлен.' : m.text);
        return;
      }
      if (m.type === 'done') {
        setBusy(false);
        const o = job, base = file.name.replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/_bi\d+/gi, '').trim().slice(0, 60) || 'chastoty';
        const name = base + (o.shift ? '_' + String(Math.round(o.shift * 100) / 100).replace('.', '-') + 'gr' : '') + (info.kind === 'frames' ? (o.together ? '_vse' : '_vremya' + (o.speed > 1 ? '_x' + o.speed : '')) : '') + (o.bi ? '_bi' + o.n : '') + '.wav';   // по _biN анализатор узнаёт запись Bi
        if (m.cut) fail('Не вошло ' + nf(m.cut) + ' значений: они выше ' + nf(o.rate / 2000) + ' кГц. Возьмите дискретизацию больше.');
        const r = { blob: m.blob, name, dur: o.dur };
        showRecord(r);
        // копия в хранилище браузера: по ней запись откроют другие страницы и она переживёт перезагрузку
        r.saved = MW.recording.put(r).then(() => true, e => { console.warn('[csv-sound]', e); return false; });
        $('result').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }

    function showInfo() {
      const box = $('info'), i = info, b = document.createElement('b');
      box.hidden = false; box.textContent = '';
      b.textContent = file.name.slice(0, 120);
      const range = i.lo === i.hi ? nf(i.lo) + ' Гц' : nf(i.lo) + ' … ' + nf(i.hi) + ' Гц';
      let t;
      if (i.kind === 'frames') t = `Таблица по времени: кадров ${nf(i.frames)}, шаг ${nf(i.hop)} с, всего ${clock(i.t1 - i.t0)}. В кадре до ${i.top} частот, ${range}.`;
      else {
        t = `Список: частот ${nf(i.count)}, ${range}. ` + (i.hasPhase ? 'Фазы взяты из файла. ' : '') + (i.db ? 'Громкость в дБ. ' : '') +
          'Начало: ' + i.sample.map(s => nf(s[0]) + ' Гц' + (i.levels && !i.db ? ' (' + nf(s[1]) + ')' : '')).join(', ') + (i.count > 4 ? '…' : '.');
      }
      if (i.bad) t += ` Пропущено значений без частоты: ${nf(i.bad)}.`;
      box.append(b, document.createElement('br'), t);
      $('commaBox').hidden = !i.ambiguous;
      $('modeBox').hidden = i.kind !== 'frames';
      $('scatter').value = i.count > 64 ? '1' : '0';
      if (i.hi * 1.02 >= 24000) $('rate').value = i.hi * 1.02 < 48000 ? '96000' : '192000';
      else $('rate').value = '48000';
      setMode();
      $('opts').hidden = false;
    }

    function setMode() {
      $('fromBox').hidden = $('speedBox').hidden = !byTime();
      $('scatterBox').hidden = byTime() || info.hasPhase;
      $('from').value = 0;
      const perSec = bytesOf({ dur: 1, rate: +$('rate').value, bits: +$('bits').value });
      $('dur').value = byTime() ? Math.min(Math.round(span() / $('speed').value * 1000) / 1000, Math.floor(comfort() / perSec)) : 60;
      estimate();
    }

    function showRecord(r) {
      const a = $('audio');
      if (url) { a.pause(); URL.revokeObjectURL(url); }
      rec = r; url = '';
      $('result').hidden = !r;
      if (!r) { a.removeAttribute('src'); a.load(); return; }
      url = URL.createObjectURL(r.blob);
      a.src = url;
      const b = document.createElement('b');
      b.textContent = r.name;
      $('recInfo').textContent = '';
      $('recInfo').append('Готовая запись: ', b, ', ' + clock(r.dur) + ', ' + mb(r.blob.size) + '.');
      for (const t of $('targets').children) {
        const max = TARGETS[t.dataset.i].max;
        t.disabled = !!max && r.blob.size > max;
        t.title = t.disabled ? 'Эта страница открывает файлы до ' + mb(max) + ': уменьшите длительность, битность или дискретизацию' : '';
      }
      $('save').disabled = MW.isApp && r.blob.size > APP_SAVE;
      $('save').title = $('save').disabled ? 'Приложение сохраняет файлы до 64 МБ' : '';
    }

    let job = null;
    function close() {
      if (closed) return;
      closed = true; opened = false;
      if (worker) worker.terminate();
      const a = $('audio');
      a.pause(); a.removeAttribute('src'); a.load();
      if (url) URL.revokeObjectURL(url);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pagehide', onHide);
      wrap.remove();
      if (before && before.focus) before.focus();
    }
    const onHide = () => $('audio').pause();
    function onKey(e) {
      if (document.body.lastElementChild !== wrap && document.querySelectorAll('.mw-modal').length > 1) return;   // поверх открыто другое окно
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!busy) close(); }
      else if (e.key === 'Tab') {
        const f = [...wrap.querySelectorAll('button, input, select, summary, audio')].filter(x => !x.disabled && x.offsetParent);
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }

    $('close').addEventListener('click', close);
    $('pick').addEventListener('click', async () => {
      const f = await MW.csv.pick('.csv,.txt,.tsv,.dat,text/csv,text/plain,text/tab-separated-values');
      if (!f || closed || busy) return;
      fail('');
      if (f.size > MAX_FILE) { fail('Файл больше 150 МБ.'); return; }
      file = f; info = null;
      $('opts').hidden = true;
      $('info').hidden = false; $('info').textContent = 'Читаю «' + f.name.slice(0, 80) + '»…';
      $('comma').value = 'sep';
      startWorker();
      worker.postMessage({ type: 'parse', file: f, comma: '' });
    });
    for (const id in EXAMPLES) $(id).addEventListener('click', () => {
      MW.saveFile(EXAMPLES[id][0], new Blob(['\uFEFF' + EXAMPLES[id][1].join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' })).catch(e => fail('Не удалось сохранить: ' + (e && e.message || e)));
    });
    $('comma').addEventListener('change', () => { fail(''); worker.postMessage({ type: 'parse', comma: $('comma').value }); });
    $('mode').addEventListener('change', setMode);
    $('speed').addEventListener('change', setMode);
    $('opts').addEventListener('input', estimate);
    $('go').addEventListener('click', () => {
      if (busy) { worker.postMessage({ type: 'cancel' }); return; }
      if (!info) return;
      fail('');
      job = options();
      if (byTime()) $('from').value = job.from;
      $('dur').value = job.dur;
      setBusy(true);
      worker.postMessage({ type: 'render', opts: job });
    });
    $('audio').addEventListener('play', () => { if (cfg.stop) cfg.stop(); });      // не вместе со звуком страницы
    TARGETS.forEach((t, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'mw-btn'; b.textContent = t.title; b.dataset.i = i; b.dataset.page = t.page;
      b.addEventListener('click', async () => {
        const r = rec;
        $('audio').pause();
        if (cfg.stop) cfg.stop();
        if (t.page === 'Spector_bin') { MW.openSpectrum(r.blob, r.name); return; }           // поверх страницы: окно остаётся, можно открыть и в другом месте
        if (t.page === document.documentElement.getAttribute('data-mw-page')) { close(); MW.recording.feed(r); return; }
        b.disabled = true;
        const ok = await r.saved;
        b.disabled = false;
        if (closed) return;
        if (ok === false) { fail('В браузере не хватает места, чтобы передать запись. Сохраните WAV и откройте его на нужной странице.'); return; }
        MW.recording.openIn(t.page);
      });
      $('targets').appendChild(b);
    });
    $('save').addEventListener('click', () => { MW.saveFile(rec.name, rec.blob).catch(e => fail('Не удалось сохранить: ' + (e && e.message || e))); });
    $('drop').addEventListener('click', () => { showRecord(null); fail(''); MW.recording.remove().catch(() => {}); });

    document.addEventListener('keydown', onKey, true);
    window.addEventListener('pagehide', onHide);
    document.body.appendChild(wrap);
    $('pick').focus();
    // прошлая запись ещё цела: её можно открыть в другом месте без нового расчёта
    MW.recording.get().then(r => { if (r && !rec && !closed && !busy) { r.saved = Promise.resolve(true); showRecord(r); } }).catch(() => {});
  }

  MW.csvSound = { open };
})();
