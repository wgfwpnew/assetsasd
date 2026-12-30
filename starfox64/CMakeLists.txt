set(runtime "${CMAKE_CURRENT_BINARY_DIR}/runtime")
set(upstream "${PROJECT_SOURCE_DIR}/lib/N64ModernRuntime")
file(REMOVE_RECURSE "${runtime}/librecomp" "${runtime}/ultramodern")
file(COPY "${upstream}/librecomp" "${upstream}/ultramodern" DESTINATION "${runtime}")
file(CREATE_LINK "${upstream}/thirdparty" "${runtime}/thirdparty" SYMBOLIC)
execute_process(
    COMMAND patch --batch --forward -p1 -i "${CMAKE_CURRENT_SOURCE_DIR}/runtime.patch"
    WORKING_DIRECTORY "${runtime}"
    COMMAND_ERROR_IS_FATAL ANY
)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS runtime.patch)

set(generated "${PROJECT_SOURCE_DIR}/build/web/generated" CACHE PATH "Local N64Recomp output")
if(NOT EXISTS "${generated}/RecompiledFuncs/recomp_overlays.inl")
    message(FATAL_ERROR "Run python3 web/build.py with a local Star Fox 64 US v1.1 ROM first.")
endif()

add_compile_options(-pthread -fwasm-exceptions -fno-strict-aliasing)
add_subdirectory("${runtime}/ultramodern" ultramodern)

file(GLOB runtime_sources "${runtime}/librecomp/src/*.cpp")
list(FILTER runtime_sources EXCLUDE REGEX "/(mods|mod_[^/]+|patcher)[.]cpp$")
file(GLOB game_sources CONFIGURE_DEPENDS "${generated}/RecompiledFuncs/*.c")
add_executable(sf64-web
    main.cpp
    "${PROJECT_SOURCE_DIR}/src/game/recomp_math.cpp"
    "${generated}/RecompiledFuncs/lookup.cpp"
    "${generated}/RecompiledPatches/patches.c"
    "${PROJECT_SOURCE_DIR}/src/main/register_overlays.cpp"
    ${runtime_sources}
    "${upstream}/thirdparty/o1heap/o1heap/o1heap.c"
    "${generated}/rsp/aspMain.cpp"
    ${game_sources}
)
set_source_files_properties(${game_sources} PROPERTIES COMPILE_OPTIONS
    "-include;${CMAKE_CURRENT_SOURCE_DIR}/hooks.h")
set_source_files_properties("${generated}/RecompiledPatches/patches.c" PROPERTIES
    COMPILE_OPTIONS "-include;${generated}/RecompiledFuncs/funcs.h"
    COMPILE_DEFINITIONS "AudioHeap_DiscardSampleCaches=web_patch_AudioHeap_DiscardSampleCaches;Main_Initialize=web_patch_Main_Initialize;Main_GetNewTasks=web_patch_Main_GetNewTasks")
target_include_directories(sf64-web PRIVATE
    "${PROJECT_SOURCE_DIR}/include"
    "${generated}/RecompiledFuncs"
    "${runtime}/librecomp/include"
    "${runtime}/librecomp/include/librecomp"
    "${upstream}/thirdparty"
    "${upstream}/thirdparty/o1heap"
    "${upstream}/N64Recomp/include"
)
target_link_libraries(sf64-web PRIVATE ultramodern)
target_link_options(sf64-web PRIVATE
    -pthread -fwasm-exceptions -g2
    -sPROXY_TO_PTHREAD=1
    -sPTHREAD_POOL_SIZE=16
    -sINITIAL_MEMORY=134217728
    -sSTACK_SIZE=2097152
    -sMODULARIZE=1
    -sEXPORT_ES6=1
    -sEXPORTED_RUNTIME_METHODS=FS,callMain,HEAPU8
    -sFORCE_FILESYSTEM=1
    -sINVOKE_RUN=0
    -sENVIRONMENT=web,worker
    -sEXIT_RUNTIME=0
    -sALLOW_BLOCKING_ON_MAIN_THREAD=0
)
set_target_properties(sf64-web PROPERTIES SUFFIX ".mjs" RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")
