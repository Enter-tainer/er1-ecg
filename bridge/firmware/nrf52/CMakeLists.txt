cmake_minimum_required(VERSION 3.20.0)
find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(er1_hr_bridge)

# 平台无关核心（与 ESP32 版、主机单测共用同一份源码）
set(ER1_CORE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../core)

target_sources(app PRIVATE
    src/main.c
    ${ER1_CORE_DIR}/er1_proto.c
    ${ER1_CORE_DIR}/er1_dsp.c
    ${ER1_CORE_DIR}/er1_bridge.c
)

if(CONFIG_ER1_REAL_MODE)
    target_sources(app PRIVATE src/er1_central.c)
endif()

target_include_directories(app PRIVATE ${ER1_CORE_DIR})
