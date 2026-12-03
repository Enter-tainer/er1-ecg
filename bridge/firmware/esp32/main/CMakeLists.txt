# 平台无关核心（与 nRF52 版、主机单测共用）
idf_component_register(
    SRCS "app_main.c"
         "../../core/er1_proto.c"
         "../../core/er1_dsp.c"
         "../../core/er1_bridge.c"
    INCLUDE_DIRS "." "../../core"
)

if(CONFIG_ER1_REAL_MODE)
    target_sources(${COMPONENT_LIB} PRIVATE "er1_central.c")
endif()
