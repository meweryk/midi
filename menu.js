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

  if (document.body) build();
  else document.addEventListener('DOMContentLoaded', build);
})();
