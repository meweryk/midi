/* Окна в цвет темы вместо системных alert / confirm / prompt.
   MW.alert(text), MW.confirm(text) -> Promise<boolean>, MW.prompt(text, default) -> Promise<string|null>.
   Обычный alert() заменён на неблокирующее окно в стиле сайта. */
(function () {
  'use strict';
  var chain = Promise.resolve();

  function open(opts) {
    var job = chain.then(function () {
      return new Promise(function (resolve) {
        var prev = document.activeElement;
        var wrap = document.createElement('div');
        wrap.className = 'mw-modal';
        var box = document.createElement('div');
        box.className = 'mw-dialog';
        box.setAttribute('role', opts.kind === 'alert' ? 'alertdialog' : 'dialog');
        box.setAttribute('aria-modal', 'true');
        var msg = document.createElement('p');
        msg.textContent = opts.text;
        msg.id = 'mw-dialog-text';
        box.setAttribute('aria-labelledby', msg.id);
        box.appendChild(msg);

        var input = null;
        if (opts.kind === 'prompt') {
          input = document.createElement('input');
          input.type = 'text';
          input.value = opts.value == null ? '' : String(opts.value);
          input.setAttribute('aria-labelledby', msg.id);
          box.appendChild(input);
        }

        var actions = document.createElement('div');
        actions.className = 'mw-actions';
        var cancel = null;
        if (opts.kind !== 'alert') {
          cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'mw-btn';
          cancel.textContent = 'Отмена';
          actions.appendChild(cancel);
        }
        var ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'mw-btn primary';
        ok.textContent = 'OK';
        actions.appendChild(ok);
        box.appendChild(actions);
        wrap.appendChild(box);

        function done(value) {
          document.removeEventListener('keydown', onKey, true);
          wrap.remove();
          if (prev && prev.focus) { try { prev.focus(); } catch (e) {} }
          resolve(value);
        }
        function accept() { done(opts.kind === 'prompt' ? input.value : true); }
        function dismiss() { done(opts.kind === 'prompt' ? null : opts.kind === 'alert' ? undefined : false); }
        function onKey(e) {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismiss(); }
          else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.stopPropagation(); accept(); }
          else if (e.key === 'Tab') {
            var f = box.querySelectorAll('input, button');
            var first = f[0], last = f[f.length - 1];
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
          }
        }
        ok.addEventListener('click', accept);
        if (cancel) cancel.addEventListener('click', dismiss);
        wrap.addEventListener('mousedown', function (e) { if (e.target === wrap && opts.kind !== 'prompt') dismiss(); });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(wrap);
        (input || ok).focus();
        if (input) input.select();
      });
    });
    chain = job.catch(function () {});
    return job;
  }

  var MW = self.MW = self.MW || {};
  MW.alert = function (text) { return open({ kind: 'alert', text: String(text) }); };
  MW.confirm = function (text) { return open({ kind: 'confirm', text: String(text) }); };
  MW.prompt = function (text, value) { return open({ kind: 'prompt', text: String(text), value: value }); };
  window.alert = function (text) { MW.alert(text); };
})();

/* CSV для всех страниц: разбор и запись по правилам RFC 4180.
   MW.csv.parse(text)  -> { rows: [[...]], delimiter }   кавычки, "" внутри поля, переводы строк в полях,
                                                         разделитель "," ";" или табуляция определяется сам, BOM и CRLF
   MW.csv.stringify(rows, delimiter)                     поля с разделителем, кавычкой или переводом строки берутся в кавычки
   MW.csv.download(name, text)                           скачивание с BOM (Excel правильно читает кириллицу)
   MW.csv.readFile(file)                                 читает файл: UTF-8, а при ошибке Windows-1251 (Excel); лимит 5 МБ
   MW.csv.pick(accept)                                   выбор файла: Promise<File|null> (null — пользователь отменил)
   MW.csv.num(text)                                      число с точкой или запятой; NaN, если это не число
   MW.csv.fileName(text, fallback)                       безопасное имя файла с расширением .csv
   MW.csv.safe(text) / MW.csv.name(text)                 защита имён от «формул» Excel: при выгрузке / при загрузке */
