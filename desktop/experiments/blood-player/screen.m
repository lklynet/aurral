#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <ImageIO/ImageIO.h>

extern void au_notify(NSString *);
extern uint64_t au_bench(void);
extern uint64_t au_reduced(void);
extern NSDictionary *au_loop_graph(void);
extern NSDictionary *au_loop_jumps(void);
extern NSWindow *au_main_window(void);

static BOOL showing,owned,menu,sleeping,playing;
static NSTimer *wakeTimer;
static id motion,exited,assertion;
static NSString *mode;
static WKWebView *effects;
static BOOL loaded,inFlight,dirty;
static NSInteger scene,step;
static CGImageRef frame;
static uint64_t generation;

static void awake(void) {
    [wakeTimer invalidate];wakeTimer=nil;
    if(sleeping) {
        sleeping=NO;
        [NSCursor setHiddenUntilMouseMoves:NO];
        au_notify(@"idle\tfalse");
    }
    if(!showing||menu)return;
    wakeTimer=[NSTimer scheduledTimerWithTimeInterval:3 repeats:NO block:^(NSTimer *t){
        if(!showing||menu)return;
        sleeping=YES;
        if(au_main_window().isKeyWindow)[NSCursor setHiddenUntilMouseMoves:YES];
        au_notify(@"idle\ttrue");
    }];
}

static void presentation(BOOL active) {
    NSWindow *window=au_main_window();
    if(au_bench()||!window)return;
    if(!active||!playing) {
        if(assertion)[NSProcessInfo.processInfo endActivity:assertion];
        assertion=nil;
    }else if(!assertion)assertion=[NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleDisplaySleepDisabled reason:@"Full screen player"];
    if(showing==active)return;
    if(active) {
        owned=!(window.styleMask&NSWindowStyleMaskFullScreen);
        if(owned)[window toggleFullScreen:nil];
        exited=[NSNotificationCenter.defaultCenter addObserverForName:NSWindowDidExitFullScreenNotification object:window queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *notification){
            if(showing)au_notify(@"exit-screen");
        }];
        motion=[NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown|NSEventMaskMouseMoved|NSEventMaskLeftMouseDown|NSEventMaskScrollWheel handler:^NSEvent *(NSEvent *event){
            if(event.window==window)awake();
            return event;
        }];
    }else{
        if(exited)[NSNotificationCenter.defaultCenter removeObserver:exited];exited=nil;
        if(motion)[NSEvent removeMonitor:motion];motion=nil;
        if(owned&&(window.styleMask&NSWindowStyleMaskFullScreen))[window toggleFullScreen:nil];
        owned=NO;
    }
}

// WebKit is created only for the WebGL effects. The surface is never shown,
// cannot access the network, and has no access to the session bridge.
@interface AurralEffects : NSObject<WKNavigationDelegate>
@end
static AurralEffects *delegate;
static void closeSurface(void) {
    generation++;
    effects.navigationDelegate=nil;
    [effects stopLoading];
    effects=nil;delegate=nil;mode=nil;
    if(frame)CGImageRelease(frame);
    frame=NULL;
    loaded=inFlight=dirty=NO;
}
static void failSurface(void) {
    closeSurface();
    au_notify(@"effect-error");
}
@implementation AurralEffects
- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if(view!=effects)return;
    uint64_t current=generation;
    [view callAsyncJavaScript:@"setMode(mode,graph)" arguments:@{@"mode":mode,@"graph":au_loop_graph() ?: NSNull.null} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id value,NSError *error){
        if(generation!=current)return;
        if(error)failSurface();else loaded=YES;
    }];
}
- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if(view==effects)failSurface();
}
@end

