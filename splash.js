/* Заставка при запуске: логотип (icon-512 из манифеста) на фоне в цветах приложения, ~1,8 с.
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
    'font-family:"Segoe UI",Roboto,sans-serif;touch-action:manipulation;overflow:hidden}' +
    '#mw-splash::before{content:"";position:absolute;inset:0;background:radial-gradient(circle at 50% 50%,#3d1c66 0%,#2d144d 38%,#1a0b2e 78%);' +
    'animation:mwGlowIn .8s ease-out both}' +
    '#mw-splash.mw-out{opacity:0;pointer-events:none}' +
    '#mw-splash img{position:absolute;left:50%;top:50%;width:min(200px,56vw);height:min(200px,56vw);margin:calc(min(200px,56vw) / -2) 0 0 calc(min(200px,56vw) / -2);' +
    'border-radius:50%;display:block;animation:mwPulse 1.2s ease-out .35s infinite}' +
    '#mw-splash b{position:absolute;left:0;right:0;top:calc(50% + min(200px,56vw) / 2 + 22px);text-align:center;color:#dfa0ff;font-size:17px;font-weight:600;' +
    'letter-spacing:.4px;animation:mwFade .5s ease-out .4s both}' +
    '@keyframes mwGlowIn{from{opacity:0}to{opacity:1}}' +
    '@keyframes mwPulse{from{box-shadow:0 0 0 0 rgba(223,160,255,.45)}to{box-shadow:0 0 0 30px rgba(223,160,255,0)}}' +
    '@keyframes mwFade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}' +
    '@media (prefers-reduced-motion:reduce){#mw-splash img,#mw-splash b,#mw-splash::before{animation:none}}';

  var el = document.createElement('div');
  el.id = 'mw-splash';
  el.setAttribute('aria-hidden', 'true');
  var img = document.createElement('img');
  img.src = new URL('icon-512.png', root).href;
  img.alt = '';
  img.decoding = 'async';
  img.addEventListener('error', function () { img.remove(); });
  var name = document.createElement('b');
  name.textContent = TITLE;
  el.appendChild(img);
  el.appendChild(name);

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
