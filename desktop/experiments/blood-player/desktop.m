#import <AppKit/AppKit.h>
#import <MediaPlayer/MediaPlayer.h>
#import <ServiceManagement/ServiceManagement.h>

extern void au_send_bridge(NSDictionary *);
extern NSImage *au_cached_art(uint64_t album);
extern uint64_t au_bench(void);

static NSWindow *aurralWindow,*panel;
static id lostFocus;
static NSStatusItem *item;
static NSMutableArray<NSNumber *> *commands;
static NSDictionary *track;
static uint64_t artId;
static BOOL discord,closeToMenu=YES,preview;
static NSMutableDictionary *metadata;
static NSMutableArray *targets;
NSWindow *au_main_window(void) { return aurralWindow; }
static NSString *version;
static BOOL canRegister(void) {
    if (@available(macOS 13.0,*)) return [NSBundle.mainBundle.bundlePath.pathExtension isEqual:@"app"] &&
        NSBundle.mainBundle.bundleIdentifier.length>0 && !au_bench();
    return NO;
}
NSDictionary *au_desktop_settings(void) {
    BOOL login=NO;
    if (@available(macOS 13.0,*)) {
        if (canRegister()) login=SMAppService.mainAppService.status==SMAppServiceStatusEnabled;
    }
    return @{@"closeToTray":@(closeToMenu),@"discordPresence":@(discord),@"openAtLogin":@(login),
             @"supportsLogin":@(canRegister()),@"version":version ?: @"Blood"};
}

static void syncPresence(void) {
    if (au_bench()) return;
    au_send_bridge(@{@"type":@"presence",@"enabled":@(discord),@"track":discord&&track?track:NSNull.null});
}
NSString *au_desktop_change(NSString *key,BOOL value) {
    if ([key isEqual:@"closeToTray"]) closeToMenu=value;
    else if ([key isEqual:@"discordPresence"]) {
        discord=value;
        syncPresence();
    } else if ([key isEqual:@"openAtLogin"]&&canRegister()) {
        if (@available(macOS 13.0,*)) {
            NSError *error=nil;
            SMAppService *service=SMAppService.mainAppService;
            if (value) [service registerAndReturnError:&error];
            else [service unregisterAndReturnError:&error];
            if(error)return error.localizedDescription;
            if(service.status==SMAppServiceStatusRequiresApproval)return @"Approve Aurral under Login Items in System Settings.";
        }
    } else return @"This option requires the installed desktop app.";
    if (!au_bench()) au_send_bridge(@{@"type":@"setting",@"key":key,@"value":@(value)});
    return @"";
}

static void restoreWindow(void) {
    preview=NO;
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [aurralWindow deminiaturize:nil];
    [aurralWindow makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

// Keep the Blood window delegate in charge of focus, resizing and closing.
// Only the menu bar preference intercepts a user-initiated Close.
@interface AurralDesktop : NSObject <NSWindowDelegate>
@property(strong) id<NSWindowDelegate> original;
@end
@implementation AurralDesktop
- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.original respondsToSelector:selector];
}
- (id)forwardingTargetForSelector:(SEL)selector {
    return [self.original respondsToSelector:selector]?self.original:[super forwardingTargetForSelector:selector];
}
- (BOOL)windowShouldClose:(NSWindow *)window {
    if (!closeToMenu||!item) return [self.original windowShouldClose:window];
    [window orderOut:nil];
    if(!au_bench()) [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    return NO;
}
- (void)open:(id)sender {restoreWindow();}
- (void)mini:(id)sender {preview=!preview;}
- (void)quit:(id)sender {[NSApp terminate:nil];}
- (void)control:(NSMenuItem *)sender {[commands addObject:@(sender.tag)];}
- (void)click:(id)sender {
    if (NSApp.currentEvent.type!=NSEventTypeRightMouseUp && !(NSApp.currentEvent.modifierFlags & NSEventModifierFlagControl)) {
        preview=!preview;
        return;
    }
    NSMenu *menu=[NSMenu new];
    void (^add)(NSString *,SEL,NSInteger)=^(NSString *label, SEL selector,NSInteger code) {
        NSMenuItem *command=[menu addItemWithTitle:label action:selector keyEquivalent:@""];
        command.target=self;
        command.tag=code;
    };
    add(@"Mini player",@selector(mini:),0);
    add(@"Open Aurral",@selector(open:),0);
    if (track) {
        [menu addItem:NSMenuItem.separatorItem];
        add([NSString stringWithFormat:@"%@ — %@",track[@"title"],track[@"artist"]],nil,0);
        add([track[@"playing"] boolValue]?@"Pause":@"Play",@selector(control:),1);
        add(@"Next",@selector(control:),4);
        add(@"Previous",@selector(control:),5);
    }
    [menu addItem:NSMenuItem.separatorItem];
    add(@"Quit Aurral",@selector(quit:),0);
    [menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0,item.button.bounds.size.height) inView:item.button];
}
@end
static AurralDesktop *desktop;