static void setEffect(NSString *next) {
    if(mode==next||[mode isEqual:next])return;
    closeSurface();
    if(!next)return;
    mode=[next copy];
    WKWebViewConfiguration *config=[WKWebViewConfiguration new];
    config.websiteDataStore=WKWebsiteDataStore.nonPersistentDataStore;
    config.mediaTypesRequiringUserActionForPlayback=WKAudiovisualMediaTypeNone;
    effects=[[WKWebView alloc] initWithFrame:NSMakeRect(0,0,640,400) configuration:config];
    effects.navigationDelegate=delegate=[AurralEffects new];
    NSString *folder=[NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"assets"];
    NSURL *root=[NSURL fileURLWithPath:folder isDirectory:YES];
    [effects loadFileURL:[root URLByAppendingPathComponent:@"surface.html"] allowingReadAccessToURL:root];
}

void au_screen(const uint8_t *data,size_t n) {
    if(!n){presentation(NO);showing=NO;awake();closeSurface();return;}
    NSString *text=[[NSString alloc] initWithBytes:data length:n encoding:NSUTF8StringEncoding];
    NSArray *fields=[text componentsSeparatedByString:@"\t"];
    if(fields.count<9)return;
    BOOL active=[fields[0] boolValue];
    playing=[fields[4] boolValue];
    menu=[fields[7] boolValue];
    presentation(active);
    showing=active;
    awake();
    NSInteger type=[fields[2] integerValue],orbit=[fields[3] integerValue];
    scene=[fields[5] integerValue];
    step=[fields[8] integerValue];
    if(step==2)step=-1;
    if(!au_bench())[NSUserDefaults.standardUserDefaults setObject:[fields subarrayWithRange:NSMakeRange(1,3)] forKey:@"AurralEdenStage"];
    NSString *selected=nil;
    if(active) {
        if([fields[6] boolValue]) {
            if(orbit<2)selected=orbit||au_reduced()?@"orbit":@"halo";
        } else if(type==2&&!au_reduced())selected=@"milkdrop";
    }
    setEffect(selected);
    dirty=YES;
}

void au_screen_restore(void) {
    NSArray *fields=[NSUserDefaults.standardUserDefaults arrayForKey:@"AurralEdenStage"];
    if(!au_bench() && fields.count==3)au_notify([@"screen\t" stringByAppendingString:[fields componentsJoinedByString:@"\t"]]);
}

uint64_t au_texture(uint64_t millis,uint64_t bass,uint8_t *out,size_t cap) {
    if(!effects||!loaded)return 0;
    if(!inFlight&&(playing||dirty)){
        inFlight=YES;dirty=NO;
        uint64_t revision=generation;
        NSDictionary *args=@{@"scene":@(scene),@"position":@(millis/1000.0),@"jumps":au_loop_jumps() ?: @{},@"bass":@(bass),@"play":@(playing&&!au_reduced()),@"step":@(step)};
        step=0;
        [effects callAsyncJavaScript:@"return renderFrame(scene,position,jumps,bass,play,step)" arguments:args inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(NSArray *result,NSError *error){
            if(generation!=revision)return;
            inFlight=NO;
            if(error||![result isKindOfClass:NSArray.class]||result.count!=2){failSurface();return;}
            if([result[0] length]){au_notify(result[0]);dirty=YES;}
            NSData *data=[[NSData alloc] initWithBase64EncodedString:result[1] options:0];
            CGImageSourceRef source=data?CGImageSourceCreateWithData((__bridge CFDataRef)data,NULL):NULL;
            if(!source)return;
            if(frame)CGImageRelease(frame);
            frame=CGImageSourceCreateImageAtIndex(source,0,NULL);
            CFRelease(source);
        }];
    }
    if(!frame||cap<640*400*4)return 0;
    CGColorSpaceRef space=CGColorSpaceCreateDeviceRGB();
    CGContextRef context=CGBitmapContextCreate(out,640,400,8,640*4,space,kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(space);
    if(!context)return 0;
    CGContextDrawImage(context,CGRectMake(0,0,640,400),frame);
    CGContextRelease(context);
    CGImageRelease(frame);frame=NULL;
    return 1;
}
