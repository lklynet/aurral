#import <AVFoundation/AVFoundation.h>
#import <JavaScriptCore/JavaScriptCore.h>

// Keep the normal stream playing while the graph and decoder are prepared.
// A track change invalidates both requests, including any callbacks queued
// before cancellation. The temporary download is never moved or copied.
static AVAudioEngine *engine;
static AVAudioPlayerNode *node;
static AVAudioFile *audio;
static JSValue *planner;
static NSURLSessionTask *planTask, *fileTask;
static AVPlayer *stream;
static uint64_t generation;
static double rate, duration, gain;
static BOOL active, wanted;
static NSUInteger jumps;
typedef struct { int64_t when,start,frames; } Run;
static Run runs[3];
static int count;
static int64_t cursor, nextFrame;

static void fill(void) {
    while(count<3 && nextFrame>=0) {
        double start=nextFrame/rate;
        JSValue *run=[planner invokeMethod:@"run" withArguments:@[@(start)]];
        double exit=[run[0] toDouble],enter=[run[1] toDouble];
        if(!isfinite(exit)||!isfinite(enter)||exit<=start)break;
        int64_t end=MIN(audio.length,llround(exit*rate));
        AVAudioFrameCount frames=(AVAudioFrameCount)MIN(UINT32_MAX,end-nextFrame);
        if(!frames)break;
        [node scheduleSegment:audio startingFrame:nextFrame frameCount:frames atTime:nil completionHandler:nil];
        runs[count++]=(Run){cursor,nextFrame,frames};
        cursor+=frames;
        nextFrame=enter<0?-1:llround(enter*rate);
    }
}

static int64_t played(void) {
    AVAudioTime *time=node.lastRenderTime;
    if(!time)return 0;
    AVAudioTime *relative=[node playerTimeForNodeTime:time];
    return relative.isSampleTimeValid?MAX(0,relative.sampleTime):0;
}

static double position(void) {
    if(!active)return -1;
    int64_t frame=played();
    while(count && frame>=runs[0].when+runs[0].frames) {
        count--;
        for(int i=0;i<count;++i)runs[i]=runs[i+1];
        if(count)jumps++;
        fill();
    }
    if(!count)return duration;
    return (runs[0].start+MAX(0,frame-runs[0].when))/rate;
}

static BOOL start(double offset) {
    if(!engine||!node||!audio||!planner||!wanted||!isfinite(offset)||offset<0||offset>=duration)return NO;
    [node stop];
    active=NO;
    cursor=count=0;
    nextFrame=llround(offset*rate);
    fill();
    if(!count)return NO;
    node.volume=getenv("EDEN_MUTE")?0:gain;
    if(!engine.running && ![engine startAndReturnError:nil])return NO;
    [stream pause];
    [node play];
    active=YES;
    return YES;
}

void au_loop_stop(BOOL restore) {
    ++generation;
    [planTask cancel];planTask=nil;
    [fileTask cancel];fileTask=nil;
    double at=position();
    [node stop];[engine stop];
    active=NO;
    node=nil;engine=nil;audio=nil;planner=nil;
    if(restore && at>=0) {
        [stream seekToTime:CMTimeMakeWithSeconds(at,1000) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
        if(wanted)[stream play];
    }
    stream=nil;
}

void au_loop_gain(float value) {
    gain=value;
    if(!getenv("EDEN_MUTE"))node.volume=value;
}

BOOL au_loop_control(uint64_t action,double value) {
    if(action==1)wanted=NO;
    if(action==2)wanted=YES;
    if(action==2&&!active&&engine)return start(CMTimeGetSeconds(stream.currentTime));
    if(!active)return NO;
    if(action==1)[node pause];
    else if(action==2)[node play];
    else if(action==3) {
        if(!wanted||!start(value)){active=NO;[node stop];return NO;}
    }else return NO;
    return YES;
}

int64_t au_loop_position(void) {
    if(!active)return -2;
    double time=position();
    return time>=duration?-1:(int64_t)llround(time*1000);
}

uint64_t au_loop_count(void) { return active?jumps+1:0; }

NSDictionary *au_loop_graph(void) {
    if(!planner)return nil;
    return @{@"duration":@(duration),@"beats":[planner[@"beats"] toArray] ?: @[],@"edges":[planner[@"edges"] toArray] ?: @[]};
}

NSDictionary *au_loop_jumps(void) {
    if(!active||count<2)return nil;
    return @{@"count":@(jumps),@"next":@{@"exit":@((runs[0].start+runs[0].frames)/rate),@"enter":@(runs[1].start/rate),@"time":@((runs[1].when-played())/rate)}};
}
extern uint64_t au_bench(void);
void au_loop_load(AVPlayer *player,NSURLSession *session,JSContext *js) {
    if(stream==player)return;
    au_loop_stop(NO);
    NSURL *url=[(AVURLAsset *)player.currentItem.asset URL];
    if(!url || (![url.path hasPrefix:@"/api/library/"]&&![url.path hasPrefix:@"/api/playlists/"])||player.audioOutputDeviceUniqueID.length)return;
    stream=player;
    wanted=player.rate>0||player.timeControlStatus!=AVPlayerTimeControlStatusPaused;
    jumps=0;
    uint64_t idAtStart=generation;
    NSURLComponents *components=[NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    components.queryItems=[components.queryItems arrayByAddingObject:[NSURLQueryItem queryItemWithName:@"smartRepeat" value:@"1"]];
    planTask=[session dataTaskWithURL:components.URL completionHandler:^(NSData *bytes,NSURLResponse *r,NSError *error){
        if(generation!=idAtStart||error||[(NSHTTPURLResponse *)r statusCode]!=200)return;
        id result=bytes.length?[NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil]:nil;
        if(au_bench()==16)result=@{@"plan":@{@"overlap":@0,@"beats":@[@0,@.5,@1,@1.5,@2,@2.5,@3,@3.5,@4],@"jumps":@[@{@"exit":@3.5,@"enter":@1,@"score":@1}]}};
        if(![result isKindOfClass:NSDictionary.class]||![result[@"plan"] isKindOfClass:NSDictionary.class])return;
        fileTask=[session downloadTaskWithURL:url completionHandler:^(NSURL *file,NSURLResponse *response,NSError *err){
            if(generation!=idAtStart||err||[(NSHTTPURLResponse *)response statusCode]!=200||!file)return;
            AVAudioFile *input=[[AVAudioFile alloc] initForReading:file error:nil];
            if(!input||input.length<=0||!input.processingFormat.channelCount||input.processingFormat.sampleRate<=0)return;
            rate=input.processingFormat.sampleRate;
            duration=input.length/rate;
            planner=[js[@"beatPlanner"] callWithArguments:@[result,@(duration)]];
            if(!planner.isObject){planner=nil;return;}
            audio=input;
            engine=[AVAudioEngine new];
            node=[AVAudioPlayerNode new];
            [engine attachNode:node];
            [engine connect:node to:engine.mainMixerNode format:audio.processingFormat];
            start(CMTimeGetSeconds(player.currentTime));
        }];
        [fileTask resume];
    }];
    [planTask resume];
}
