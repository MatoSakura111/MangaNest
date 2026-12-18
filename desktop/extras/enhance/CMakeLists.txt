# 插帧引擎（mh_rife_ncnn.dll）构建
#
# 依赖两个外部源码树（构建机专用，通过 MANGANEST_BUILD_DIR 环境变量或 -D 参数指定）：
#   - rife-ncnn-vulkan/src ：RIFE 的 ncnn 实现（MIT，nihui）
#   - ncnn                 ：已编好的静态库（Vulkan 后端）
#
# 用法（MSYS2 MINGW64，在仓库根目录执行）：
#   export MANGANEST_BUILD_DIR=$HOME/manganest-build
#   cmake -S desktop/extras/enhance -B "$MANGANEST_BUILD_DIR/enhance-build" -G Ninja
#   cmake --build "$MANGANEST_BUILD_DIR/enhance-build"

cmake_minimum_required(VERSION 3.16)
project(mh_rife_ncnn CXX)

set(CMAKE_CXX_STANDARD 14)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

set(_mb "$ENV{MANGANEST_BUILD_DIR}")
set(RIFE_SRC "${_mb}/rife-ncnn-vulkan/src" CACHE PATH "rife-ncnn-vulkan 的 src 目录")
set(NCNN_DIR "${_mb}/ncnn" CACHE PATH "ncnn 源码目录")
set(NCNN_BUILD_DIR "${_mb}/ncnn-build" CACHE PATH "ncnn 构建目录（含 libncnn.a）")

if(NOT EXISTS "${NCNN_BUILD_DIR}/src/libncnn.a")
    message(FATAL_ERROR "找不到 ${NCNN_BUILD_DIR}/src/libncnn.a，先编 ncnn")
endif()

include_directories(
    ${CMAKE_CURRENT_SOURCE_DIR}/src
    ${RIFE_SRC}
    ${NCNN_DIR}/src
    ${NCNN_BUILD_DIR}/src
    ${CMAKE_CURRENT_BINARY_DIR}
)

# 把 .comp 着色器源码转成 C 十六进制数组头（与 rife-ncnn-vulkan 同法）
macro(rife_add_shader SHADER_SRC)
    get_filename_component(SHADER_SRC_NAME_WE ${SHADER_SRC} NAME_WE)
    set(SHADER_COMP_HEADER ${CMAKE_CURRENT_BINARY_DIR}/${SHADER_SRC_NAME_WE}.comp.hex.h)
    add_custom_command(
        OUTPUT ${SHADER_COMP_HEADER}
        COMMAND ${CMAKE_COMMAND}
                -DSHADER_SRC=${RIFE_SRC}/${SHADER_SRC}
                -DSHADER_COMP_HEADER=${SHADER_COMP_HEADER}
                -P "${RIFE_SRC}/generate_shader_comp_header.cmake"
        DEPENDS ${RIFE_SRC}/${SHADER_SRC}
        COMMENT "shader ${SHADER_SRC_NAME_WE}.comp"
        VERBATIM
    )
    set_source_files_properties(${SHADER_COMP_HEADER} PROPERTIES GENERATED TRUE)
    list(APPEND SHADER_HEADERS ${SHADER_COMP_HEADER})
endmacro()

set(SHADERS
    warp.comp
    warp_pack4.comp
    warp_pack8.comp
    rife_preproc.comp
    rife_postproc.comp
    rife_preproc_tta.comp
    rife_postproc_tta.comp
    rife_flow_tta_avg.comp
    rife_v2_flow_tta_avg.comp
    rife_v4_flow_tta_avg.comp
    rife_flow_tta_temporal_avg.comp
    rife_v2_flow_tta_temporal_avg.comp
    rife_v4_flow_tta_temporal_avg.comp
    rife_out_tta_temporal_avg.comp
    rife_v4_timestep.comp
    rife_v4_timestep_tta.comp
)
foreach(s ${SHADERS})
    rife_add_shader(${s})
endforeach()

find_package(Vulkan REQUIRED)

add_library(mh_rife_ncnn SHARED
    src/mh_rife_ncnn.cpp
    ${RIFE_SRC}/rife.cpp
    ${RIFE_SRC}/warp.cpp
    ${SHADER_HEADERS}
)
target_compile_definitions(mh_rife_ncnn PRIVATE NCNN_STATIC_DEFINE NCNN_VULKAN)
# ncnn 用系统 glslang 编的（NCNN_SYSTEM_GLSLANG=ON）→ 运行时要 glslang.dll/SPIRV.dll
target_link_libraries(mh_rife_ncnn PRIVATE
    ${NCNN_BUILD_DIR}/src/libncnn.a
    Vulkan::Vulkan
    glslang
    SPIRV
)
set_target_properties(mh_rife_ncnn PROPERTIES PREFIX "" OUTPUT_NAME "mh_rife_ncnn")

# 引擎级基准（不依赖 mpv）
add_executable(mh_rife_bench bench/mh_rife_bench.cpp)
target_link_libraries(mh_rife_bench PRIVATE mh_rife_ncnn psapi)
