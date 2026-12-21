#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include "notifier.h"
#include <map>
#include <mutex>
#include <stdexcept>

namespace {
NSString* stringOf(const std::string& text) { return [NSString stringWithUTF8String:text.c_str()]; }

struct MacState {
    std::mutex mutex;
    std::map<std::string, std::vector<notifier::Button>> active;
    notifier::Emit emit;
};
} // namespace

@interface DlineNotificationDelegate : NSObject <UNUserNotificationCenterDelegate> {
@public
    std::shared_ptr<MacState> state;
}
@end

@implementation DlineNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter*)center
       willPresentNotification:(UNNotification*)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter*)center
 didReceiveNotificationResponse:(UNNotificationResponse*)response
         withCompletionHandler:(void (^)(void))complete {
    NSString* identifier = response.notification.request.identifier;
    if ([identifier hasPrefix:@"dline."]) {
        std::string tag = [identifier substringFromIndex:6].UTF8String;
        std::lock_guard lock(state->mutex);
        auto item = state->active.find(tag);
        if (item != state->active.end()) {
            NSString* action = response.actionIdentifier;
            if ([action isEqualToString:UNNotificationDefaultActionIdentifier]) state->emit({"activated", tag, "focus"});
            else if ([action isEqualToString:UNNotificationDismissActionIdentifier]) state->emit({"dismissed", tag});
            else for (const auto& button : item->second) {
                if (![action isEqualToString:stringOf(tag + "." + button.id)]) continue;
                notifier::Event event{"activated", tag, button.id};
                if ([response isKindOfClass:[UNTextInputNotificationResponse class]]) {
                    event.text = ((UNTextInputNotificationResponse*)response).userText.UTF8String;
                }
                state->emit(std::move(event));
                break;
            }
        }
    }
    complete();
}
@end

namespace notifier {
namespace {
class MacDesktop final : public Platform {
    std::shared_ptr<MacState> state = std::make_shared<MacState>();
    UNUserNotificationCenter* center = nil;
    DlineNotificationDelegate* delegate = nil;
    NSMutableSet<NSString*>* identifiers = nil;

    void connect() {
        if (center && center.delegate == delegate) return;
        // A plain Node process has no macOS notification identity. Never replace a host delegate.
        if (!NSBundle.mainBundle.bundleIdentifier || ![NSBundle.mainBundle.bundlePath hasSuffix:@".app"])
            throw std::runtime_error("No application bundle");
        auto candidate = [UNUserNotificationCenter currentNotificationCenter];
        if (candidate.delegate) throw std::runtime_error("Host notification delegate in use");
        identifiers = [NSMutableSet set];
        delegate = [DlineNotificationDelegate new];
        delegate->state = state;
        center = candidate;
        center.delegate = delegate;
    }

    // Category registration is application-wide, not private to a VS Code window.
    bool updateCategories(UNNotificationCategory* add, NSSet<NSString*>* remove) {
        if (center.delegate != delegate) return false;
        auto done = dispatch_semaphore_create(0);
        __block NSSet<UNNotificationCategory*>* registered = nil;
        [center getNotificationCategoriesWithCompletionHandler:^(NSSet<UNNotificationCategory*>* value) {
            registered = value;
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) || !registered || center.delegate != delegate)
            return false;
        NSMutableSet<UNNotificationCategory*>* next = [registered mutableCopy];
        for (UNNotificationCategory* item in registered) {
            if ([remove containsObject:item.identifier]) [next removeObject:item];
        }
        if (add) [next addObject:add];
        [center setNotificationCategories:next];
        return true;
    }

    void submit(const Notice& notice) {
        connect();
        NSString* identifier = stringOf("dline." + notice.tag);
        auto content = [UNMutableNotificationContent new];
        content.title = stringOf(notice.title);
        content.body = stringOf(notice.body);
        content.categoryIdentifier = identifier;
        auto actions = [NSMutableArray<UNNotificationAction*> array];
        for (const auto& button : notice.buttons) {
            NSString* key = stringOf(notice.tag + "." + button.id);
            NSString* label = stringOf(button.label);
            if (button.id == "reply-text") {
                [actions addObject:[UNTextInputNotificationAction actionWithIdentifier:key title:label
                    options:UNNotificationActionOptionAuthenticationRequired textInputButtonTitle:label textInputPlaceholder:@""]];
            } else {
                [actions addObject:[UNNotificationAction actionWithIdentifier:key title:label
                    options:UNNotificationActionOptionAuthenticationRequired]];
            }
        }
        auto category = [UNNotificationCategory categoryWithIdentifier:identifier actions:actions
            intentIdentifiers:@[] options:UNNotificationCategoryOptionCustomDismissAction];
        if (!updateCategories(category, nil)) throw std::runtime_error("Cannot register notification actions");
        [identifiers addObject:identifier];
        auto request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
        auto shared = state;
        const auto tag = notice.tag;
        {
            std::lock_guard lock(shared->mutex);
            shared->active.emplace(tag, notice.buttons);
        }
        // Ask only on an enabled notification, never at worker startup.
        auto target = center;
        [target requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL granted, NSError* error) {
            std::lock_guard lock(shared->mutex);
            if (!shared->active.count(tag)) return;
            if (!granted || error) {
                shared->emit({"failed", tag});
                return;
            }
            [target addNotificationRequest:request withCompletionHandler:^(NSError* failure) {
                if (failure) shared->emit({"failed", tag});
            }];
        }];
    }

public:
    explicit MacDesktop(Emit emit) { state->emit = std::move(emit); }
    void show(const Notice& notice) override {
        @autoreleasepool {
            @try { submit(notice); }
            @catch (NSException* exception) { throw std::runtime_error("macOS notification unavailable"); }
        }
    }
    void withdraw(const std::string& tag) override {
        @autoreleasepool {
            {
                std::lock_guard lock(state->mutex);
                if (!state->active.erase(tag)) return;
            }
            auto key = stringOf("dline." + tag);
            [center removePendingNotificationRequestsWithIdentifiers:@[key]];
            [center removeDeliveredNotificationsWithIdentifiers:@[key]];
            if (updateCategories(nil, [NSSet setWithObject:key])) [identifiers removeObject:key];
        }
    }
    ~MacDesktop() override {
        @autoreleasepool {
            if (!center) return;
            {
                std::lock_guard lock(state->mutex);
                state->active.clear();
            }
            [center removePendingNotificationRequestsWithIdentifiers:identifiers.allObjects];
            [center removeDeliveredNotificationsWithIdentifiers:identifiers.allObjects];
            if (center.delegate == delegate) {
                if (identifiers.count) updateCategories(nil, identifiers);
                center.delegate = nil;
            }
        }
    }
};
} // namespace

std::unique_ptr<Platform> createPlatform(std::string, Emit emit) {
    return std::make_unique<MacDesktop>(std::move(emit));
}
} // namespace notifier
