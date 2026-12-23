#include "notifier.h"
#include <gio/gio.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>

namespace notifier {
namespace {
constexpr auto service = "org.freedesktop.Notifications";
constexpr auto path = "/org/freedesktop/Notifications";
constexpr int timeout = 3000;
using Variant = std::unique_ptr<GVariant, decltype(&g_variant_unref)>;
using Text = std::unique_ptr<gchar, decltype(&g_free)>;

class Bus {
    std::unique_ptr<GMainContext, decltype(&g_main_context_unref)> context{g_main_context_new(), g_main_context_unref};
    std::unique_ptr<GDBusConnection, decltype(&g_object_unref)> connection{nullptr, g_object_unref};
    std::atomic_bool closing{false};
    std::thread receiver;
    guint subscription = 0;
    std::mutex mutex;
    struct Entry {
        std::string tag;
        std::vector<Button> buttons;
    };
    using Key = std::pair<std::string, guint32>;
    std::map<Key, Entry> active;
    Emit emit;

    Variant call(const char* owner, const char* method, GVariant* args, const GVariantType* type) {
        Variant reply(g_dbus_connection_call_sync(connection.get(), owner, path, service, method, args, type,
                                                  G_DBUS_CALL_FLAGS_NONE, timeout, nullptr, nullptr), g_variant_unref);
        if (!reply) throw std::runtime_error("Desktop service unavailable");
        return reply;
    }

    static void signal(GDBusConnection*, const gchar* sender, const gchar*, const gchar*, const gchar* member,
                       GVariant* args, gpointer data) noexcept {
        auto& self = *static_cast<Bus*>(data);
        const bool invoked = g_str_equal(member, "ActionInvoked") && g_variant_is_of_type(args, G_VARIANT_TYPE("(us)"));
        const bool closed = g_str_equal(member, "NotificationClosed") && g_variant_is_of_type(args, G_VARIANT_TYPE("(uu)"));
        if (!sender || (!invoked && !closed)) return;
        guint32 id = 0;
        g_variant_get_child(args, 0, "u", &id);
        std::lock_guard lock(self.mutex);
        const auto found = self.active.find({sender, id});
        if (found == self.active.end()) return;
        const auto& entry = found->second;
        if (closed) {
            self.emit({"dismissed", entry.tag});
            self.active.erase(found);
            return;
        }
        const gchar* key = nullptr;
        g_variant_get_child(args, 1, "&s", &key);
        if (g_str_equal(key, "default")) self.emit({"activated", entry.tag, "focus"});
        else for (const auto& button : entry.buttons) {
            if (button.id == key) self.emit({"activated", entry.tag, button.id});
        }
    }

public:
    explicit Bus(Emit callback) : emit(std::move(callback)) {
        Text address(g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION, nullptr, nullptr), g_free);
        if (!address) throw std::runtime_error("No desktop session");
        const auto flags = static_cast<GDBusConnectionFlags>(G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
                                                             G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION);
        connection.reset(g_dbus_connection_new_for_address_sync(address.get(), flags, nullptr, nullptr, nullptr));
        if (!connection) throw std::runtime_error("Cannot connect to desktop session");
        g_dbus_connection_set_exit_on_close(connection.get(), FALSE);
        g_main_context_push_thread_default(context.get());
        subscription = g_dbus_connection_signal_subscribe(connection.get(), service, service, nullptr, path, nullptr,
                                                           G_DBUS_SIGNAL_FLAGS_NONE, signal, this, nullptr);
        g_main_context_pop_thread_default(context.get());
        receiver = std::thread([this] {
            while (!closing) g_main_context_iteration(context.get(), TRUE);
        });
    }

    bool connected() const { return !g_dbus_connection_is_closed(connection.get()); }

