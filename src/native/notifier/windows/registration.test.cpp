#include "registration.h"

namespace {
using notifier::Registration;
constexpr auto installed = LR"(C:\editor\extensions\publisher.dline-dev\assets\icons\icon.png)";
constexpr auto checkout = LR"(E:\src\dline\assets\icons\icon.png)";

// The first owner may outlive the second or vice versa. Only a live owner can lend its icon.
static_assert(!Registration::mismatch(true, checkout, L"Dline", installed));
static_assert(!Registration::mismatch(true, installed, L"Dline", checkout));
static_assert(!Registration::mismatch(false, installed, L"Dline", installed));
static_assert(Registration::mismatch(false, checkout, L"Dline", installed));
static_assert(Registration::mismatch(true, checkout, L"Foreign", installed));
static_assert(Registration::mismatch(true, checkout, L"Dline", L""));
static_assert(Registration::mismatch(true, checkout, L"Dline", LR"(C:\other\icon.png)"));
static_assert(Registration::mismatch(true, checkout, L"Dline", LR"(\\host\share\assets\icons\icon.png)"));
static_assert(Registration::mismatch(true, checkout, L"Dline", LR"(C:\editor\..\assets\icons\icon.png)"));

// A changed icon or a later rewrite of the same value cannot authorize cleanup.
static_assert(Registration{installed, 41} == Registration{installed, 41});
static_assert(Registration{installed, 41} != Registration{checkout, 41});
static_assert(Registration{installed, 41} != Registration{installed, 42});
} // namespace
