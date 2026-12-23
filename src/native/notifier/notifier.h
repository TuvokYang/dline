#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace notifier {
struct Button {
    std::string id;
    std::string label;
};

struct Notice {
    std::string tag;
    std::int64_t deadline;
    bool basic;
    std::string xml;
    std::string title;
    std::string body;
    std::vector<Button> buttons;
};

// Diagnostics cross the JS boundary; only use fixed operation names, never input or OS messages.
struct SubmissionFailure {
    const char* stage;
    const char* operation;
    std::int32_t code = -1;
};

struct Event {
    std::string kind;
    std::string tag;
    std::string action;
    std::string text;
    std::optional<std::string> choice;
    std::optional<std::string> replyMode;
    std::int32_t code = -1;
};

// Platform callbacks can outlive a withdrawal. The host correlates one-use tags.
using Emit = std::function<void(Event)>;

class Platform {
public:
    virtual ~Platform() = default;
    virtual void show(const Notice& notice) = 0;
    virtual void withdraw(const std::string& tag) = 0;
};

#ifdef _WIN32
// Construct and subscribe in memory only. No identity, sender, display or history access.
void checkToast(const Notice& notice);
#endif

std::unique_ptr<Platform> createPlatform(std::string icon, Emit emit);
} // namespace notifier