    void show(const Notice& notice) {
        const auto caps = call(service, "GetCapabilities", nullptr, G_VARIANT_TYPE("(as)"));
        // Pin the unique owner so a desktop daemon restart cannot reuse a pending id.
        Variant owner(g_dbus_connection_call_sync(connection.get(), "org.freedesktop.DBus", "/org/freedesktop/DBus",
            "org.freedesktop.DBus", "GetNameOwner", g_variant_new("(s)", service), G_VARIANT_TYPE("(s)"),
            G_DBUS_CALL_FLAGS_NONE, timeout, nullptr, nullptr), g_variant_unref);
        if (!owner) throw std::runtime_error("Notification service not running");
        const gchar* destination = nullptr;
        g_variant_get(owner.get(), "(&s)", &destination);
        Variant names(g_variant_get_child_value(caps.get(), 0), g_variant_unref);
        const auto supports = [&](const char* name) {
            GVariantIter it;
            const gchar* cap = nullptr;
            g_variant_iter_init(&it, names.get());
            while (g_variant_iter_next(&it, "&s", &cap)) if (g_str_equal(cap, name)) return true;
            return false;
        };
        const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        if (notice.deadline <= now) throw std::runtime_error("Expired notification");
        Entry entry{notice.tag, {}};
        GVariantBuilder actions;
        g_variant_builder_init(&actions, G_VARIANT_TYPE("as"));
        if (supports("actions")) {
            g_variant_builder_add(&actions, "s", "default");
            g_variant_builder_add(&actions, "s", "Dline");
            if (supports("body")) for (const auto& button : notice.buttons) {
                if (button.id == "reply-text") continue;
                entry.buttons.push_back(button);
                g_variant_builder_add(&actions, "s", button.id.c_str());
                g_variant_builder_add(&actions, "s", button.label.c_str());
            }
        }
        Text escaped(g_markup_escape_text(notice.body.c_str(), -1), g_free);
        const auto body = supports("body-markup") ? escaped.get() : notice.body.c_str();
        auto args = g_variant_new("(susssasa{sv}i)", "Dline", 0u, "", notice.title.c_str(), body,
                                  &actions, nullptr, static_cast<gint32>(notice.deadline - now));
        std::lock_guard lock(mutex);
        auto reply = call(destination, "Notify", args, G_VARIANT_TYPE("(u)"));
        guint32 id = 0;
        g_variant_get(reply.get(), "(u)", &id);
        if (!id) throw std::runtime_error("Invalid notification id");
        active.emplace(Key{destination, id}, std::move(entry));
    }

    void withdraw(const std::string& tag) {
        std::lock_guard lock(mutex);
        for (auto it = active.begin(); it != active.end(); ++it) {
            if (it->second.tag != tag) continue;
            close(it->first);
            active.erase(it);
            return;
        }
    }

    void close(const Key& key) {
        g_dbus_connection_call(connection.get(), key.first.c_str(), path, service, "CloseNotification",
                               g_variant_new("(u)", key.second), nullptr, G_DBUS_CALL_FLAGS_NO_AUTO_START,
                               timeout, nullptr, nullptr, nullptr);
    }

    ~Bus() {
        closing = true;
        g_main_context_wakeup(context.get());
        receiver.join();
        g_dbus_connection_signal_unsubscribe(connection.get(), subscription);
        for (const auto& [key, entry] : active) close(key);
        g_dbus_connection_flush_sync(connection.get(), nullptr, nullptr);
    }
};

class LinuxDesktop final : public Platform {
    Emit emit;
    std::unique_ptr<Bus> bus;
public:
    explicit LinuxDesktop(Emit callback) : emit(std::move(callback)) {}
    void show(const Notice& notice) override {
        if (!bus || !bus->connected()) bus = std::make_unique<Bus>(emit);
        bus->show(notice);
    }
    void withdraw(const std::string& tag) override { if (bus) bus->withdraw(tag); }
};
} // namespace

std::unique_ptr<Platform> createPlatform(std::string, Emit emit) {
    return std::make_unique<LinuxDesktop>(std::move(emit));
}
} // namespace notifier
