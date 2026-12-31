/* Частоты из файла (CSV / TXT) -> звук: расчёт записи WAV без осцилляторов.
   MW.csvSound.open({ shift, bi, n, stop })  — окно: выбор файла, расчёт, передача записи на другие страницы.
     shift — сдвиг правого канала в градусах, bi / n — режим Bi, stop — остановить звук страницы.

   Файл читает parseText(): это единственное место, которое знает о столбцах. Новый формат = правка только там.
   Результат разбора один из двух:
     { kind: 'list',   f, a, p | null }          все частоты звучат одновременно (p — фаза в долях оборота)
     { kind: 'frames', t, start, f, a }          частоты по времени: кадр k = элементы start[k] … start[k+1]-1
   Таблицу кадров можно озвучить тремя способами: все частоты всех кадров сразу (как список), по времени
   или по очереди: каждая частота каждого кадра звучит отдельно, с паузой или потоком без пауз.
   Если в таблице полный спектр с фазами (STFT, строка META с sr, n_fft, hop), у кадров есть ещё поле stft:
   тогда по времени звук восстанавливается точно, обратным преобразованием, а не похожими тонами.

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
      if (has('|')) return { sep: '|' };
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

      const meta = first ? readMeta(lines.slice(0, first)) : null;
      const rows = { length: lines.length - first, at: i => splitLine(lines[first + i], sep) };
      if (head) {
        const timeCol = head.findIndex(h => /^(время|time|сек|t$|t[ ,(\[])/i.test(h));
        const cols = [];
        head.forEach((h, i) => {
          const m = /^(?:f|freq|frequency|частота)\s*_?(\d+)\s*(?:$|[,(\[])/i.exec(h);
          if (m) cols.push({ n: m[1], f: i, v: -1, p: -1 });
        });
        const pCol = head.findIndex(h => /^(phase|фаз|φ|ph$|ph[ ,(\[])/i.test(h));
        const rad = pCol >= 0 && /рад|rad/i.test(head[pCol]);
        for (const c of cols) c.p = head.findIndex(h => new RegExp('^(?:phase|фаза|φ)\\s*_?' + c.n + '\\s*(?:$|[,(\\[])', 'i').test(h));
        for (const c of cols) c.v = head.findIndex(h => new RegExp('^(?:дб|db|громкость|уровень|амплитуда|vol|volume|amp|level|a|v)\\s*_?' + c.n + '\\s*(?:$|[,(\\[])', 'i').test(h));
        const fCol = head.findIndex(h => /^(f$|f[ ,(\[]|freq|част|hz|гц)/i.test(h));
        const vCol = head.findIndex(h => LEVEL.test(h));
        if (timeCol >= 0 && meta && !cols.length && fCol >= 0 && vCol >= 0 && pCol >= 0)
          return stftOf(rows, { t: timeCol, f: fCol, v: vCol, p: pCol }, meta, rad, isDb(head[vCol]));
        if (timeCol >= 0 && (cols.length || fCol >= 0))
          return framesOf(rows, timeCol, cols.length ? cols : [{ f: fCol, v: vCol, p: pCol }], head, rad);
        if (fCol >= 0 || cols.length)
          return listOf(rows, { f: fCol >= 0 ? fCol : cols[0].f, v: vCol, p: pCol },
            { db: vCol >= 0 && isDb(head[vCol]), rad });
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

    function framesOf(rows, timeCol, cols, head, rad) {
      const n = rows.length, t = [], start = [];
      let cap = Math.min(MAX_TONES, n * cols.length), f = new Float64Array(cap), a = new Float64Array(cap), p = new Float64Array(cap), hasP = false;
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
          const ph = c.p >= 0 ? num(r[c.p]) : NaN;
          if (isFinite(ph)) { hasP = true; p[k] = rad ? ph / TAU : ph / 360; }
          f[k] = y; a[k++] = v;
        }
        top = Math.max(top, k - start[start.length - 1]);
      }
      start.push(k);
      if (!k) throw new Error('В таблице нет ни одной частоты.');
      if (t.length < 2) {                                              // один кадр — обычный список
        for (let i = 0; i < k; i++) a[i] = isFinite(a[i]) ? (neg ? Math.pow(10, a[i] / 20) : a[i]) : (neg ? 1 : 100);
        return { kind: 'list', f: f.slice(0, k), a: a.slice(0, k), p: hasP ? p.slice(0, k) : null, bad, db: neg };
      }
      for (let i = 0; i < k; i++) a[i] = isFinite(a[i]) ? (neg ? Math.pow(10, a[i] / 20) : a[i]) : (neg ? 1 : 100);
      return { kind: 'frames', t: Float64Array.from(t), start: Int32Array.from(start), f: f.slice(0, k), a: a.slice(0, k), p: hasP ? p.slice(0, k) : null, bad, top };
    }

    /* ---------- полный спектр по кадрам (STFT) ----------
       META|sr=44100|n_fft=2048|hop=512|frames=36|bins=1025|length=18176
       Кадр | Время(с) | Частота(Гц) | Индекс | Амплитуда | Фаза(рад)            порядок строк любой */
    function readMeta(lines) {
      for (const l of lines) {
        const g = k => { const m = new RegExp('(?:^|[^a-z_])' + k + '\\s*[=:]\\s*(\\d+)', 'i').exec(l); return m ? +m[1] : 0; };
        const sr = g('sr') || g('sample_rate'), N = g('n_fft'), H = g('hop') || g('hop_length');
        // размер окна — степень двойки, шаг не больше половины окна: иначе остаётся обычная таблица кадров
        if (sr >= 1000 && sr <= 768000 && N >= 64 && N <= 65536 && (N & (N - 1)) === 0 && H >= 1 && H <= N / 2)
          return { sr, N, H, frames: g('frames'), length: g('length') };
      }
      return null;
    }

    function stftOf(rows, col, m, rad, db) {
      const n = rows.length, bins = m.N / 2 + 1;
      if (n > MAX_TONES) throw new Error('В файле больше 4 миллионов значений.');
      const idx = new Int32Array(n), bin = new Int32Array(n), amp = new Float64Array(n), ph = new Float64Array(n);
      let k = 0, bad = 0, last = 0;
      for (let i = 0; i < n; i++) {
        const r = rows.at(i), t = num(r[col.t]), f = num(r[col.f]), a = num(r[col.v]), p = num(r[col.p]);
        const q = Math.round(t * m.sr / m.H), b = Math.round(f * m.N / m.sr);
        if (!isFinite(t + f + a + p) || q < 0 || b < 0 || b >= bins || (!db && a < 0)) { bad++; continue; }
        idx[k] = q; bin[k] = b; amp[k] = db ? Math.pow(10, a / 20) : a; ph[k++] = rad ? p : p * TAU / 360;
        if (q > last) last = q;
      }
      if (!k) throw new Error('Не нашёл ни одной строки с временем, частотой, амплитудой и фазой.');
      const count = last + 1;
      if (count * bins > 2 * MAX_TONES) throw new Error('Время в файле не сходится со строкой META: слишком много кадров.');
      const re = new Float32Array(count * bins), im = new Float32Array(count * bins), seen = new Uint8Array(count * bins), full = new Uint8Array(count);
      let filled = 0;
      for (let i = 0; i < k; i++) {
        const j = idx[i] * bins + bin[i];
        if (!seen[j]) { seen[j] = 1; filled++; }
        full[idx[i]] = 1;
        re[j] = amp[i] * Math.cos(ph[i]); im[j] = amp[i] * Math.sin(ph[i]);
      }
      // те же данные как обычные кадры: для режима «все частоты сразу»; фаза спектра отсчитана от косинуса, у нас синус
      const t = [], start = [], F = [], A = [], P = [];
      let top = 0;
      for (let q = 0; q < count; q++) {
        if (!full[q]) continue;
        t.push(q * m.H / m.sr); start.push(F.length);
        for (let b = 1; b < bins; b++) {
          const j = q * bins + b, a = Math.hypot(re[j], im[j]);
          if (a > 0) { F.push(b * m.sr / m.N); A.push(a); P.push(Math.atan2(im[j], re[j]) / TAU + 0.25); }
        }
        top = Math.max(top, F.length - start[start.length - 1]);
      }
      start.push(F.length);
      if (!F.length) throw new Error('Все амплитуды в файле равны нулю.');
      const d = { f: Float64Array.from(F), a: Float64Array.from(A), p: Float64Array.from(P), bad };
      const want = Math.max(m.frames, count), part = { frames: t.length, of: want, bins, share: filled / (want * bins) };
      if (t.length < 2) return Object.assign(d, { kind: 'list', part });
      // librosa ставит центр кадра k на отсчёт k·hop; без центрирования кадр с него начинается
      const center = !(m.length && m.frames === 1 + Math.floor((m.length - m.N) / m.H));
      const natural = (count - 1) * m.H + (center ? 0 : m.N);
      const length = m.length >= natural - m.N && m.length <= natural + m.N ? m.length : Math.max(natural, m.H);
      const stft = { sr: m.sr, N: m.N, H: m.H, bins, count, center, length, re, im };
      Object.assign(stft, findWindow(stft));
      return Object.assign(d, { kind: 'frames', t: Float64Array.from(t), start: Int32Array.from(start), top, stft, part });
    }

    const WINDOWS = {
      'Ханна': x => 0.5 - 0.5 * Math.cos(TAU * x), 'Хэмминга': x => 0.54 - 0.46 * Math.cos(TAU * x),
      'Блэкмана': x => 0.42 - 0.5 * Math.cos(TAU * x) + 0.08 * Math.cos(2 * TAU * x), 'прямоугольное': () => 1
    };
    const windowOf = (name, N) => Float64Array.from({ length: N }, (_, i) => WINDOWS[name](i / N));

    // Каким окном считали спектр, в файле не сказано. Берём то, при котором соседние кадры описывают один и тот же звук.
    // error — доля энергии, на которую кадры расходятся: около 0, если восстановление точное
    function findWindow(s) {
      const { N, H, bins } = s, fft = makeFft(N);
      let loud = 0, best = -1;
      for (let q = 0; q < s.count; q++) {
        let e = 0;
        for (let j = q * bins; j < (q + 1) * bins; j++) e += s.re[j] * s.re[j] + s.im[j] * s.im[j];
        if (e > best) { best = e; loud = q; }
      }
      const half = Math.ceil(N / H) + 8, a = Math.max(0, Math.min(loud - half, s.count - 2 * half)), b = Math.min(s.count, a + 2 * half);
      const frames = [];
      for (let q = a; q < b; q++) {
        const re = new Float64Array(N), im = new Float64Array(N);
        for (let k = 0; k < bins; k++) {
          const j = q * bins + k;
          re[k] = s.re[j];
          if (k && k < N / 2) { im[k] = s.im[j]; re[N - k] = re[k]; im[N - k] = -im[k]; }
        }
        fft(re, im); frames.push(re);
      }
      let out = { window: 'Ханна', error: 1 };
      for (const name in WINDOWS) {
        const w = windowOf(name, N), len = (frames.length - 1) * H + N, x = new Float64Array(len), g = new Float64Array(len);
        frames.forEach((y, i) => { for (let n = 0; n < N; n++) { x[i * H + n] += y[n] * w[n]; g[i * H + n] += w[n] * w[n]; } });
        let e = 0, all = 0;
        frames.forEach((y, i) => { for (let n = 0; n < N; n++) { const m = i * H + n, d = y[n] - w[n] * x[m] / Math.max(g[m], 1e-9); e += d * d; all += y[n] * y[n]; } });
        if (all > 0 && e / all < out.error) out = { window: name, error: e / all };
      }
      if (out.error > 0.01) out.window = 'Ханна';                        // данные неполные: берём самое обычное
      return out;
    }

    function describe(d) {
      let lo = Infinity, hi = 0;
      for (const x of d.f) { if (x < lo) lo = x; if (x > hi) hi = x; }
      const s = { kind: d.kind, count: d.f.length, lo, hi, bad: d.bad, ambiguous: !!d.ambiguous, hasPhase: !!d.p, db: !!d.db, levels: d.levels !== false, sample: [] };
      if (d.kind === 'frames') {
        s.frames = d.t.length; s.top = d.top; s.t0 = d.t[0]; s.t1 = d.t[d.t.length - 1]; s.hop = medianHop(d.t);
        s.hist = new Int32Array(9600);                                 // сколько частот в каждой 1/480 октавы от 1 Гц
        for (const x of d.f) s.hist[Math.max(0, Math.min(9599, Math.floor(Math.log2(x) * 480)))]++;
        s.rising = rising(d);
        if (d.stft) s.stft = { sr: d.stft.sr, sec: d.stft.length / d.stft.sr, window: d.stft.window, error: d.stft.error };
      } else for (let i = 0; i < Math.min(4, d.f.length); i++) s.sample.push([d.f[i], d.a[i]]);
      if (d.part) s.part = d.part;
      return s;
    }
    // Частоты каждого кадра стоят от низкой к высокой, как их пишут «Вихри Хладни»: порядок внутри кадра ничего не означает,
    // а подъём, повторяясь кадр за кадром, слышен как волна громкости. В таблице с другим порядком (ноты, буквы) он не трогается
    function rising(d) {
      if (d.top < 3 || d.top > 16) return false;
      for (let k = 0; k < d.t.length; k++) for (let i = d.start[k] + 1; i < d.start[k + 1]; i++) if (!(d.f[i] > d.f[i - 1])) return false;
      return true;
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
        const own = d.p && (d.kind === 'list' || o.phases);
        let p = own ? d.p[i] : 0;
        if (!own && o.scatter) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; p = seed / 4294967296; }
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

    /* ---------- все частоты по очереди ----------
       Частоты идут в порядке файла: кадр за кадром, внутри кадра по столбцам, а при o.mix низкие и высокие вперемежку.
       Нота k занимает место [k·step, (k+1)·step).
       С паузой: o.sound секунд звука с плавными краями, затем тишина. Фаза отсчитана от начала записи, как у непрерывно
       работающих генераторов, которые включают по очереди: поэтому разность каналов Bi сохраняется от ноты к ноте.
       Потоком (step = sound): звук не прерывается, частота меняется без скачка фазы, громкость переходит плавно. */
    // Порядок для кадра из n частот (по возрастанию). Подобран так, чтобы громкость на слух (кривая A) не ходила медленной
    // волной: проверены все перестановки на таблице из 11 102 кадров. Для больших кадров: крайняя нижняя, крайняя верхняя и так далее
    const MIX = { 3: [0, 2, 1], 4: [0, 3, 1, 2], 5: [0, 4, 1, 2, 3], 6: [0, 5, 2, 1, 4, 3], 7: [0, 6, 1, 4, 3, 2, 5], 8: [0, 7, 2, 3, 6, 1, 4, 5] };
    function mixed(d) {
      const at = new Int32Array(d.f.length);
      for (let k = 0; k < d.t.length; k++) {
        const s = d.start[k], n = d.start[k + 1] - s, p = MIX[n];
        for (let j = 0; j < n; j++) at[s + j] = s + (p ? p[j] : j % 2 ? n - 1 - (j >> 1) : j >> 1);
      }
      return at;
    }
    async function renderSequence(d, o, sink) {
      if (o.mix) { const at = mixed(d); d = { f: d.f.map((_, i) => d.f[at[i]]), a: d.a.map((_, i) => d.a[at[i]]) }; }
      const sr = o.rate, total = sink.total, edge = Math.min(0.005, o.sound / 6), flow = !(o.step > o.sound);
      const count = Math.min(d.f.length - o.first, o.notes), frac = x => x - Math.floor(x), rise = u => u < edge ? 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, u) / edge) : 1;
      const high = f => f * (1 + (o.bi && f >= BI_MIN ? 1 / Math.pow(2, o.n + 1) : 0)) >= sr / 2;
      const level = k => { const i = o.first + k; return k < 0 || k >= count || high(d.f[i]) || !(d.a[i] > 0) ? 0 : o.even ? 1 : d.a[i]; };
      let cut = 0, done = 0, buf = new Float32Array(2 * Math.min(1 << 18, total));
      const phase = [0, -o.shift / 360];                               // в долях оборота, на начало ноты: только для потока
      for (let k = 0; k < count; k++) {
        const f = d.f[o.first + k], h = o.bi && f >= BI_MIN ? 1 / Math.pow(2, o.n + 1) : 0, t0 = k * o.step, amp = level(k), before = flow ? level(k - 1) : 0;
        const stop = Math.min(total, Math.ceil((t0 + o.sound) * sr - 1e-6)), last = k === count - 1;
        if (high(f)) cut++;
        for (let a = Math.ceil(t0 * sr - 1e-6); a < stop;) {
          while (a >= done + buf.length / 2) {                         // ноты прошлого куска закончены: отдаём его
            sink.push(buf); done += buf.length / 2;
            buf = new Float32Array(2 * Math.min(1 << 18, total - done));
            await sink.step(done / total);
          }
          const b = Math.min(stop, done + buf.length / 2);
          if (amp || before) for (let c = 0; c < 2; c++) {
            const g = f * (c ? 1 - h : 1 + h), th = TAU * frac(flow ? phase[c] + g * (a / sr - t0) : g * (a / sr) - (c ? o.shift / 360 : 0));
            const wr = Math.cos(TAU * g / sr), wi = Math.sin(TAU * g / sr);
            let zr = Math.cos(th), zi = Math.sin(th);
            for (let n = a; n < b; n++) {
              const u = n / sr - t0;
              buf[2 * (n - done) + c] = zi * (before + (amp - before) * rise(u)) * (flow && !last ? 1 : rise(o.sound - u));
              const x = zr * wr - zi * wi; zi = zr * wi + zi * wr; zr = x;
            }
          }
          a = b;
        }
        if (flow) for (let c = 0; c < 2; c++) phase[c] = frac(phase[c] + f * (c ? 1 - h : 1 + h) * o.sound);
      }
      while (done < total) {
        sink.push(buf); done += buf.length / 2;
        buf = new Float32Array(2 * Math.min(1 << 18, total - done));
        await sink.step(done / total);
      }
      return { cut };
    }

    /* ---------- точное восстановление по спектру с фазами ----------
       Каждый кадр обращается БПФ и складывается с соседними с тем же окном: без Bi и на скорости ×1 это исходный звук.
       Bi и скорость меняют кадры так: спектр делится на пики, у каждого по разности фаз соседних кадров находится точная
       частота f. Кадр растягивается вокруг своего центра в (1 ± 1/2^(n+1)) раз, а фаза пика доворачивается на то,
       насколько новая частота и новый шаг кадров расходятся со старыми. Поэтому у L и R разность ровно f / 2^n. */
    async function renderStft(d, o, sink) {
      const { sr, N, H, bins, count, center, re: Sr, im: Si } = d.stft, speed = o.speed || 1, w = windowOf(d.stft.window, N);
      const total = Math.max(1, Math.round(d.stft.length / speed)), skip = Math.round(o.from / speed * sr), shift = TAU * o.shift / 360;
      const at = q => Math.round(q * H / speed) - (center ? N / 2 : 0);
      const h = o.bi ? 1 / Math.pow(2, o.n + 1) : 0, plain = !h && speed === 1;
      const out = [new Float64Array(total), new Float64Array(total)], norm = new Float64Array(total);
      const fft = makeFft(N), re = new Float64Array(N), im = new Float64Array(N), re2 = new Float64Array(N), im2 = new Float64Array(N);
      const mag = new Float64Array(bins), rot = [new Float64Array(bins), new Float64Array(bins)], was = [new Float64Array(bins), new Float64Array(bins)];
      const own = new Int32Array(bins), freq = new Float64Array(bins);

      // растяжение кадра вокруг центра: синк-интерполяция, веса одни на все кадры
      const TAPS = 32, table = h ? [1 + h, 1 - h].map(k => {
        const c = new Float32Array(N * TAPS), from = new Int32Array(N);
        for (let n = 0; n < N; n++) {
          const x = N / 2 + (n - N / 2) * k, b = Math.floor(x) - TAPS / 2 + 1;
          from[n] = b;
          for (let j = 0; j < TAPS; j++) {
            const u = x - b - j, v = u / (TAPS / 2);
            c[n * TAPS + j] = Math.abs(v) >= 1 ? 0 : (u ? Math.sin(Math.PI * u) / (Math.PI * u) : 1) * (0.42 + 0.5 * Math.cos(Math.PI * v) + 0.08 * Math.cos(TAU * v));
          }
        }
        // растянутое окно чуть уже или шире исходного: поправка держит громкость L и R одинаковой
        let was = 0, now = 0;
        for (let n = 0; n < N; n++) {
          let v = 0;
          for (let j = 0; j < TAPS; j++) if (from[n] + j >= 0 && from[n] + j < N) v += w[from[n] + j] * c[n * TAPS + j];
          was += w[n] * w[n]; now += w[n] * v;
        }
        for (let i = 0; i < c.length; i++) c[i] *= was / now;
        return { c, from };
      }) : null;

      // бин b обоих каналов -> z = L + iR: оба получаются одним БПФ
      const put = (R, I, b, lr, li, rr, ri) => {
        if (b === 0 || b === N / 2) { R[b] += lr; I[b] += rr; return; }
        R[b] += lr - ri; I[b] += li + rr; R[N - b] += lr + ri; I[N - b] += rr - li;
      };

      for (let q = 0; q < count; q++) {
        const o0 = q * bins;
        re.fill(0); im.fill(0);
        if (h) { re2.fill(0); im2.fill(0); }
        if (!plain) {
          for (let b = 0; b < bins; b++) mag[b] = Math.hypot(Sr[o0 + b], Si[o0 + b]);
          // каждый бин принадлежит пику, граница — самый слабый бин между соседними пиками
          let peak = -1;
          own.fill(0);
          for (let b = 0; b < bins; b++) {
            const m = mag[b];
            if (!(m > 0 && m >= (mag[b - 1] || 0) && m > (mag[b + 1] || 0) && m >= (mag[b - 2] || 0) && m > (mag[b + 2] || 0))) continue;
            let low = peak < 0 ? 0 : peak;
            if (peak >= 0) for (let j = peak; j < b; j++) if (mag[j] < mag[low]) low = j;
            own.fill(b, low);
            peak = b;
          }
          const a = q ? o0 - bins : o0, z = q ? o0 : o0 + bins;          // кадров всегда хотя бы два
          const step = q ? at(q) - at(q - 1) : 0;
          for (let b = 0; b < bins; b++) {
            if (own[b] !== b) continue;
            const x = Sr[a + b] * Sr[z + b] + Si[a + b] * Si[z + b], y = Sr[a + b] * Si[z + b] - Si[a + b] * Sr[z + b];
            let e = Math.atan2(y, x) / TAU - b * H / N;
            e -= Math.round(e);
            freq[b] = (b / N + e / H) * sr;
            const bi = freq[b] >= BI_MIN ? h : 0;
            // поворот пика продолжается с того же места прошлого кадра
            for (let c = 0; c < 2; c++) rot[c][b] = q ? was[c][b] + TAU * freq[b] / sr * ((1 + (c ? -bi : bi)) * step - H) : 0;
          }
          for (let b = 0; b < bins; b++) if (own[b] !== b) { rot[0][b] = rot[0][own[b]]; rot[1][b] = rot[1][own[b]]; }
          was[0].set(rot[0]); was[1].set(rot[1]);
        }
        let stretched = false;
        for (let b = 0; b < bins; b++) {
          const x = Sr[o0 + b], y = Si[o0 + b];
          if (x === 0 && y === 0) continue;
          const high = h > 0 && freq[own[b]] >= BI_MIN;
          if (high && b * (1 + h) >= N / 2) continue;                    // верхний канал вышел бы за половину дискретизации
          const pl = plain ? 0 : rot[0][b], pr = (plain ? 0 : rot[1][b]) - shift;
          const cl = Math.cos(pl), sl = Math.sin(pl), cr = Math.cos(pr), sR = Math.sin(pr);
          if (high) stretched = true;
          put(high ? re2 : re, high ? im2 : im, b, x * cl - y * sl, x * sl + y * cl, x * cr - y * sR, x * sR + y * cr);
        }
        fft(re, im);
        if (stretched) fft(re2, im2);
        const p0 = at(q);
        for (let n = Math.max(0, -p0), end = Math.min(N, total - p0); n < end; n++) {
          let l = re[n], r = im[n];
          if (stretched) for (let c = 0; c < 2; c++) {
            const t = table[c], src = c ? im2 : re2, b = t.from[n], k = n * TAPS;
            let v = 0;
            for (let j = b < 0 ? -b : 0, m = Math.min(TAPS, N - b); j < m; j++) v += src[b + j] * t.c[k + j];
            if (c) r += v; else l += v;
          }
          const g = w[n], m = p0 + n;
          out[0][m] += l * g; out[1][m] += r * g; norm[m] += g * g;
        }
        if (q % 32 === 31) await sink.step(q / count);
      }
      let most = 0;
      for (let i = 0; i < total; i++) if (norm[i] > most) most = norm[i];
      for (let done = 0; done < sink.total;) {
        const len = Math.min(1 << 18, sink.total - done), x = new Float32Array(2 * len);
        for (let k = 0; k < len; k++) {
          const i = skip + done + k;
          if (i < total) { const g = 1 / Math.max(norm[i], most * 1e-3); x[2 * k] = out[0][i] * g; x[2 * k + 1] = out[1][i] * g; }
        }
        sink.push(x); done += len;
      }
      return { cut: 0 };
    }

    /* ---------- сборка WAV ----------
       Первый проход складывает звук в Blob (браузер держит его вне памяти страницы) и ищет пик,
       второй делит оба канала на один и тот же пик: файл громкий, фазы и соотношения прежние. */
    let cancelled = false;
    const pause = () => new Promise(r => setTimeout(r));
    async function render(d, o) {
      const exact = d.stft && !o.together && !o.seq;
      if (exact) o.rate = d.stft.sr;
      const total = Math.round(o.dur * o.rate), fade = Math.min(Math.round(o.rate * 0.01), total >> 1);
      // начало и конец восстановленной записи не трогаем: плавный вход нужен только у вырезанного отрезка
      const whole = exact ? d.stft.length / o.rate / (o.speed || 1) : 0;
      const fadeIn = o.seq || exact && !(o.from > 0) ? 0 : fade, fadeOut = o.seq || exact && o.from / (o.speed || 1) + o.dur > whole - 0.002 ? 0 : fade;
      if (!(total > 1)) throw new Error('Слишком короткий отрезок.');
      let parts = [], pend = [], pendLen = 0, pos = 0, peak = 0;
      const flush = () => { if (pendLen) { parts.push(new Blob(pend)); pend = []; pendLen = 0; } };
      const sink = {
        total,
        push(x) {
          const n = x.length / 2;
          for (let i = 0; i < n; i++) {
            const at = pos + i, e = Math.min(at < fadeIn ? at : fade, total - 1 - at < fadeOut ? total - 1 - at : fade);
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
      const info = o.seq ? await renderSequence(d, o, sink) : d.kind === 'list' || o.together ? await renderList(d, o, sink) : exact ? await renderStft(d, o, sink) : await renderFrames(d, o, sink);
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
  const clock = s => { if (s < 10) return nf(s, 2) + ' с'; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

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
        <p><b>3. Спектр с фазами (STFT), обычно TXT.</b> Одна строка, одна частота одного кадра, порядок любой. Из полного файла исходный звук восстанавливается точно.</p>
        <pre>META|sr=44100|n_fft=2048|hop=512
Кадр | Время(с) | Частота(Гц) | Индекс | Амплитуда | Фаза(рад)
0 | 0.0000 | 21.53 | 1 | 0.120132 | 2.152631
1 | 0.0116 | 21.53 | 1 | 0.118020 | 2.301455</pre>
        <ul>
          <li><b>Строка META</b> с sr, n_fft, hop и столбцы <b>Время, Частота, Амплитуда, Фаза</b> обязательны.</li>
          <li><b>Кадр, Индекс</b>, а в META frames, bins и length по желанию.</li>
          <li>n_fft: степень двойки, hop не больше половины n_fft. Нужны все частоты всех кадров.</li>
        </ul>
        <p><b>4. Строка из программы:</b> 528,100; 264,60; 1056,20.</p>
        <p>Файл CSV или TXT. Столбцы делит точка с запятой, табуляция или черта |, дробная часть через запятую или точку.</p>
        <div class="csvs-grid">
          <button type="button" class="mw-btn" data-id="ex1">Скачать: список</button>
          <button type="button" class="mw-btn" data-id="ex2">Скачать: по времени</button>
        </div>
      </details>
      <div class="csvs-info" data-id="info" aria-live="polite" hidden></div>
      <div data-id="opts" hidden>
        <label class="csvs-f" data-id="commaBox">Запятая в числах<select data-id="comma"><option value="sep">отделяет громкость: 528,100</option><option value="dec">десятичная: 432,5</option></select></label>
        <label class="csvs-f" data-id="modeBox">Как озвучить таблицу<select data-id="mode"><option value="all">1. Все частоты всех кадров сразу</option><option value="time">2. По времени, кадр за кадром</option><option value="seq">3. По очереди, частота за частотой</option></select></label>
        <div class="csvs-grid">
          <label class="csvs-f">Сдвиг правого канала, °<input type="number" data-id="shift" min="0" max="360" step="any"></label>
          <label class="csvs-f">Bi: разность F / 2ⁿ<select data-id="bi"><option value="0">выключен</option></select></label>
          <label class="csvs-f" data-id="speedBox">Скорость смены кадров<select data-id="speed"><option value="1">×1</option><option value="2">×2</option><option value="4">×4</option><option value="8">×8</option></select></label>
          <label class="csvs-f" data-id="fromBox">С какой секунды таблицы<input type="number" data-id="from" min="0" step="any" value="0"></label>
          <label class="csvs-f csvs-two" data-id="gapBox">Между частотами<select data-id="gap"><option value="1">с паузой: звучание 0,618, пауза 0,382</option><option value="0">потоком, без пауз</option></select></label>
          <label class="csvs-f csvs-two" data-id="evenBox">Громкость<select data-id="even"><option value="1">одинаковая: слышна каждая частота</option><option value="0">как в файле: тихие почти не слышны</option></select></label>
          <label class="csvs-f csvs-two" data-id="mixBox">Порядок частот в кадре<select data-id="mix"><option value="1">низкие и высокие вперемежку: без волны</option><option value="0">как в файле: от низкой к высокой</option></select></label>
          <label class="csvs-f" data-id="stepBox">Интервал частоты, с<input type="number" data-id="step" min="0.005" max="10" step="any" value="0.07"></label>
          <label class="csvs-f"><span data-id="durName">Длительность записи, с</span><input type="number" data-id="dur" min="0.1" step="any" value="60"></label>
          <label class="csvs-f" data-id="partBox">Фрагмент, номер<input type="number" data-id="part" min="1" step="1" value="1"></label>
          <label class="csvs-f" data-id="rateBox">Дискретизация<select data-id="rate"><option value="24000">24 кГц</option><option value="44100">44,1 кГц</option><option value="48000" selected>48 кГц</option><option value="96000">96 кГц</option><option value="192000">192 кГц</option></select></label>
          <label class="csvs-f csvs-two" data-id="bitsBox">Битность<select data-id="bits"><option value="16">16 бит</option><option value="24" selected>24 бит</option><option value="32">32 бит (float)</option></select></label>
          <label class="csvs-f csvs-two" data-id="scatterBox">Начальные фазы<select data-id="scatter"><option value="0">все с нуля, как в генераторе</option><option value="1">вразброс: громче, когда частот много</option><option value="2">из файла: совпавшие тоны разных кадров гасят друг друга</option></select></label>
        </div>
        <div class="csvs-note" data-id="est"></div>
        <button type="button" class="mw-btn primary csvs-wide" data-id="go">Рассчитать</button>
      </div>
      <div class="csvs-bar" data-id="bar" hidden><i></i></div>
      <div class="csvs-err" data-id="err" role="alert"></div>
      <div data-id="result" hidden>
        <div class="csvs-info" data-id="recInfo"></div>
        <button type="button" class="mw-btn primary csvs-wide" data-id="next" hidden></button>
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

  const GOLD = (Math.sqrt(5) - 1) / 2;                                  // «по очереди»: звучание 0,618 и пауза 0,382 заданного интервала
  const LOW = 300;                                                     // ниже этой частоты динамик телефона звучит очень тихо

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
    const inTurn = () => info.kind === 'frames' && $('mode').value === 'seq';
    const exact = () => byTime() && !!info.stft;
    const span = () => exact() ? info.stft.sec : byTime() ? info.t1 - info.t0 + info.hop : 3600;
    // «по очереди»: интервал одной частоты вмещает и звук, и паузу; запись делится на фрагменты по целому числу частот
    function turn() {
      const step = val('step', 0.005, 10, 0.07), sound = $('gap').value === '1' ? step * GOLD : step, pause = step - sound;   // общая длина от паузы не зависит
      const each = Math.min(info.count, Math.max(1, Math.floor(val('dur', 0.005, 1e9, 60) / step + 0.01)));   // частот во фрагменте
      const parts = Math.ceil(info.count / each), part = Math.round(val('part', 1, parts, 1)), first = (part - 1) * each, notes = Math.min(each, info.count - first);
      return { sound, pause, step, each, parts, part, first, notes, even: $('even').value === '1', mix: info.rising && $('mix').value === '1' };
    }
    // доля частот ниже f
    const below = f => {
      const x = Math.log2(f) * 480;
      let n = 0;
      info.hist.forEach((c, i) => { n += c * Math.min(1, Math.max(0, x - i)); });
      return n / info.count;
    };
    const share = x => x > 0.995 ? 'Почти все частоты' : 'Около ' + Math.max(1, Math.round(x * 100)) + ' % частот';
    function options() {
      const from = byTime() ? val('from', 0, Math.max(0, span() - 0.1), 0) : 0;
      const bi = +$('bi').value, speed = byTime() ? +$('speed').value : 1, q = inTurn() ? turn() : null, max = (span() - from) / speed;
      const o = {
        from, speed, dur: q ? 0 : val('dur', 0.1, max, Math.min(60, max)), rate: exact() ? info.stft.sr : +$('rate').value, bits: +$('bits').value,
        shift: val('shift', -360, 360, 0), bi: bi > 0, n: bi, together: !byTime() && !q, scatter: $('scatter').value === '1', phases: $('scatter').value === '2'
      };
      if (q) Object.assign(o, q, { seq: true, dur: q.notes * q.step });
      return o;
    }
    const bytesOf = o => o.dur * o.rate * o.bits / 4;

    // почему взят отрезок: сколько весит вся запись и какой предел мешает
    const wholeSize = (sec, o) => {
      const all = bytesOf(Object.assign({}, o, { dur: sec }));
      return all <= comfort() ? '' : ', это ' + mb(all) + (MW.isApp ? ', а приложение сохраняет файлы до 64 МБ' : '');
    };

    function estimate() {
      if (!info) return;
      const o = options(), size = bytesOf(o), top = info.hi * (1 + (o.bi ? Math.pow(2, -o.n - 1) : 0)), notes = [];
      notes.push('Запись ' + clock(o.dur) + ', файл ' + mb(size) + '.');
      if (byTime() && o.dur < (span() - o.from) / o.speed - 0.5) notes.push('Это отрезок: вся таблица ' + clock(span() / o.speed) + wholeSize(span() / o.speed, o) + '.');
      if (o.seq) {
        const whole = info.count * o.step, len = o.each * o.step, tail = (info.count - (o.parts - 1) * o.each) * o.step;
        notes.length = 0;
        notes.push('Общая длина ' + clock(whole) + ': частот ' + nf(info.count) + ', на каждую ' + nf(o.step) + ' с' + (o.pause ? ': звук ' + nf(o.sound) + ' с и пауза ' + nf(o.pause) + ' с.' : ' без пауз.'));
        if (o.parts > 1) {
          notes.push('Запись будет разделена на фрагменты: ' + nf(o.parts) + ' по ' + clock(len) + (len - tail > 0.5 ? ', последний ' + clock(tail) : '') + '. Сейчас рассчитается ' + nf(o.part) + '-й: частоты с ' + nf(o.first + 1) + '-й по ' + nf(o.first + o.notes) + '-ю, файл ' + mb(size) + '.');
          // та же запись в более лёгком файле: сколько выйдет фрагментов того же размера
          const light = Math.ceil(info.count / Math.max(1, Math.floor(comfort() / 96000 / o.step)));
          if (info.hi * 1.02 < 12000 && o.rate * o.bits > 24000 * 16 && light < o.parts) notes.push('При 24 кГц и 16 бит хватит ' + (light === 1 ? 'одного файла' : 'фрагментов: ' + nf(light)) + ', высота звука та же.');
        } else notes.push('Запись поместится в один файл, ' + mb(size) + '.');
        const click = below(6 / o.sound), low = below(LOW);
        if (click > 0.005) notes.push(share(click) + ' (ниже ' + nf(6 / o.sound, 0) + ' Гц) за ' + nf(o.sound) + ' с не успевают сделать 6 колебаний и слышны скорее как щелчок. Чтобы слышать высоту, увеличьте интервал.');
        if (low > 0.005) notes.push(share(low) + ' ниже ' + LOW + ' Гц: динамик телефона их почти не воспроизводит, слушайте в наушниках.');
      }
      if (byTime() && o.speed > 1) notes.push('Кадры идут быстрее в ' + o.speed + (o.speed === 8 ? ' раз' : ' раза') + ', частоты и биения те же.');
      if (exact()) notes.push(o.bi || o.speed > 1 ? 'Звук восстановлен по фазам, затем изменены ' + [o.bi && 'частоты каналов (Bi)', o.speed > 1 && 'темп'].filter(Boolean).join(' и ') + '.' : 'Исходный звук восстанавливается по фазам.');
      else if (top >= o.rate / 2) notes.push('Частоты от ' + nf(o.rate / 2000) + ' кГц в файл не попадут: возьмите дискретизацию больше.');
      if (size > MAX_WAV) notes.push('Слишком большой файл: уменьшите длительность.');
      else if (MW.isApp && size > APP_SAVE) notes.push('Приложение сохраняет файлы до 64 МБ.');
      else if (size > comfort()) notes.push(phone() ? 'Телефону может не хватить памяти.' : 'Большой файл: другим страницам может не хватить памяти.');
      $('est').textContent = notes.join(o.seq ? '\n' : ' ');
      $('partBox').hidden = !(o.seq && o.parts > 1);
      $('bitsBox').classList.toggle('csvs-two', o.seq ? o.parts > 1 : !exact());
      $('go').disabled = !busy && size > MAX_WAV;
    }

    function setBusy(on) {
      busy = on;
      if (on) $('next').hidden = true;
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
        const name = base + (o.shift ? '_' + String(Math.round(o.shift * 100) / 100).replace('.', '-') + 'gr' : '') + (info.kind === 'frames' ? (o.together ? '_vse' : o.seq ? (o.pause ? '_ochered' : '_potok') + (o.parts > 1 ? '_' + o.part + 'iz' + o.parts : '') : '_vremya' + (o.speed > 1 ? '_x' + o.speed : '')) : '') + (o.bi ? '_bi' + o.n : '') + '.wav';   // по _biN анализатор узнаёт запись Bi
        if (m.cut) fail('Не вошло ' + nf(m.cut) + ' значений: они выше ' + nf(o.rate / 2000) + ' кГц. Возьмите дискретизацию больше.');
        const r = { blob: m.blob, name, dur: o.dur, next: o.seq && o.part < o.parts ? [o.part + 1, o.parts] : null };
        showRecord(r);
        // копия в хранилище браузера: по ней запись откроют другие страницы и она переживёт перезагрузку
        r.saved = MW.recording.put({ blob: r.blob, name, dur: r.dur }).then(() => true, e => { console.warn('[csv-sound]', e); return false; });
        $('result').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }

    function showInfo() {
      const box = $('info'), i = info, b = document.createElement('b');
      box.hidden = false; box.textContent = '';
      b.textContent = file.name.slice(0, 120);
      const range = i.lo === i.hi ? nf(i.lo) + ' Гц' : nf(i.lo) + ' … ' + nf(i.hi) + ' Гц';
      let t;
      const p = i.part, lack = p && p.share < 0.999;
      const gap = lack ? ` В файле ${nf(p.share * 100, 1)} % данных (кадров ${nf(p.frames)} из ${nf(p.of)}): весь звук из него не восстановить.` : '';
      if (i.stft) t = `Спектр с фазами (STFT): кадров ${nf(i.frames)}, шаг ${nf(i.hop * 1000, 1)} мс, всего ${nf(i.stft.sec)} с, ${range}.` +
        (gap || (i.stft.error < 1e-4 ? ' Кадры сходятся между собой: исходный звук восстановится точно.' : ' Кадры сходятся не полностью: звук восстановится приблизительно.'));
      else if (i.kind === 'frames') t = `Таблица по времени: кадров ${nf(i.frames)}, шаг ${nf(i.hop)} с, всего ${clock(i.t1 - i.t0)}. В кадре до ${i.top} частот, во всех кадрах ${nf(i.count)}, ${range}.`;
      else {
        t = `Список: частот ${nf(i.count)}, ${range}. ` + (i.hasPhase ? 'Фазы взяты из файла. ' : '') + (i.db ? 'Громкость в дБ. ' : '') +
          'Начало: ' + i.sample.map(s => nf(s[0]) + ' Гц' + (i.levels && !i.db ? ' (' + nf(s[1]) + ')' : '')).join(', ') + (i.count > 4 ? '…' : '.') + gap;
      }
      if (i.bad) t += ` Пропущено значений без частоты: ${nf(i.bad)}.`;
      box.append(b, document.createElement('br'), t);
      $('commaBox').hidden = !i.ambiguous;
      $('modeBox').hidden = i.kind !== 'frames';
      $('scatter').value = i.count > 64 ? '1' : '0';
      if (i.hi * 1.02 >= 24000) $('rate').value = i.hi * 1.02 < 48000 ? '96000' : '192000';
      else $('rate').value = '48000';
      $('mode').options[1].text = i.stft ? '2. По времени: точный звук по фазам' : '2. По времени, кадр за кадром';
      $('mode').value = i.stft ? 'time' : 'all';
      $('scatter').options[2].hidden = $('scatter').options[2].disabled = !(i.kind === 'frames' && i.hasPhase);
      setMode();
      $('opts').hidden = false;
    }

    function setMode() {
      $('fromBox').hidden = $('speedBox').hidden = !byTime();
      $('stepBox').hidden = $('gapBox').hidden = $('evenBox').hidden = !inTurn();
      $('mixBox').hidden = !(inTurn() && info.rising);
      $('durName').textContent = inTurn() ? 'Длина фрагмента, с' : 'Длительность записи, с';
      $('scatterBox').hidden = byTime() || inTurn() || (info.kind === 'list' && info.hasPhase);
      $('rateBox').hidden = exact();                                                        // точное восстановление идёт на дискретизации самого файла
      $('from').value = 0; $('part').value = 1;
      setDur();
    }

    // длительность по умолчанию: всё, что помещается в удобный размер файла
    function setDur() {
      const perSec = bytesOf({ dur: 1, rate: exact() ? info.stft.sr : +$('rate').value, bits: +$('bits').value });
      const fit = Math.floor(comfort() / perSec), q = inTurn() ? turn() : null;
      if (q) $('dur').value = Math.ceil(Math.min(info.count, Math.max(1, Math.floor(fit / q.step))) * q.step * 1000) / 1000;
      else $('dur').value = byTime() ? Math.min(Math.round(span() / $('speed').value * 1000) / 1000, Math.floor(comfort() / perSec)) : 60;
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
      $('recInfo').append('Готовая запись: ', b, ', ' + clock(r.dur) + ', ' + mb(r.blob.size) + '.' + (r.next ? ' Сохраните её: следующий фрагмент её заменит.' : ''));
      $('next').hidden = !r.next;
      if (r.next) $('next').textContent = 'Рассчитать фрагмент ' + r.next.join(' из ');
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
      const f = await MW.csv.pick('.csv,.txt,.tsv,.dat,text/*');
      if (!f || closed || busy) return;
      fail('');
      if (f.size > MAX_FILE) { fail('Файл больше 150 МБ.'); return; }
      file = f; info = null; $('next').hidden = true;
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
    for (const id of ['step', 'gap']) $(id).addEventListener('change', () => { $('part').value = 1; setDur(); });
    for (const id of ['rate', 'bits']) $(id).addEventListener('change', () => { if (inTurn()) { $('part').value = 1; setDur(); } });
    $('dur').addEventListener('change', () => { $('part').value = 1; estimate(); });
    $('opts').addEventListener('input', () => { $('next').hidden = true; estimate(); });      // настройки уже другие: «следующий фрагмент» от прежних не подходит
    $('go').addEventListener('click', () => {
      if (busy) { worker.postMessage({ type: 'cancel' }); return; }
      if (!info) return;
      fail('');
      job = options();
      if (byTime()) $('from').value = job.from;
      if (job.seq) { $('step').value = job.step; $('part').value = job.part; $('dur').value = Math.ceil(job.each * job.step * 1000) / 1000; }
      else $('dur').value = job.dur;
      setBusy(true);
      worker.postMessage({ type: 'render', opts: job });
    });
    $('next').addEventListener('click', () => { $('part').value = rec.next[0]; estimate(); $('go').click(); });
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
