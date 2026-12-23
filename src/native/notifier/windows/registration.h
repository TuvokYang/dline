#pragma once
#include "../notifier.h"
#include <string_view>
#include <utility>

namespace notifier {
// Registry data is metadata, never a path to open. Only a ready, live owner
// can lend an icon from a different Dline installation.
struct Registration {
    std::wstring icon;
    std::uint64_t modified;

    static constexpr bool localIcon(std::wstring_view path) {
        if (path.size() < 3 || path.substr(1, 2) != L":\\") return false;
        const auto drive = path.front();
        if (!(drive >= L'A' && drive <= L'Z') && !(drive >= L'a' && drive <= L'z')) return false;
        return path.ends_with(L"\\assets\\icons\\icon.png") && path.find_first_of(L"/:\r\n", 2) == path.npos
            && path.find(L"\\..\\") == path.npos && path.find(L"\\.\\") == path.npos;
    }

    static constexpr const char* mismatch(bool ready, std::wstring_view requested, std::wstring_view display,
                                          std::wstring_view registered) {
        if (display != L"Dline") return "DisplayNameMismatch";
        if (registered.empty() || (registered != requested && (!ready || !localIcon(registered)))) return "IconMismatch";
        return nullptr;
    }

    constexpr bool operator==(const Registration&) const = default;
};
} // namespace notifier
