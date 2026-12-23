#pragma once
#include "registration.h"
#include <windows.h>
#include <memory>
#include <string>

namespace notifier {
// Share the volatile identity with other local extension hosts. Keep the names
// compatible with installations still running the previous listener.
class Identity {
    struct HandleCloser { void operator()(HANDLE value) const { CloseHandle(value); } };
    struct KeyCloser { void operator()(HKEY value) const { RegCloseKey(value); } };
    using Handle = std::unique_ptr<void, HandleCloser>;
    using Key = std::unique_ptr<std::remove_pointer_t<HKEY>, KeyCloser>;
    static constexpr auto activeName = L"Local\\Dline.TaskReview.Active";
    static constexpr auto path = L"Software\\Classes\\AppUserModelId\\Dline.TaskReview";
    Handle active;
    Key key;
    Registration registration{};

    static void check(const char* operation, LSTATUS status) {
        if (status != ERROR_SUCCESS) throw SubmissionFailure{"identity", operation, HRESULT_FROM_WIN32(status)};
    }

    struct Gate {
        Handle mutex{CreateMutexW(nullptr, FALSE, L"Local\\Dline.TaskReview.Gate")};
        Gate() {
            if (!mutex) check("CreateMutex", GetLastError());
            const auto result = WaitForSingleObject(mutex.get(), 1500);
            if (result != WAIT_OBJECT_0 && result != WAIT_ABANDONED)
                check("WaitForGate", result == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
        }
        ~Gate() { ReleaseMutex(mutex.get()); }
    };

    void write(const wchar_t* name, const std::wstring& value) {
        check("RegSetValue", RegSetValueExW(key.get(), name, 0, REG_SZ, reinterpret_cast<const BYTE*>(value.c_str()),
                             static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t))));
    }

    std::wstring read(const wchar_t* name, const char* operation) const {
        DWORD type = 0, size = 0;
        check(operation, RegQueryValueExW(key.get(), name, nullptr, &type, nullptr, &size));
        if (type != REG_SZ || size < sizeof(wchar_t) || size % sizeof(wchar_t) || size > 32768 * sizeof(wchar_t))
            check(operation, ERROR_INVALID_DATA);
        std::wstring buffer(size / sizeof(wchar_t), L'\0');
        check(operation, RegQueryValueExW(key.get(), name, nullptr, &type, reinterpret_cast<BYTE*>(buffer.data()), &size));
        if (type != REG_SZ || size != buffer.size() * sizeof(wchar_t) || buffer.find(L'\0') != buffer.size() - 1)
            check(operation, ERROR_INVALID_DATA);
        buffer.pop_back();
        return buffer;
    }

    std::uint64_t revision() const {
        DWORD children = 0, values = 0;
        FILETIME modified{};
        check("QueryIdentity", RegQueryInfoKeyW(key.get(), nullptr, nullptr, nullptr, &children, nullptr, nullptr,
                                               &values, nullptr, nullptr, nullptr, &modified));
        if (children || values != 2) throw SubmissionFailure{"identity", "IdentityShapeMismatch"};
        return (static_cast<std::uint64_t>(modified.dwHighDateTime) << 32) | modified.dwLowDateTime;
    }

    Registration snapshot(std::wstring_view requested, bool ready) const {
        const auto before = revision();
        auto display = read(L"DisplayName", "ReadDisplayName");
        auto icon = read(L"IconUri", "ReadIconUri");
        if (revision() != before) throw SubmissionFailure{"identity", "IdentityChanged"};
        if (auto reason = Registration::mismatch(ready, requested, display, icon))
            throw SubmissionFailure{"identity", reason};
        return {std::move(icon), before};
    }

public:
    static constexpr auto id = L"Dline.TaskReview";
    explicit Identity(const std::wstring& icon) {
        Gate gate;
        Handle marker(CreateEventW(nullptr, TRUE, FALSE, activeName));
        const auto markerStatus = GetLastError();
        if (!marker) check("CreateEvent", markerStatus);
        const bool first = markerStatus != ERROR_ALREADY_EXISTS;
        HKEY raw = nullptr;
        if (first) {
            HKEY parent = nullptr;
            check("OpenIdentityRoot", RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Classes\\AppUserModelId", 0, KEY_CREATE_SUB_KEY, &parent));
            Key root(parent);
            DWORD disposition = 0;
            check("CreateIdentity", RegCreateKeyExW(parent, id, 0, nullptr, REG_OPTION_VOLATILE,
                                                     KEY_READ | KEY_SET_VALUE, nullptr, &raw, &disposition));
            key.reset(raw);
            if (disposition != REG_CREATED_NEW_KEY) check("ExistingIdentity", ERROR_ALREADY_EXISTS);
            try {
                write(L"DisplayName", L"Dline");
                write(L"IconUri", icon);
            } catch (...) {
                RegDeleteKeyW(HKEY_CURRENT_USER, path);
                throw;
            }
            registration = snapshot(icon, false);
            if (!SetEvent(marker.get())) {
                const auto status = GetLastError();
                if (snapshot(icon, false) == registration) RegDeleteKeyW(HKEY_CURRENT_USER, path);
                check("SetEvent", status);
            }
        } else {
            const auto result = WaitForSingleObject(marker.get(), 0);
            if (result != WAIT_OBJECT_0) check("WaitForIdentity", result == WAIT_FAILED ? GetLastError() : ERROR_NOT_READY);
            check("OpenIdentity", RegOpenKeyExW(HKEY_CURRENT_USER, path, 0, KEY_READ, &raw));
            key.reset(raw);
            // Joining never rewrites the existing owner's icon or display name.
            registration = snapshot(icon, true);
        }
        active = std::move(marker);
    }

    ~Identity() noexcept {
        try {
            Gate gate;
            active.reset();
            Handle other(OpenEventW(SYNCHRONIZE, FALSE, activeName));
            if (other || GetLastError() != ERROR_FILE_NOT_FOUND) return;
            // Only the exact registration that was observed under the gate can be released.
            if (snapshot(registration.icon, false) == registration) RegDeleteKeyW(HKEY_CURRENT_USER, path);
        } catch (...) {
            // If ownership is uncertain, leave the volatile key for Windows to unload.
        }
    }
};
} // namespace notifier