(function () {
  'use strict';
  var MW = self.MW = self.MW || {};

  function detectDelimiter(text) {
    var first = '', inQ = false;
    for (var i = 0; i < text.length; i++) {            // первая запись (с учётом кавычек)
      var ch = text[i];
      if (ch === '"') inQ = !inQ;
      if (!inQ && (ch === '\n' || ch === '\r')) break;
      first += ch;
    }
    var best = ',', bestN = 0;
    [',', ';', '\t'].forEach(function (d) {
      var n = 0, q = false;
      for (var j = 0; j < first.length; j++) {
        if (first[j] === '"') q = !q;
        else if (!q && first[j] === d) n++;
      }
      if (n > bestN) { bestN = n; best = d; }
    });
    return best;
  }

  function parse(text, delimiter) {
    text = String(text);
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var d = delimiter || detectDelimiter(text);
    var rows = [], row = [], field = '', inQ = false, n = text.length, c;
    function endRow() {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);   // пустые строки пропускаем
      row = [];
    }
    for (var i = 0; i < n; i++) {
      c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else if (c === '"' && field === '') inQ = true;
      else if (c === d) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; endRow(); }
      else field += c;
    }
    if (field !== '' || row.length) endRow();
    return { rows: rows, delimiter: d };
  }

  function stringify(rows, delimiter) {
    var d = delimiter || ',';
    return rows.map(function (r) {
      return r.map(function (v) {
        v = v == null ? '' : String(v);
        return (v.indexOf(d) >= 0 || /["\r\n]/.test(v) || /^\s|\s$/.test(v)) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(d);
    }).join('\n') + '\n';
  }

  function download(name, text) {
    var blob = new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 1000);
  }

  function readFile(file) {
    if (file.size > 5 * 1024 * 1024) return Promise.reject(new Error('Файл больше 5 МБ'));
    return file.arrayBuffer().then(function (buf) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
      catch (e) { return new TextDecoder('windows-1251').decode(buf); }
    });
  }

  function pick(accept) {
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file'; input.accept = accept || '.csv'; input.style.display = 'none';
      document.body.appendChild(input);
      input.addEventListener('change', function () { var f = input.files && input.files[0]; input.remove(); resolve(f || null); });
      input.addEventListener('cancel', function () { input.remove(); resolve(null); });
      input.click();
    });
  }

  function num(text) {
    var s = String(text == null ? '' : text).replace(/[\s\u00a0]/g, '');
    if (s === '') return NaN;
    if (s.indexOf('.') < 0) s = s.replace(',', '.');
    return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : NaN;
  }

  // Имена, начинающиеся с = + - @, Excel принимает за формулу: при выгрузке ставим апостроф, при загрузке снимаем
  function safe(v) { v = String(v == null ? '' : v); return /^[=+\-@\t\r]/.test(v) ? "'" + v : v; }
  function name(v) { return String(v == null ? '' : v).trim().replace(/^'(?=[=+\-@])/, ''); }

  function fileName(text, fallback) {
    var s = String(text == null ? '' : text).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\.csv$/i, '').trim().slice(0, 80);
    return (s || fallback || 'data') + '.csv';
  }

  MW.csv = { parse: parse, stringify: stringify, download: download, readFile: readFile, pick: pick, num: num, fileName: fileName, safe: safe, name: name };
})();

/* Общее меню проекта. Подключение (в конце <body>):
     <script src="pages.js"></script>
     <script src="menu.js"></script>
   Для страницы в подпапке: "../pages.js" и "../menu.js".
   Заголовок берётся из pages.js; свой можно задать так: <script src="menu.js" data-title="Название"></script> */
