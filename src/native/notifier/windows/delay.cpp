#include <windows.h>
#include <delayimp.h>
#include <cstring>

// The Node-API import library names node.exe. Electron exports the same symbols
// from its own process image, so never search the filesystem for node.exe.
static FARPROC WINAPI resolveHost(unsigned event, DelayLoadInfo* info) {
    if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0) return nullptr;
    auto host = GetModuleHandleW(L"libnode.dll");
    return reinterpret_cast<FARPROC>(host ? host : GetModuleHandleW(nullptr));
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = resolveHost;
