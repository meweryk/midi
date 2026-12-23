/* Единый список страниц проекта.
   Его читают меню (menu.js) и офлайн-кеш (sw.js).
   Новая страница = одна строка здесь. Пути считаются от корня проекта (папка midi). */
/* ВЕРСИЯ ПРИЛОЖЕНИЯ — единственное место, где её нужно менять при каждой выкладке.
   Читают: sw.js (имя кеша и обновление), меню (подпись внизу). */
self.MW_VERSION = '20.17';

self.MW_PAGES = [
  { group: 'Звук и генераторы', items: [
    { path: 'index.html', title: 'Генератор частот' },
    { path: 'container/processorG.html', title: 'Аудиоплеер с осциллографом' },
    { path: 'container/kolokol0018.html', title: 'Генератор колокольного звона' },
    { path: 'container/OrganicStudioFinal.html', title: 'Pifagor Organic Studio' },
    { path: 'container/Handpan_Acoustic_Simulator_432Hz.html', title: 'Handpan Acoustic Studio' },
    { path: 'container/Vortex-gen.html', title: 'Vortex генератор' },
    { path: 'container/SWB_Generator.html', title: 'Бинауральные ритмы' },
    { path: 'container/binGenCod90.html', title: 'Код → звук' },
    { path: 'container/HelmgoltzFormGenDrop.html', title: 'Формогенератор' },
    { path: 'container/Optifreq.html', title: 'Акусто-оптика' },
    { path: 'container/calc_music.html', title: 'Анализ музыкального строя' },
    { path: 'container/tuner.html', title: 'Анализатор частоты (микрофон)' }
  ]},
  { group: 'Свет, физика и ДНК', items: [
    { path: 'container/genCvetZvukPro.html', title: 'Свет + Звук' },
    { path: 'container/hladni.html', title: 'Фигуры Хладни' },
    { path: 'container/chladni-vortex.html', title: 'Вихри Хладни (два канала)' },
    { path: 'container/dna.html', title: 'ДНК-волна' }
  ]},
  { group: 'Спектры и конвертеры', items: [
    { path: 'container/Raman-ir-uv.html', title: 'Конвертер спектров в звук' },
    { path: 'container/converter-A.html', title: 'Конвертер длин волн' },
    { path: 'container/sound_color_frequency.html', title: 'Конвертер частот и цветов спектра' },
    { path: 'container/Eyler.html', title: 'Генератор гармоник' },
    { path: 'container/Spector_bin.html', title: 'Спектры биений' }
  ]},
  { group: 'О проекте', items: [
    { path: 'README.html', title: 'О программе' },
    { path: 'license.html', title: 'Лицензия' },
    { path: 'https://meweryk.github.io/Wave-of-land/index.html', title: 'Ещё проекты', external: true }
  ]}
];