static void handle(MPRemoteCommand *command,uint64_t code) {
    id target=[command addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event){
        uint64_t value=code;
        if([event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]){
            double seconds=((MPChangePlaybackPositionCommandEvent *)event).positionTime;
            if(!isfinite(seconds)||seconds<0)return MPRemoteCommandHandlerStatusCommandFailed;
            value=1000+(uint64_t)llround(seconds*1000);
        }
        dispatch_async(dispatch_get_main_queue(),^{ if(track)[commands addObject:@(value)]; });
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if(target)[targets addObject:@[command,target]];
}

static void remoteControls(BOOL active) {
    if(au_bench())return;
    if(!active){
        for(NSArray *pair in targets)[(MPRemoteCommand *)pair[0] removeTarget:pair[1]];
        targets=nil;
        return;
    }
    if(targets)return;
    targets=[NSMutableArray array];
    MPRemoteCommandCenter *center=MPRemoteCommandCenter.sharedCommandCenter;
    handle(center.togglePlayPauseCommand,1);
    handle(center.playCommand,2);
    handle(center.pauseCommand,3);
    handle(center.nextTrackCommand,4);
    handle(center.previousTrackCommand,5);
    handle(center.stopCommand,6);
    center.skipBackwardCommand.preferredIntervals=@[@10];
    center.skipForwardCommand.preferredIntervals=@[@10];
    handle(center.skipBackwardCommand,7);
    handle(center.skipForwardCommand,8);
    handle(center.changePlaybackPositionCommand,0);
}

static void publish(void) {
    if(!au_bench()){
        MPNowPlayingInfoCenter *info=MPNowPlayingInfoCenter.defaultCenter;
        info.nowPlayingInfo=metadata;
        info.playbackState=!track?MPNowPlayingPlaybackStateStopped:[track[@"playing"] boolValue]?MPNowPlayingPlaybackStatePlaying:MPNowPlayingPlaybackStatePaused;
    }
}
void au_art_ready(uint64_t album) {
    if(!metadata || !album || album!=artId)return;
    NSImage *cover=au_cached_art(album);
    if(!cover)return;
    metadata[MPMediaItemPropertyArtwork]=[[MPMediaItemArtwork alloc] initWithBoundsSize:cover.size requestHandler:^NSImage *(CGSize requested){return cover;}];
    publish();
}
void au_media(const uint8_t *bytes,size_t length) {
    if(!desktop)return;
    NSString *payload=[[NSString alloc]initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
    NSArray<NSString *> *p=[payload componentsSeparatedByString:@"\t"];
    if(p.count<7){
        track=nil;
        metadata=nil;
        artId=0;
    }else{
        BOOL playing=[p[0] boolValue];
        track=@{@"playing":@(playing),@"positionMs":@(p[1].longLongValue),@"durationMs":@(p[2].longLongValue),@"title":p[3],@"artist":p[4],@"album":p[5]};
        artId=p[6].longLongValue;
        metadata=[@{MPMediaItemPropertyTitle:p[3],MPMediaItemPropertyArtist:p[4],MPMediaItemPropertyAlbumTitle:p[5],
            MPMediaItemPropertyPlaybackDuration:@(p[2].doubleValue/1000),
            MPNowPlayingInfoPropertyElapsedPlaybackTime:@(p[1].doubleValue/1000),
            MPNowPlayingInfoPropertyPlaybackRate:@(playing?1.0:0.0)} mutableCopy];
        au_art_ready(artId);
    }
    remoteControls(track!=nil);
    publish();
    syncPresence();
}

uint64_t au_media_event(void) {
    NSNumber *number=commands.firstObject;
    if(number)[commands removeObjectAtIndex:0];
    return number.unsignedLongLongValue;
}

void au_desktop_start(void) {
    aurralWindow=NSApp.mainWindow ?: NSApp.keyWindow;
    for(NSWindow *candidate in NSApp.windows) if([candidate.title hasPrefix:@"Aurral"]&&candidate.canBecomeMainWindow){aurralWindow=candidate;break;}
    if(!aurralWindow)return;
    version=[NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"Blood";
    commands=[NSMutableArray array];
    desktop=[AurralDesktop new];
    desktop.original=aurralWindow.delegate;
    aurralWindow.delegate=desktop;
    if(!au_bench()){
        closeToMenu=strcmp(getenv("EDEN_CLOSE_TO_TRAY") ?: "1","0")!=0;
        discord=strcmp(getenv("EDEN_DISCORD") ?: "0","1")==0;
    }
    item=[NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    NSStatusBarButton *button=item.button;
    NSImage *icon=[[NSImage alloc] initWithContentsOfFile:@"assets/trayTemplate.png"];
    icon.template=YES;
    icon.size=NSMakeSize(19,19);
    button.image=icon;
    if (!icon)button.title=@"A";
    button.toolTip=@"Aurral";
    button.target=desktop;
    button.action=@selector(click:);
    [button sendActionOn:NSEventMaskLeftMouseUp|NSEventMaskRightMouseUp];

}

uint64_t au_desktop_probe(uint64_t phase) {
    if(!desktop || au_bench()!=14)return 0;
    if(phase==0) {
        if(![aurralWindow.delegate respondsToSelector:@selector(windowShouldClose:)]||!item.button)return 0;
        [aurralWindow performClose:nil];
        BOOL hidden=!aurralWindow.isVisible;
        restoreWindow();
        return hidden && aurralWindow.isVisible;
    }
    if(!track || !metadata[MPMediaItemPropertyTitle])return 0;
    if(phase==1 || phase==2){
        NSMenuItem *action=[NSMenuItem new];
        action.tag=phase==1?1:4;
        [desktop control:action];
        return 1;
    }
    if(phase==3){[desktop mini:nil];return preview;}
    return 0;
}
void au_desktop_finish(void) {
    if(!desktop)return;
    if(track)au_media(NULL,0);
    if(lostFocus)[NSNotificationCenter.defaultCenter removeObserver:lostFocus];
    lostFocus=nil;
    panel=nil;
    aurralWindow.delegate=desktop.original;
    [NSStatusBar.systemStatusBar removeStatusItem:item];
    item=nil;
    desktop=nil;
    aurralWindow=nil;
}

uint64_t au_tray_show(void) {return preview;}
void au_tray_change(uint64_t action) {
    preview=NO;
    if(action==1)restoreWindow();
    if(action==2)[NSApp terminate:nil];
}
void au_tray_anchor(void) {
    NSWindow *button=item.button.window;
    if(!button)return;
    if(!panel){
        for(NSWindow *candidate in NSApp.windows){
            if(candidate==aurralWindow||candidate==button)continue;
            if([candidate.title isEqual:@"Aurral mini player"]||([candidate isKindOfClass:NSPanel.class]&&candidate.isVisible&&candidate.frame.size.width==360)){
                panel=candidate;
                break;
            }
        }
        if(!panel)return;
        panel.hasShadow=YES;
        panel.level=NSStatusWindowLevel;
        panel.collectionBehavior=NSWindowCollectionBehaviorCanJoinAllSpaces|NSWindowCollectionBehaviorFullScreenAuxiliary;
        lostFocus=[NSNotificationCenter.defaultCenter addObserverForName:NSWindowDidResignKeyNotification object:panel
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note){ if(!au_bench())preview=NO; }];
    }
    NSRect anchor=button.frame,area=button.screen.visibleFrame;
    CGFloat width=NSWidth(panel.frame),height=NSHeight(panel.frame);
    CGFloat x=fmax(NSMinX(area)+6,fmin(NSMaxX(area)-6-width,round(NSMidX(anchor)-width/2)));
    CGFloat y=fmax(NSMinY(area)+6,NSMaxY(area)-6-height);
    [panel setFrameOrigin:NSMakePoint(x,y)];
    if(!panel.isKeyWindow)[panel makeKeyAndOrderFront:nil];
}
