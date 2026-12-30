#include "recomp.h"

void load_overlays(uint32_t rom, int32_t ram_addr, uint32_t size);
void osViRepeatLine_recomp(uint8_t* rdram, recomp_context* ctx);
void osDpSetStatus_recomp(uint8_t* rdram, recomp_context* ctx);
void __ll_rshift_recomp(uint8_t* rdram, recomp_context* ctx);

void web_patch_AudioHeap_DiscardSampleCaches(uint8_t* rdram, recomp_context* ctx);
void web_patch_Main_Initialize(uint8_t* rdram, recomp_context* ctx);
void web_patch_Main_GetNewTasks(uint8_t* rdram, recomp_context* ctx);
