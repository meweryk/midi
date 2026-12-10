/* Заставка при запуске: эмблема (logo.png) на фоне в цветах приложения, ~1,8 с.
   Показывается один раз за сеанс (при переходах между страницами не мешает).
   Подключается в <head> ПЕРЕД theme.css:  <script src="splash.js"></script>   ("../splash.js" в container) */
/* Метка страницы для desktop.css: <html data-mw-page="имя файла без .html">.
   Ставится сразу в <head>, до отрисовки, поэтому вёрстка не «прыгает». */
(function () {
  var m = decodeURIComponent(location.pathname).match(/([^\/]+?)(?:\.html?)?$/);
  document.documentElement.setAttribute('data-mw-page', m ? m[1] : 'index');
})();

(function () {
  'use strict';
  if (window.self !== window.top) return;                 // во фреймах не показываем
  try {
    if (sessionStorage.getItem('mwSplash')) return;
    sessionStorage.setItem('mwSplash', '1');
  } catch (e) {}
  var script = document.currentScript;
  if (!script) return;
  var root = new URL('./', script.src);
  var TITLE = 'Генератор частот';                         // как name в manifest.json
  var SHOW_MS = 1500, FADE_MS = 300;

  // Первый кадр совпадает с системной заставкой Андроида (тот же цвет фона, значок того же размера
  // по центру), поэтому переход незаметен. Дальше появляются свечение, пульсация и название.
  var css = document.createElement('style');
  css.textContent =
    '#mw-splash{position:fixed;inset:0;z-index:2147483647;background:#1a0b2e;opacity:1;transition:opacity ' + FADE_MS + 'ms ease-out;' +
    'font-family:Inter,"Segoe UI",Roboto,sans-serif;touch-action:manipulation;overflow:hidden;--mw-s:min(200px,56vw)}' +
    '#mw-splash::before{content:"";position:absolute;inset:0;background:radial-gradient(circle at 50% 46%,#4a2380 0%,#2d144d 40%,#14071f 82%);' +
    'animation:mwGlowIn .8s ease-out both}' +
    '#mw-splash.mw-out{opacity:0;pointer-events:none}' +
    '#mw-splash .mw-sp-c{position:absolute;left:50%;top:50%;width:var(--mw-s);height:var(--mw-s);transform:translate(-50%,-50%)}' +
    '#mw-splash img{width:100%;height:100%;display:block;position:relative;filter:drop-shadow(0 0 18px rgba(255,90,120,.35));animation:mwBreath 2.4s ease-in-out .3s infinite}' +
    '#mw-splash i{position:absolute;inset:4%;border-radius:50%;border:2px solid rgba(127,255,212,.55);animation:mwWave 1.8s cubic-bezier(.2,.6,.3,1) .3s infinite both}' +
    '#mw-splash i+i{animation-delay:.9s}' +
    '#mw-splash b{position:absolute;left:0;right:0;top:calc(50% + var(--mw-s) / 2 + 26px);text-align:center;font-size:19px;font-weight:700;letter-spacing:.6px;' +
    'background:linear-gradient(90deg,#dfa0ff,#7fffd4);-webkit-background-clip:text;background-clip:text;color:transparent;animation:mwFade .5s ease-out .35s both}' +
    '#mw-splash small{position:absolute;left:0;right:0;top:calc(50% + var(--mw-s) / 2 + 56px);text-align:center;font-size:12px;letter-spacing:3px;text-transform:uppercase;' +
    'color:rgba(223,160,255,.6);animation:mwFade .5s ease-out .55s both}' +
    '@keyframes mwGlowIn{from{opacity:0}to{opacity:1}}' +
    '@keyframes mwBreath{0%,100%{transform:scale(1)}50%{transform:scale(1.035)}}' +
    '@keyframes mwWave{from{transform:scale(.92);opacity:.9}to{transform:scale(1.55);opacity:0}}' +
    '@keyframes mwFade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}' +
    '@media (prefers-reduced-motion:reduce){#mw-splash img,#mw-splash i,#mw-splash b,#mw-splash small,#mw-splash::before{animation:none}#mw-splash i{display:none}}';

  var el = document.createElement('div');
  el.id = 'mw-splash';
  el.setAttribute('aria-hidden', 'true');
  var box = document.createElement('div');
  box.className = 'mw-sp-c';
  box.appendChild(document.createElement('i'));
  box.appendChild(document.createElement('i'));
  var img = document.createElement('img');
  img.src = new URL('logo.png', root).href;                // эмблема без фона (как на системной заставке APK)
  img.alt = '';
  img.decoding = 'async';
  img.addEventListener('error', function () { img.remove(); });
  box.appendChild(img);
  var name = document.createElement('b');
  name.textContent = TITLE;
  var sub = document.createElement('small');
  sub.textContent = 'звук · свет · частоты';
  el.appendChild(box);
  el.appendChild(name);
  el.appendChild(sub);

  var root_el = document.documentElement;
  root_el.appendChild(css);
  root_el.appendChild(el);

  var closed = false;
  function close() {
    if (closed) return;
    closed = true;
    el.classList.add('mw-out');
    setTimeout(function () { el.remove(); css.remove(); }, FADE_MS + 50);
  }
  el.addEventListener('click', close);                     // касание — пропустить
  setTimeout(close, SHOW_MS);
})();
