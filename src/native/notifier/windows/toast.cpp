#include "../notifier.h"
#include "identity.h"
#include <winrt/Windows.Data.Xml.Dom.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.UI.Notifications.h>
#include <chrono>
#include <map>

namespace notifier {
namespace {
using namespace winrt::Windows::UI::Notifications;
using winrt::hstring;
using winrt::to_hstring;
using winrt::to_string;
constexpr auto group = L"DlineReview";

struct Apartment {
    Apartment() { winrt::init_apartment(winrt::apartment_type::multi_threaded); }
    ~Apartment() { winrt::uninit_apartment(); }
};

std::optional<std::string> input(const winrt::Windows::Foundation::Collections::ValueSet& values, const hstring& name) {
    if (!values || !values.HasKey(name)) return std::nullopt;
    return to_string(winrt::unbox_value<hstring>(values.Lookup(name)));
}

Event activation(const std::string& tag, const winrt::Windows::Foundation::IInspectable& raw) {
    Event event{"activated", tag};
    const auto args = raw.try_as<ToastActivatedEventArgs>();
    if (!args) return event;
    event.action = to_string(args.Arguments());
    if (event.action == "approve" || event.action == "reject" || event.action == "reply") {
        const auto values = args.UserInput();
        if (!values) return {"dismissed", tag};
        event.text = input(values, L"note").value_or("");
        event.choice = input(values, L"choice");
        event.replyMode = input(values, L"replyMode");
    }
    return event;
}

template<typename Operation>
auto winrtStep(const char* name, Operation operation) {
    try {
        return operation();
    } catch (const winrt::hresult_error& error) {
        throw SubmissionFailure{"display", name, error.code().value};
    }
}

ToastNotification makeToast(const Notice& notice) {
    auto document = winrtStep("XmlDocument", [] { return winrt::Windows::Data::Xml::Dom::XmlDocument{}; });
    winrtStep("LoadXml", [&] { document.LoadXml(to_hstring(notice.xml)); });
    auto toast = winrtStep("ToastNotification", [&] { return ToastNotification(document); });
    winrtStep("Tag", [&] { toast.Tag(to_hstring(notice.tag)); });
    winrtStep("Group", [&] { toast.Group(group); });
    winrtStep("ExpirationTime", [&] {
        const auto deadline = std::chrono::system_clock::time_point(std::chrono::milliseconds(notice.deadline));
        toast.ExpirationTime(winrt::clock::from_sys(deadline));
    });
    return toast;
}

struct Active {
    ToastNotification toast;
    ToastNotifier sender;
    hstring app;
    ToastNotification::Activated_revoker activated;
    ToastNotification::Dismissed_revoker dismissed;
    ToastNotification::Failed_revoker failed;

    Active(ToastNotification value, ToastNotifier notifier, hstring appId, std::string tag, Emit emit)
        : toast(value), sender(notifier), app(appId) {
        winrtStep("Activated", [&] {
            activated = toast.Activated(winrt::auto_revoke, [emit, tag](auto const&, auto const& args) {
                try { emit(activation(tag, args)); }
                catch (...) { emit({"dismissed", tag}); }
            });
        });
        winrtStep("Dismissed", [&] {
            dismissed = toast.Dismissed(winrt::auto_revoke, [emit, tag](auto const&, auto const& args) {
                // A timed-out banner may still be invoked from Notification Center.
                if (args.Reason() != ToastDismissalReason::TimedOut) emit({"dismissed", tag});
            });
        });
        winrtStep("Failed", [&] {
            failed = toast.Failed(winrt::auto_revoke, [emit, tag](auto const&, auto const& args) {
                Event event{"failed", tag};
                try { event.code = args.ErrorCode().value; }
                catch (const winrt::hresult_error& error) { event.code = error.code().value; }
                emit(std::move(event));
            });
        });
    }

    void hide() noexcept {
        activated.revoke();
        dismissed.revoke();
        failed.revoke();
        try { sender.Hide(toast); } catch (...) {}
        try { ToastNotificationManager::History().Remove(toast.Tag(), group, app); } catch (...) {}
    }
};

class Windows final : public Platform {
    Apartment apartment;
    std::string icon;
    Emit emit;
    std::unique_ptr<Identity> identity;
    ToastNotifier basic{nullptr}, interactive{nullptr};
    std::map<std::string, Active> active;
public:
    Windows(std::string path, Emit callback) : icon(std::move(path)), emit(std::move(callback)) {}

    void show(const Notice& notice) override {
        if (active.count(notice.tag)) throw SubmissionFailure{"input", "duplicate-tag"};
        auto toast = makeToast(notice);
        // Completion notices share the registered identity so the shell can show the app
        // icon; a failed registration still falls back to the plain app id for them.
        if (!identity) {
            try {
                identity = std::make_unique<Identity>(to_hstring(icon).c_str());
            } catch (...) {
                if (!notice.basic) throw;
            }
        }
        const hstring app = identity ? Identity::id : L"Dline";
        auto& sender = identity ? interactive : basic;
        if (!sender) sender = winrtStep("CreateToastNotifier", [&] { return ToastNotificationManager::CreateToastNotifier(app); });
        active.try_emplace(notice.tag, toast, sender, app, notice.tag, emit);
        try {
            const auto deadline = std::chrono::system_clock::time_point(std::chrono::milliseconds(notice.deadline));
            if (std::chrono::system_clock::now() >= deadline) throw SubmissionFailure{"input", "deadline"};
            winrtStep("Show", [&] { sender.Show(toast); });
        } catch (...) {
            active.erase(notice.tag);
            throw;
        }
    }

    void withdraw(const std::string& tag) override {
        auto item = active.extract(tag);
        if (item) item.mapped().hide();
    }

    ~Windows() override {
        for (auto& [tag, item] : active) item.hide();
    }
};
} // namespace

void checkToast(const Notice& notice) {
    Active probe(makeToast(notice), nullptr, {}, notice.tag, [](Event) {});
}

std::unique_ptr<Platform> createPlatform(std::string icon, Emit emit) {
    return std::make_unique<Windows>(std::move(icon), std::move(emit));
}
} // namespace notifier
