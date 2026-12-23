#import <AppKit/AppKit.h>
#import <CoreVideo/CoreVideo.h>
#import <stdatomic.h>

// Drive synthetic wheel events from the display clock, like requestAnimationFrame.
static atomic_bool ready;
static CVReturn refresh(CVDisplayLinkRef link, const CVTimeStamp *now, const CVTimeStamp *out,
                        CVOptionFlags flags, CVOptionFlags *result, void *ctx) {
    @autoreleasepool {
        atomic_store(&ready, true);
        [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined
            location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil
            subtype:0 data1:0 data2:0] atStart:NO];
    }
    return kCVReturnSuccess;
}

uint64_t au_refresh(uint64_t enabled) {
    static CVDisplayLinkRef link;
    if (!enabled) {
        CVDisplayLinkStop(link);
        CVDisplayLinkRelease(link);
        link = NULL;
        return 0;
    }
    if (!link) {
        if (CVDisplayLinkCreateWithCGDisplay(CGMainDisplayID(), &link) != kCVReturnSuccess) return 0;
        CVDisplayLinkSetOutputCallback(link, refresh, NULL);
        CVDisplayLinkStart(link);
    }
    return atomic_exchange(&ready, false);
}
