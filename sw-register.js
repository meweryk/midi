/* Регистрация офлайн-режима и обновление приложения (общий скрипт для всех страниц).
   Подключается в конце <body> ПОСЛЕ menu.js:
     <script src="sw-register.js"></script>      (для страниц в папке container: "../sw-register.js")
   Версию менять не здесь, а в pages.js (MW_VERSION). */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  if (window.self !== window.top) return;                 // фреймами (анализатор) управляет страница-владелец
  var script = document.currentScript;
  if (!script) return;
  var root = new URL('./', script.src);
  // Работаем только в боевой раскладке /midi/. В локальном предпросмотре редактора
  // (корень «/») воркер не нужен: иначе кеш подсовывал бы старые файлы при разработке.
  if (root.pathname !== '/midi/') return;

  var hadController = !!navigator.serviceWorker.controller;
  var reloading = false;

  function ask(worker) {
    try {
      if (sessionStorage.getItem('mwUpdateAsked')) return;      // спрашиваем один раз за сеанс
      sessionStorage.setItem('mwUpdateAsked', '1');
    } catch (e) {}
    var q = '🔄 Доступна новая версия приложения. Обновить сейчас?\n\nСохранённые пресеты не пропадут, но несохранённые настройки на открытой странице будут сброшены.';
    var p = self.MW ? self.MW.confirm(q) : Promise.resolve(window.confirm(q));
    p.then(function (ok) { if (ok) worker.postMessage({ action: 'skipWaiting' }); });
  }

  // Новая версия активировалась (после согласия пользователя) — перезагружаем страницу один раз
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!hadController) { hadController = true; return; }   // первая установка: перезагрузка не нужна
    if (reloading) return;
    reloading = true;
    try { sessionStorage.removeItem('mwUpdateAsked'); } catch (e) {}   // после обновления следующая версия снова спросит
    location.reload();
  });

  navigator.serviceWorker.register(new URL('sw.js', root).href, { scope: root.pathname, updateViaCache: 'none' })
    .then(function (reg) {
      if (reg.waiting && navigator.serviceWorker.controller) ask(reg.waiting);
      reg.addEventListener('updatefound', function () {
        var w = reg.installing;
        if (!w) return;
        w.addEventListener('statechange', function () {
          if (w.state === 'installed' && navigator.serviceWorker.controller) ask(w);
        });
      });
      // Проверка обновлений: при запуске и при возврате в приложение (не чаще раза в 10 минут)
      var last = Date.now();
      reg.update().catch(function () {});
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible' && Date.now() - last > 600000) {
          last = Date.now();
          reg.update().catch(function () {});
        }
      });
    })
    .catch(function (err) { console.error('SW: не удалось зарегистрировать', err); });
})();
