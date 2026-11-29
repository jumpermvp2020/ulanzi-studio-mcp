#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

static volatile sig_atomic_t stopping = 0;
static bool held[128];

static void stop(int signum) { (void)signum; stopping = 1; }

static CGEventFlags modifier_flag(unsigned code) {
    switch (code) {
        case kVK_Command: return kCGEventFlagMaskCommand;
        case kVK_Shift: return kCGEventFlagMaskShift;
        case kVK_Option: return kCGEventFlagMaskAlternate;
        case kVK_Control: return kCGEventFlagMaskControl;
        case kVK_Function: return kCGEventFlagMaskSecondaryFn;
        default: return 0;
    }
}

static bool post_key(unsigned code, bool down) {
    CGEventRef event = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)code, down);
    if (!event) return false;
    held[code] = down;
    CGEventFlags flags = 0;
    for (unsigned i = 0; i < 128; ++i) if (held[i]) flags |= modifier_flag(i);
    CGEventSetFlags(event, flags);
    if (modifier_flag(code)) {
        CGEventSetType(event, kCGEventFlagsChanged);
    }
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

int main(int argc, char **argv) {
    (void)argv;
    bool trusted = AXIsProcessTrusted();
    if (argc > 1) { puts(trusted ? "trusted" : "not-trusted"); return trusted ? 0 : 2; }
    if (!trusted) { fputs("not-trusted\n", stderr); return 2; }
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    setvbuf(stdout, NULL, _IOLBF, 0);
    puts("ready");
    char buffer[128], op, extra;
    unsigned code;
    while (!stopping && fgets(buffer, sizeof buffer, stdin)) {
        if (sscanf(buffer, " %c %u %c", &op, &code, &extra) != 2 || code >= 128 || (op != 'D' && op != 'U')) {
            puts("error");
            continue;
        }
        bool down = op == 'D';
        if (held[code] == down) { puts("ok"); continue; }
        if (!post_key(code, down)) { puts("error"); continue; }
        puts("ok");
    }
    for (unsigned i = 128; i-- > 0;) if (held[i] && !modifier_flag(i)) post_key(i, false);
    for (unsigned i = 128; i-- > 0;) if (held[i]) post_key(i, false);
    return 0;
}
