#include "notifier.h"
#include <napi.h>
#include <algorithm>
#include <chrono>
#include <mutex>
#include <stdexcept>

namespace notifier {
namespace {
void deliver(napi_env env, napi_value callback, void*, void* data) {
    std::unique_ptr<Event> event(static_cast<Event*>(data));
    if (!env || !callback) return;
    try {
        Napi::Object result = Napi::Object::New(env);
        result.Set("kind", event->kind);
        result.Set("tag", event->tag);
        if (event->kind == "activated") {
            result.Set("action", event->action);
            result.Set("text", event->text);
            if (event->choice) result.Set("choice", *event->choice);
            if (event->replyMode) result.Set("replyMode", *event->replyMode);
        } else if (event->kind == "failed") {
            result.Set("stage", "display");
            result.Set("code", event->code);
        }
        Napi::Function(env, callback).Call({result});
    } catch (const Napi::Error& error) {
        error.ThrowAsJavaScriptException();
    }
}

// A single thread-safe callback per worker, never a JS call on a system thread.
class Dispatcher {
    std::mutex mutex;
    napi_threadsafe_function callback = nullptr;
public:
    Dispatcher(Napi::Env env, Napi::Function listener) {
        auto name = Napi::String::New(env, "DlineNotifier");
        if (napi_create_threadsafe_function(env, listener, nullptr, name, 0, 1, nullptr, nullptr,
                                            nullptr, deliver, &callback) != napi_ok) {
            throw std::runtime_error("Cannot initialize notification callback");
        }
        napi_unref_threadsafe_function(env, callback);
    }

    void post(Event event) {
        std::lock_guard lock(mutex);
        if (!callback) return;
        auto data = std::make_unique<Event>(std::move(event));
        auto status = napi_call_threadsafe_function(callback, data.get(), napi_tsfn_nonblocking);
        if (status == napi_ok) data.release();
        if (status == napi_closing) callback = nullptr;
    }

    void close() {
        std::lock_guard lock(mutex);
        if (callback) napi_release_threadsafe_function(callback, napi_tsfn_abort);
        callback = nullptr;
    }
    ~Dispatcher() { close(); }
};

std::string stringField(const Napi::Object& obj, const char* key) {
    const auto value = obj.Get(key);
    return value.IsString() ? value.As<Napi::String>().Utf8Value() : std::string{};
}

Notice parse(const Napi::Object& value) {
    Notice notice{};
    notice.tag = stringField(value, "tag");
    if (notice.tag.size() != 16 || notice.tag.find_first_not_of("0123456789abcdef") != std::string::npos)
        throw SubmissionFailure{"input", "tag"};
    notice.deadline = value.Get("deadline").As<Napi::Number>().Int64Value();
    const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    if (notice.deadline <= now || notice.deadline > now + 900000) throw SubmissionFailure{"input", "deadline"};
    notice.basic = value.Get("basic").As<Napi::Boolean>().Value();
    notice.xml = stringField(value, "xml");
    notice.title = stringField(value, "title");
    notice.body = stringField(value, "body");
    const auto buttons = value.Get("buttons");
    if (!notice.basic && buttons.IsArray()) {
        auto list = buttons.As<Napi::Array>();
        if (list.Length() > 6) throw SubmissionFailure{"input", "buttons"};
        for (uint32_t i = 0; i < list.Length(); ++i) {
            auto button = list.Get(i).As<Napi::Object>();
            notice.buttons.push_back({stringField(button, "id"), stringField(button, "label")});
        }
    }
    return notice;
}

struct Session {
    std::shared_ptr<Dispatcher> dispatcher;
    std::unique_ptr<Platform> platform;

    void close() {
        if (dispatcher) dispatcher->close();
        platform.reset();
        dispatcher.reset();
    }
    ~Session() { close(); }
};

Napi::Error submissionError(Napi::Env env, const SubmissionFailure& failure) {
    auto error = Napi::Error::New(env, std::string("Notification submission failed at ") + failure.operation);
    error.Value().Set("stage", failure.stage);
    error.Value().Set("operation", failure.operation);
    error.Value().Set("code", failure.code);
    return error;
}

template<typename Operation>
void withNotice(const Napi::CallbackInfo& info, Operation operation) {
    if (!info[0].IsObject()) throw submissionError(info.Env(), {"input", "payload"});
    try {
        operation(parse(info[0].As<Napi::Object>()));
    } catch (const SubmissionFailure& failure) {
        throw submissionError(info.Env(), failure);
    } catch (const Napi::Error&) {
        throw submissionError(info.Env(), {"input", "payload"});
    } catch (...) {
        throw submissionError(info.Env(), {"display", "submit"});
    }
}

void cleanup(void* data) { delete static_cast<Session*>(data); }

Napi::Object initialize(Napi::Env env, Napi::Object exports) {
    // Keep each Node environment independent, including successive extension workers.
    const auto session = new Session();
    if (napi_add_env_cleanup_hook(env, cleanup, session) != napi_ok) {
        delete session;
        throw Napi::Error::New(env, "Cannot register notifier cleanup");
    }
    exports.Set("open", Napi::Function::New(env, [session](const Napi::CallbackInfo& info) {
        if (session->platform || !info[0].IsString() || !info[1].IsFunction())
            throw Napi::Error::New(info.Env(), "Invalid notifier initialization");
        try {
            auto dispatcher = std::make_shared<Dispatcher>(info.Env(), info[1].As<Napi::Function>());
            session->platform = createPlatform(info[0].As<Napi::String>().Utf8Value(),
                [weak = std::weak_ptr<Dispatcher>(dispatcher)](Event event) {
                    if (auto target = weak.lock()) target->post(std::move(event));
                });
            session->dispatcher = std::move(dispatcher);
        } catch (...) {
            throw Napi::Error::New(info.Env(), "Notifier initialization failed");
        }
    }));
#ifdef _WIN32
    exports.Set("check", Napi::Function::New(env, [session](const Napi::CallbackInfo& info) {
        if (!session->platform) throw Napi::Error::New(info.Env(), "Notifier unavailable");
        withNotice(info, checkToast);
    }));
#endif
    exports.Set("show", Napi::Function::New(env, [session](const Napi::CallbackInfo& info) {
        if (!session->platform) throw Napi::Error::New(info.Env(), "Notifier unavailable");
        withNotice(info, [session](const Notice& notice) { session->platform->show(notice); });
    }));
    exports.Set("withdraw", Napi::Function::New(env, [session](const Napi::CallbackInfo& info) {
        if (!session->platform || !info[0].IsString()) return;
        try {
            session->platform->withdraw(info[0].As<Napi::String>().Utf8Value());
        } catch (...) {
            throw Napi::Error::New(info.Env(), "Notification withdrawal failed");
        }
    }));
    exports.Set("dispose", Napi::Function::New(env, [session](const Napi::CallbackInfo&) { session->close(); }));
    return exports;
}
} // namespace
} // namespace notifier

using notifier::initialize;
NODE_API_MODULE(notifier, initialize)