(function () {
  'use strict';
  var script = document.currentScript;
  if (!script || !self.MW_PAGES) { console.warn('menu.js: нет pages.js'); return; }
  if (window.self !== window.top) return;       // страница открыта во фрейме (например, анализатор): панель не нужна
  var root = new URL('./', script.src);
  var LOGO = 'logo.png';                           // логотип лежит в корне, рядом с index.html           // папка проекта (где лежит menu.js)

  function norm(p) { return decodeURIComponent(p).replace(/index\.html$/, ''); }
  var here = norm(location.pathname);

  function build() {
    var current = null;
    var groups = self.MW_PAGES.map(function (g) {
      return {
        name: g.group,
        items: g.items.map(function (it) {
          var url = /^https?:/.test(it.path) ? new URL(it.path) : new URL(it.path, root);
          var isHere = !it.external && norm(url.pathname) === here;
          if (isHere) current = it;
          return { title: it.title, href: url.href, here: isHere };
        })
      };
    });
    var title = script.dataset.title || (current && current.title) || document.title;

    function h(tag, cls, text) {
      var n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    }
    var BURGER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
    var CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

    var bar = h('header', 'mw-bar');
    var logoLink = h('a', 'mw-logo');
    logoLink.href = new URL('index.html', root).href;
    logoLink.setAttribute('aria-label', 'На главную');
    var logo = document.createElement('img');
    logo.src = new URL(LOGO, root).href; logo.alt = ''; logo.width = 28; logo.height = 28;
    logo.addEventListener('error', function () { logoLink.remove(); });   // нет файла: просто без логотипа
    logoLink.appendChild(logo);
    bar.appendChild(logoLink);
    bar.appendChild(h('span', 'mw-title', title));
    var burger = h('button', 'mw-burger');
    burger.type = 'button';
    burger.innerHTML = BURGER;
    burger.setAttribute('aria-label', 'Открыть меню');
    burger.setAttribute('aria-controls', 'mw-drawer');
    burger.setAttribute('aria-expanded', 'false');
    bar.appendChild(burger);

    var scrim = h('div', 'mw-scrim');
    var drawer = h('nav', 'mw-drawer');
    drawer.id = 'mw-drawer';
    drawer.setAttribute('aria-label', 'Навигация');
    drawer.inert = true;

    var head = h('div', 'mw-drawer-head');
    head.appendChild(h('span', '', 'Навигация'));
    var close = h('button', 'mw-close');
    close.type = 'button';
    close.innerHTML = CLOSE;
    close.setAttribute('aria-label', 'Закрыть меню');
    head.appendChild(close);
    drawer.appendChild(head);

    groups.forEach(function (g) {
      drawer.appendChild(h('div', 'mw-group', g.name));
      g.items.forEach(function (it) {
        var a = h('a', 'mw-link', it.title);
        a.href = it.href;
        if (it.here) a.setAttribute('aria-current', 'page');
        drawer.appendChild(a);
      });
    });

    buildSettings(drawer, h);

    if (self.MW_VERSION) drawer.appendChild(h('div', 'mw-version', 'Версия ' + self.MW_VERSION));

    function setOpen(open) {
      document.documentElement.classList.toggle('mw-open', open);
      drawer.inert = !open;
      burger.setAttribute('aria-expanded', open ? 'true' : 'false');
      (open ? close : burger).focus();
    }
    burger.addEventListener('click', function () { setOpen(true); });
    close.addEventListener('click', function () { setOpen(false); });
    scrim.addEventListener('click', function () { setOpen(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.documentElement.classList.contains('mw-open')) setOpen(false);
    });

    document.body.classList.add('mw-has-bar');
    document.body.prepend(bar, scrim, drawer);
  }

  /* Обновления. В приложении: MwUpdate узнаёт версию, скачивает APK, сверяет подпись и открывает установку.
     На сайте: офлайн-кеш (service worker) проверяет новую версию; если она есть, sw-register.js спросит про обновление. */
  function checkUpdates(btn) {
    var MW = self.MW;
    var label = btn.textContent;
    function done() { btn.disabled = false; btn.textContent = label; }
    btn.disabled = true;
    btn.textContent = 'Проверяю…';
    var Up = MW.isApp && self.Capacitor && self.Capacitor.Plugins && self.Capacitor.Plugins.MwUpdate;
    if (Up) {
      Up.check().then(function (r) {
        if (!r.available) { done(); MW.alert('У вас последняя версия: ' + r.currentName + ' (сборка ' + r.currentCode + ').'); return; }
        var mb = r.size ? ' (' + (r.size / 1048576).toFixed(1) + ' МБ)' : '';
        return MW.confirm('Доступна новая версия ' + r.latestName + ' (сборка ' + r.latestCode + ')' + mb +
          '.\nУ вас ' + r.currentName + ' (сборка ' + r.currentCode + ').\n\nСкачать и установить? Пресеты сохранятся.').then(function (ok) {
          if (!ok) { done(); return; }
          var sub = Up.addListener('progress', function (p) {
            if (p.total) btn.textContent = 'Загрузка ' + Math.round(p.loaded * 100 / p.total) + '%';
          });
          btn.textContent = 'Загрузка…';
          return Up.download().then(function () {
            btn.textContent = 'Установка…';
            return Up.install();
          }).then(function (res) {
            done();
            if (res && res.needsPermission) {
              MW.alert('Разрешите приложению устанавливать обновления (переключатель на открывшемся экране), вернитесь и нажмите «Проверить обновления» ещё раз — скачивать заново не придётся.');
            }
          }).finally(function () { Promise.resolve(sub).then(function (h) { h && h.remove && h.remove(); }); });
        });
      }).catch(function (e) { done(); MW.alert((e && e.message) || 'Не удалось проверить обновления. Нужен интернет.'); });
      return;
    }
    if (!('serviceWorker' in navigator)) { done(); MW.alert('Обновление работает в установленном приложении (PWA).'); return; }
    navigator.serviceWorker.getRegistration().then(function (reg) {
      if (!reg) { done(); MW.alert('Офлайн-режим ещё не установлен: откройте сайт с интернетом.'); return; }
      try { sessionStorage.setItem('mwUpdateAsked', '1'); } catch (e) {}   // спросим здесь, а не второй раз из sw-register.js
      return reg.update().then(function () {
        var w = reg.installing || reg.waiting;
        if (!w) { done(); MW.alert('У вас последняя версия: ' + (self.MW_VERSION || '?') + '.'); return; }
        function ready() {
          done();
          MW.confirm('Доступна новая версия. Обновить сейчас? Пресеты сохранятся.').then(function (ok) {
            if (ok && reg.waiting) reg.waiting.postMessage({ action: 'skipWaiting' });
          });
        }
        if (reg.waiting) ready();
        else w.addEventListener('statechange', function () { if (w.state === 'installed') ready(); });
      });
    }).catch(function () { done(); MW.alert('Не удалось проверить обновления. Нужен интернет.'); });
  }

  /* Раздел «Настройки и данные»: буфер звука, нативный движок (APK), экспорт/импорт, обновления */
  var RELEASES = 'https://github.com/meweryk/midi/releases/latest';
  var WEB_URL = 'https://meweryk.github.io/midi/';
  function buildSettings(drawer, h) {
    var MW = self.MW || {};
    drawer.appendChild(h('div', 'mw-group', 'Настройки и данные'));
    var box = h('div', 'mw-settings');

    if (MW.audioSettings) {
      var cur = MW.audioSettings.get();
      var lab = h('label', 'mw-set-row');
      lab.appendChild(h('span', '', 'Буфер звука'));
      var sel = document.createElement('select');
      sel.className = 'mw-select';
      [['auto', 'Автоматически'], ['interactive', 'Мин. задержка'], ['balanced', 'Баланс'], ['playback', 'Без треска']]
        .forEach(function (o) {
          var op = document.createElement('option');
          op.value = o[0]; op.textContent = o[1];
          if (cur.latency === o[0]) op.selected = true;
          sel.appendChild(op);
        });
      sel.addEventListener('change', function () {
        MW.audioSettings.set({ latency: sel.value });
        hint.textContent = 'Применится после перезагрузки страницы.';
      });
      lab.appendChild(sel);
      box.appendChild(lab);
      var hint = h('div', 'mw-set-hint', 'Трещит звук — выберите «Без треска». Играете на ханг-драме — «Мин. задержка».');
      box.appendChild(hint);
    }

    if (MW.native && MW.native.audio) {
      var nl = h('label', 'mw-set-row mw-check');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = MW.audioSettings.get().native;
      cb.addEventListener('change', function () { MW.audioSettings.set({ native: cb.checked }); info.textContent = 'Применится после перезагрузки страницы.'; });
      nl.appendChild(cb);
      nl.appendChild(h('span', '', 'Нативный звук на всех страницах (Oboe)'));
      box.appendChild(nl);
      var info = h('div', 'mw-set-hint', '');
      box.appendChild(info);
      drawer.addEventListener('transitionend', function once() {
        if (!document.documentElement.classList.contains('mw-open')) return;
        drawer.removeEventListener('transitionend', once);
        MW.native.audio.info().then(function (i) {
          var parts = [i.api && i.api !== '?' ? i.api : 'Oboe', (i.deviceSampleRate || i.sampleRate) + ' Гц'];
          if (i.running) parts.push('буфер ' + i.latencyMs + ' мс', 'сбоев ' + Math.max(0, i.xruns));
          if (i.lowLatencyFeature) parts.push('низкая задержка ✓');
          if (i.proAudioFeature) parts.push('Pro Audio ✓');
          info.textContent = parts.join(' · ');
        }).catch(function () {});
      });
    }

    if (MW.data) {
      var row = h('div', 'mw-set-btns');
      var exp = h('button', 'mw-btn primary', 'Экспорт данных');
      exp.type = 'button';
      exp.addEventListener('click', function () {
        MW.data.exportAll().then(function (n) { MW.toast && MW.toast('Сохранено записей: ' + n); })
          .catch(function (e) { MW.alert('Экспорт не удался: ' + (e && e.message || e)); });
      });
      var imp = h('button', 'mw-btn', 'Импорт данных');
      imp.type = 'button';
      imp.addEventListener('click', function () {
        MW.csv.pick('.json,application/json').then(function (f) { return MW.data.importFile(f); })
          .then(function (n) { if (n) MW.confirm('Загружено записей: ' + n + '. Перезагрузить страницу, чтобы увидеть пресеты?').then(function (ok) { if (ok) location.reload(); }); })
          .catch(function (e) { MW.alert('Импорт не удался: ' + (e && e.message || e)); });
      });
      row.appendChild(exp);
      row.appendChild(imp);
      box.appendChild(row);
      box.appendChild(h('div', 'mw-set-hint', 'Все пресеты и списки — одним файлом. Перенесите его на другое устройство (Telegram, Диск) и нажмите «Импорт».'));
    }

    // Проверка обновлений прямо здесь: без перехода на сайты
    var upd = h('button', 'mw-btn mw-upd', 'Проверить обновления');
    upd.type = 'button';
    upd.addEventListener('click', function () { checkUpdates(upd); });
    box.appendChild(upd);
    if (MW.isApp && self.Capacitor && self.Capacitor.Plugins && self.Capacitor.Plugins.MwStore) {
      var ver = h('div', 'mw-set-hint', '');
      box.appendChild(ver);
      // Веб-версия: Android открывает адрес в браузере, приложение остаётся на своей странице
      var web = h('div', 'mw-set-btns');
      var open = h('a', 'mw-btn', 'Открыть веб\u2011версию');
      open.href = WEB_URL;
      open.rel = 'noopener';
      var share = h('button', 'mw-btn mw-share', 'Поделиться');
      share.type = 'button';
      share.addEventListener('click', function () {
        self.Capacitor.Plugins.MwStore.shareWebApp().catch(function () { MW.alert('Адрес веб-версии: ' + WEB_URL); });
      });
      web.appendChild(open);
      web.appendChild(share);
      box.insertBefore(web, ver);
      self.Capacitor.Plugins.MwStore.appInfo().then(function (a) {
        ver.textContent = 'Приложение ' + a.versionName + ' (сборка ' + a.versionCode + ')';
      }).catch(function () {});
    } else {
      var apk = h('a', 'mw-link mw-link-sm', 'Скачать Android-приложение (APK)');
      apk.href = RELEASES + '/download/midi-bells.apk';
      apk.rel = 'noopener';
      box.appendChild(apk);
    }
    drawer.appendChild(box);
  }

  if (document.body) build();
  else document.addEventListener('DOMContentLoaded', build);
})();

/* Короткое всплывающее сообщение: MW.toast(текст) */
(function () {
  'use strict';
  var MW = self.MW = self.MW || {};
  var el = null, t = 0;
  MW.toast = function (text) {
    if (!document.body) return;
    if (!el) {
      el = document.createElement('div');
      el.className = 'mw-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = String(text);
    el.classList.add('show');
    clearTimeout(t);
    t = setTimeout(function () { el.classList.remove('show'); }, 2600);
  };
})();
