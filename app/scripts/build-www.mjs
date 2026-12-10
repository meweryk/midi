// Собирает папку app/www для Android-приложения из файлов сайта (корень репозитория).
// 1) копирует страницы и общие файлы;
// 2) кладёт внутрь все внешние библиотеки (Bootstrap, Font Awesome, three.js, шрифты) из npm,
//    чтобы APK работал полностью офлайн и не ходил в интернет;
// 3) переписывает ссылки на CDN в страницах на локальные копии и проверяет, что внешних ссылок не осталось.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(APP, '..');
const WWW = path.join(APP, 'www');
const NM = path.join(APP, 'node_modules');

const ROOT_FILES = fs.readdirSync(ROOT).filter(f =>
  /\.(html|js|css|png|json|md)$/.test(f) || f === 'LICENSE' || f === 'NOTICE');
const ROOT_DIRS = ['container'];

function copy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
function copyDir(src, dst) {
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else copy(s, d);
  }
}

fs.rmSync(WWW, { recursive: true, force: true });
fs.mkdirSync(WWW, { recursive: true });
for (const f of ROOT_FILES) copy(path.join(ROOT, f), path.join(WWW, f));
for (const d of ROOT_DIRS) copyDir(path.join(ROOT, d), path.join(WWW, d));
// Офлайн-кеш браузера внутри APK не нужен: файлы и так лежат в приложении
fs.rmSync(path.join(WWW, 'sw.js'), { force: true });

// ---------- библиотеки ----------
const V = path.join(WWW, 'vendor');
copy(path.join(NM, 'bootstrap/dist/css/bootstrap.min.css'), path.join(V, 'bootstrap/bootstrap.min.css'));
copy(path.join(NM, 'bootstrap/dist/js/bootstrap.bundle.min.js'), path.join(V, 'bootstrap/bootstrap.bundle.min.js'));
copy(path.join(NM, '@fortawesome/fontawesome-free/css/all.min.css'), path.join(V, 'fontawesome/css/all.min.css'));
copyDir(path.join(NM, '@fortawesome/fontawesome-free/webfonts'), path.join(V, 'fontawesome/webfonts'));
copy(path.join(NM, 'three/build/three.min.js'), path.join(V, 'three/three.min.js'));
copy(path.join(NM, 'three/examples/js/controls/OrbitControls.js'), path.join(V, 'three/OrbitControls.js'));

// Шрифты Google -> @fontsource (только латиница и кириллица, только woff2)
const FONTS = { inter: [300, 400, 500, 600, 700], 'jetbrains-mono': [400, 600], cinzel: [500, 700] };
const SUBSETS = /-(latin|latin-ext|cyrillic|cyrillic-ext)-\d+-normal\.woff2/;
let fontCss = '/* Шрифты из @fontsource (офлайн-копия Google Fonts) */\n';
for (const [fam, weights] of Object.entries(FONTS)) {
  for (const w of weights) {
    const css = fs.readFileSync(path.join(NM, '@fontsource', fam, `${w}.css`), 'utf8');
    for (const block of css.match(/@font-face\s*{[^}]*}/g) || []) {
      const m = block.match(/url\(\.\/files\/([^)]+\.woff2)\)/);
      if (!m || !SUBSETS.test(m[1])) continue;
      copy(path.join(NM, '@fontsource', fam, 'files', m[1]), path.join(V, 'fonts', m[1]));
      fontCss += block
        .replace(/src:[^;]*;/, `src: url(./${m[1]}) format('woff2');`) + '\n';
    }
  }
}
fs.writeFileSync(path.join(V, 'fonts/fonts.css'), fontCss);

const MAP = [
  [/https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap@5\.3\.0\/dist\/css\/bootstrap\.min\.css/g, '/vendor/bootstrap/bootstrap.min.css'],
  [/https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap@5\.3\.0\/dist\/js\/bootstrap\.bundle\.min\.js/g, '/vendor/bootstrap/bootstrap.bundle.min.js'],
  [/https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/font-awesome\/6\.4\.0\/css\/all\.min\.css/g, '/vendor/fontawesome/css/all.min.css'],
  [/https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/three\.js\/r128\/three\.min\.js/g, '/vendor/three/three.min.js'],
  [/https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.128\.0\/examples\/js\/controls\/OrbitControls\.js/g, '/vendor/three/OrbitControls.js'],
  [/https:\/\/fonts\.googleapis\.com\/css2\?[^"'\s)]*/g, '/vendor/fonts/fonts.css'],
];
// Предварительные подключения к CDN в приложении не нужны
const PRECONNECT = /<link[^>]+rel=["']preconnect["'][^>]*>\s*/g;

const htmlFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor') walk(p); }
    else if (e.name.endsWith('.html')) htmlFiles.push(p);
  }
})(WWW);

const leftovers = [];
for (const f of htmlFiles) {
  let s = fs.readFileSync(f, 'utf8');
  for (const [re, to] of MAP) s = s.replace(re, to);
  s = s.replace(PRECONNECT, '');
  fs.writeFileSync(f, s);
  const ext = s.match(/(?:src|href)=["']https?:\/\/(cdn\.jsdelivr|cdnjs|fonts\.g|unpkg)[^"']*/g);
  if (ext) leftovers.push(path.relative(WWW, f) + ': ' + ext.join(', '));
}
if (leftovers.length) {
  console.error('Остались ссылки на CDN (APK не будет работать офлайн):\n' + leftovers.join('\n'));
  process.exit(1);
}
console.log(`www готов: ${htmlFiles.length} страниц, библиотеки и шрифты внутри (${path.relative(ROOT, WWW)})`);
