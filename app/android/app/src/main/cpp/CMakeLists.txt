cmake_minimum_required(VERSION 3.22.1)
project(mwaudio CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Oboe приходит из Maven (prefab), см. app/build.gradle
find_package(oboe REQUIRED CONFIG)

add_library(mwaudio SHARED
    MwEngine.cpp
    Analyzer.cpp
    NoteSynth.cpp
    Graph.cpp
    jni_bridge.cpp)

target_compile_options(mwaudio PRIVATE -Wall -Wextra -Werror=return-type -O3 -ffast-math -fno-exceptions)
target_link_libraries(mwaudio oboe::oboe log android)
# Android 15+: страницы памяти 16 КБ
target_link_options(mwaudio PRIVATE "-Wl,-z,max-page-size=16384")
# Граф Web Audio проверяет NaN/∞ во входных данных страниц: без -ffast-math эти проверки не выбрасываются
set_source_files_properties(Graph.cpp PROPERTIES COMPILE_OPTIONS "-fno-fast-math;-fno-finite-math-only")
