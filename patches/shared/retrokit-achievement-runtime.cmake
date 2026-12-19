cmake_minimum_required(VERSION 3.16)
# Include from the core target's CMakeLists after populating RCHEEVOS_SOURCE_DIR.
if(NOT EXISTS "${RCHEEVOS_SOURCE_DIR}/include/rc_runtime.h")
  message(FATAL_ERROR "RCHEEVOS_SOURCE_DIR must point to the pinned rcheevos source")
endif()
file(GLOB RETROKIT_RCHEEVOS_SOURCES "${RCHEEVOS_SOURCE_DIR}/src/rcheevos/*.c")
add_library(retrokit_achievement_runtime STATIC
  "${CMAKE_CURRENT_LIST_DIR}/retrokit_achievement_runtime.cpp"
  ${RETROKIT_RCHEEVOS_SOURCES}
  "${RCHEEVOS_SOURCE_DIR}/src/rc_compat.c"
  "${RCHEEVOS_SOURCE_DIR}/src/rc_util.c"
  "${RCHEEVOS_SOURCE_DIR}/src/rhash/md5.c")
target_compile_features(retrokit_achievement_runtime PUBLIC cxx_std_17)
target_include_directories(retrokit_achievement_runtime PUBLIC
  "${CMAKE_CURRENT_LIST_DIR}" "${RCHEEVOS_SOURCE_DIR}/include")
target_compile_definitions(retrokit_achievement_runtime PRIVATE RC_DISABLE_LUA)
