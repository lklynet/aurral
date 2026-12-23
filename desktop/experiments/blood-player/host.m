#import <AppKit/AppKit.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <AVFoundation/AVFoundation.h>

// The macOS SDK links libarchive but ships no public C headers for it. Read
// selected JSON entries in memory. Never extract paths from an import to disk.
struct archive;
struct archive_entry;
extern struct archive *archive_read_new(void);
extern int archive_read_support_format_zip(struct archive *);
extern int archive_read_open_filename(struct archive *, const char *, size_t);
extern int archive_read_next_header(struct archive *, struct archive_entry **);
extern const char *archive_entry_pathname(struct archive_entry *);
extern ssize_t archive_read_data(struct archive *, void *, size_t);
extern int archive_read_free(struct archive *);

static NSArray *historyFiles(void) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = YES;
    panel.message = @"Select Spotify or YouTube Music history files (.zip or .json).";
    if ([panel runModal] != NSModalResponseOK) return nil;
    NSMutableArray *files = [NSMutableArray array];
    NSUInteger remaining = 512 * 1024 * 1024;
    for (NSURL *url in panel.URLs) {
        if ([url.pathExtension.lowercaseString isEqualToString:@"json"]) {
            NSNumber *size = nil;
            if (![url getResourceValue:&size forKey:NSURLFileSizeKey error:nil] || size.unsignedLongLongValue > remaining) return @[];
            remaining -= size.unsignedLongLongValue;
            NSString *text = [NSString stringWithContentsOfURL:url encoding:NSUTF8StringEncoding error:nil];
            if (!text) return @[];
            [files addObject:@{@"name":url.lastPathComponent,@"body":text}];
            continue;
        }
        if (![url.pathExtension.lowercaseString isEqualToString:@"zip"]) continue;
        struct archive *a = archive_read_new();
        archive_read_support_format_zip(a);
        int status = archive_read_open_filename(a, url.fileSystemRepresentation, 65536);
        struct archive_entry *entry;
        while (status==0 && (status=archive_read_next_header(a,&entry))==0) {
            const char *name = archive_entry_pathname(entry);
            if (!name || ![[@(name) pathExtension].lowercaseString isEqualToString:@"json"]) continue;
            NSMutableData *bytes = [NSMutableData data];
            unsigned char buf[65536];
            ssize_t n;
            while ((n=archive_read_data(a,buf,sizeof(buf)))>0) {
                if (n>remaining) {status=-1;break;}
                remaining -= n;
                [bytes appendBytes:buf length:n];
            }
            NSString *text = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
            if (n<0 || !text || status) {status=-1;break;}
            [files addObject:@{@"name":@(name),@"body":text}];
        }
        archive_read_free(a);
        if (status!=1) return @[];
    }
    return files;
}

// The benchmark runner only supplies a disposable Eden session on loopback.
static NSString *origin, *token;
static BOOL ownsToken;
static NSURLSession *session;
static NSURLSessionDataTask *pageTask;
static uint64_t generation;
static NSData *response;
static NSMutableDictionary<NSNumber *, id> *images;
extern void au_loop_load(AVPlayer *,NSURLSession *,JSContext *);
extern void au_loop_stop(BOOL);
extern BOOL au_loop_control(uint64_t,double);
extern int64_t au_loop_position(void);
extern void au_loop_gain(float);
static BOOL smart;
static AVQueuePlayer *player;
static AVPlayerItem *upcoming;
static BOOL ended;
static id observer;
static float volume = 0.7, gain = 1.0;
static BOOL leveling = YES;
static NSURLSessionDataTask *measurement;

static void applyVolume(void) {
    float level=volume*(leveling?gain:1);
    player.volume=level;
    au_loop_gain(level);
}

static void levelTrack(void) {
    [measurement cancel];
    measurement = nil;
    gain = 1.0;
    applyVolume();
    if (!leveling || !player) return;
    NSURL *url = [(AVURLAsset *)player.currentItem.asset URL];
    if (![url.path hasPrefix:@"/api/library/"] && ![url.path hasPrefix:@"/api/playlists/"]) return;
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"HEAD";
    AVPlayer *current = player;
    measurement = [session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        if (player != current || error) return;
        NSString *header = [(NSHTTPURLResponse *)response valueForHTTPHeaderField:@"X-Aurral-Loudness"];
        double lufs;
        if (header && [[NSScanner scannerWithString:header] scanDouble:&lufs] && isfinite(lufs)) {
            gain = fmin(1.0, pow(10.0, (-14.0 - lufs) / 20.0));
            applyVolume();
        }
    }];
    [measurement resume];
}

static NSDictionary *secureFields(NSString *title, NSArray *fields, NSString *submit) {
    NSAlert *dialog = [NSAlert new];
    dialog.messageText = title;
    [dialog addButtonWithTitle:submit];
    [dialog addButtonWithTitle:@"Cancel"];
    NSView *view = [[NSView alloc] initWithFrame:NSMakeRect(0,0,340,56*fields.count)];
    NSMutableArray *inputs = [NSMutableArray array];
    for (NSDictionary *field in fields) {
        CGFloat y = view.frame.size.height - 56*(inputs.count+1);
        NSTextField *label = [NSTextField labelWithString:field[@"label"]];
        label.frame = NSMakeRect(0,y+30,340,20);
        [view addSubview:label];
        BOOL reveal = [field[@"readonly"] boolValue];
        NSTextField *input = reveal ? [NSTextField new] : [NSSecureTextField new];
        input.frame = NSMakeRect(0,y+3,340,25);
        input.stringValue = field[@"value"] ?: @"";
        input.editable = !reveal;
        input.selectable = YES;
        input.accessibilityLabel = field[@"label"];
        [view addSubview:input];
        [inputs addObject:input];
    }
    dialog.accessoryView = view;
    dialog.window.initialFirstResponder = inputs.firstObject;
    if ([dialog runModal] != NSAlertFirstButtonReturn) return nil;
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    for (NSUInteger i=0;i<fields.count;i++) {
        NSTextField *input = inputs[i];
        result[fields[i][@"name"]] = input.stringValue;
        input.stringValue = @"";
    }
    return result;
}

static NSMutableURLRequest *request(NSString *path) {
    NSURL *url = [NSURL URLWithString:[origin stringByAppendingString:path]];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    [req setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
    return req;
}

static JSContext *pages;
static NSFileHandle *bridge;
static JSValue *authCompletion;
static NSInteger authRevision;

void au_send_bridge(NSDictionary *message) {
    if (!bridge) return;
    NSMutableData *line=[[NSJSONSerialization dataWithJSONObject:message options:0 error:nil] mutableCopy];
    [line appendBytes:"\n" length:1];
    if (line) [bridge writeData:line error:nil];
}

void au_cancel_authorization(void) {
    if (!authCompletion) return;
    au_send_bridge(@{@"type":@"cancel"});
    JSValue *resolve=authCompletion;
    authCompletion=nil;
    [resolve callWithArguments:@[@{@"error":@"cancelled"}]];
}

static void beginBridge(void) {
    if (!getenv("EDEN_BRIDGE") || bridge) return;
    bridge=[[NSFileHandle alloc] initWithFileDescriptor:3 closeOnDealloc:YES];
    NSMutableData *pending=[NSMutableData data];
    bridge.readabilityHandler=^(NSFileHandle *source) {
        NSData *bytes=source.availableData;
        if (!bytes.length) {
            source.readabilityHandler=nil;
            dispatch_async(dispatch_get_main_queue(),^{
                bridge=nil;
                au_cancel_authorization();
            });
            return;
        }
        dispatch_async(dispatch_get_main_queue(),^{
            [pending appendData:bytes];
            if (pending.length>65536) { [pending setLength:0];return; }
            const uint8_t *b=pending.bytes;
            for(NSUInteger i=0;i<pending.length;i++){
                if(b[i]!=10)continue;
                NSData *packet=[pending subdataWithRange:NSMakeRange(0,i)];
                [pending replaceBytesInRange:NSMakeRange(0,i+1) withBytes:NULL length:0];
                b=pending.bytes;
                i=NSUIntegerMax;
                id reply=[NSJSONSerialization JSONObjectWithData:packet options:0 error:nil];
                if (![reply isKindOfClass:NSDictionary.class] || [reply[@"id"] integerValue]!=authRevision || !authCompletion) continue;
                JSValue *resolve=authCompletion;
                authCompletion=nil;
                [NSApp activateIgnoringOtherApps:YES];
                [resolve callWithArguments:@[reply]];
            }
        });
    };
}
static NSData *extra;
static NSURLSessionWebSocketTask *events;
static NSString *writer;
static JSValue *devices;
static NSString *speaker;
static NSMutableArray<NSData *> *deviceInbox;
static NSTimer *deviceTick;
extern NSArray *au_speakers(void);
uint64_t au_bench(void);

static void listSpeakers(void) {
    NSArray *all=au_speakers();
    NSString *label=nil;
    NSMutableArray *items=[NSMutableArray array];
    for(NSDictionary *item in all){
        NSMutableDictionary *row=[item mutableCopy];
        NSString *key=item[@"key"];
        if([key isEqual:speaker]){
            label=item[@"name"];
            row[@"selected"]=@YES;
        }
        [items addObject:row];
    }
    if(!label && items.count) {
        speaker=nil;
        player.audioOutputDeviceUniqueID=nil;
        items[0][@"selected"]=@YES;
    }
    [devices invokeMethod:@"outputs" withArguments:@[items,label ?: @""]];
}

uint64_t au_device_size(void) { return deviceInbox.firstObject.length; }

uint64_t au_device_read(uint8_t *out,size_t cap) {
    NSData *data=deviceInbox.firstObject;
    if(!data)return 0;
    [deviceInbox removeObjectAtIndex:0];
    if(data.length<=cap)memcpy(out,data.bytes,data.length);
    return data.length;
}

void au_device_send(const uint8_t *bytes,size_t n) {
    NSString *command=[[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    if(command)[devices invokeMethod:@"command" withArguments:@[command]];
}

void au_notify(NSString *message) {
    if(message.length&&deviceInbox.count<256)[deviceInbox addObject:[message dataUsingEncoding:NSUTF8StringEncoding]];
}
extern void au_screen_restore(void);

static void setupDevices(void) {
    deviceInbox=[NSMutableArray array];
    au_screen_restore();
    pages[@"socketSend"]=^(NSString *message){
        if(!events)return;
        [events sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:message] completionHandler:^(NSError *error){}];
    };
    pages[@"deviceEmit"]=^(NSString *message){
        au_notify(message);
    };
    pages[@"deviceRefresh"]=^{ listSpeakers(); };
    pages[@"routeAudio"]=^(NSString *key){
        if([key isEqual:@"default"])speaker=nil;
        else for(NSDictionary *item in au_speakers())if([item[@"key"] isEqual:key])speaker=[key copy];
        if(smart)au_loop_stop(YES);
        player.audioOutputDeviceUniqueID=speaker;
        if(smart&&!speaker)au_loop_load(player,session,pages);
        listSpeakers();
    };
    devices=[pages evaluateScript:@"AurralDevices.create({writer:writerId,desktop:true,send:msg=>socketSend(JSON.stringify(msg)),emit:deviceEmit,"
      "speaker:routeAudio, refresh:deviceRefresh, request:(path,body)=>new Promise((resolve,reject)=>transport(path,'POST',JSON.stringify(body),"
      "r=>r.status===200?resolve(r.data):reject(Error('Could not load tracks.'))))})"];
    if(au_bench()!=0&&au_bench()!=15)return;
    listSpeakers();
    deviceTick=[NSTimer scheduledTimerWithTimeInterval:.2 repeats:YES block:^(NSTimer *timer) {
        [devices invokeMethod:@"tick" withArguments:@[]];
    }];
}
extern NSDictionary *au_desktop_settings(void);
extern NSString *au_desktop_change(NSString *key,BOOL value);
extern void au_art_ready(uint64_t album);
extern NSDictionary *au_credentials(void);
extern BOOL au_submitted(void);
static BOOL queueChanged;
static void startEvents(void);

static void readEvent(NSURLSessionWebSocketTask *socket) {
    [socket receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *message, NSError *error) {
        if (events!=socket) return;
        if (error) {
            events=nil;
            [devices invokeMethod:@"disconnected" withArguments:@[]];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC),dispatch_get_main_queue(),^{
                if (!events) { startEvents(); queueChanged=YES; }
            });
            return;
        }
        NSData *data=message.data ?: [message.string dataUsingEncoding:NSUTF8StringEncoding];
        id event=data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        if ([event isKindOfClass:NSDictionary.class] && [event[@"type"] isEqual:@"play_queue_changed"]
            && ![event[@"changedBy"] isEqual:writer]) queueChanged=YES;
        if([event isKindOfClass:NSDictionary.class] && [event[@"channel"] isEqual:@"player-connect"])
            [devices invokeMethod:@"receive" withArguments:@[event]];
        readEvent(socket);
    }];
}

static void startEvents(void) {
    [events cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    events=nil;
    [devices invokeMethod:@"disconnected" withArguments:@[]];
    if (!token.length || (au_bench()!=0 && au_bench()!=15)) return;
    NSURLComponents *url=[NSURLComponents componentsWithString:origin];
    url.scheme=@"ws";
    url.path=@"/ws";
    url.queryItems=@[[NSURLQueryItem queryItemWithName:@"token" value:token]];
    events=[session webSocketTaskWithURL:url.URL];
    [events resume];
    NSString *subscribe=@"{\"type\":\"subscribe\",\"channels\":[\"play-queue\",\"player-connect\"]}";
    [events sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:subscribe] completionHandler:^(NSError *error){}];
    [devices invokeMethod:@"connected" withArguments:@[]];
    readEvent(events);
}

uint64_t au_changes(void) {
    BOOL changed=queueChanged;
    queueChanged=NO;
    return changed+(au_submitted()?2:0);
}

uint64_t au_reduced(void) { return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion; }

static uint64_t sampleArtwork(const uint8_t *bytes, size_t n, NSString *kind) {
    NSMutableArray *pixels = [NSMutableArray arrayWithCapacity:n/19];
    for (size_t i=0; i+3<n; i+=4*19)
        for (size_t j=0; j<4; ++j) [pixels addObject:@(bytes[i+j])];
    return (uint64_t)[[pages[kind] callWithArguments:@[pixels]] toDouble];
}

uint64_t au_accent(const uint8_t *bytes, size_t n) { return sampleArtwork(bytes,n,@"artworkAccent"); }
uint64_t au_wash(const uint8_t *bytes, size_t n) { return sampleArtwork(bytes,n,@"artworkWash"); }
uint64_t au_glow(const uint8_t *bytes, size_t n) { return sampleArtwork(bytes,n,@"artworkGlow"); }

static NSURLSessionDataTask *pageRequest(const uint8_t *bytes, size_t n, void (^done)(NSData *));
void au_aux(const uint8_t *bytes, size_t n) {
    extra = nil;
    [pageRequest(bytes,n,^(NSData *data) { extra = data; }) resume];
}

void au_setup(void) {
    if (!session) {
        origin = [NSString stringWithFormat:@"http://127.0.0.1:%d/api", atoi(getenv("EDEN_PORT") ?: "0")];
        token = @(getenv("EDEN_TOKEN") ?: "");
        NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        config.timeoutIntervalForRequest = 10;
        session = [NSURLSession sessionWithConfiguration:config delegate:nil delegateQueue:NSOperationQueue.mainQueue];
        images = [NSMutableDictionary dictionary];
        pages = [JSContext new];
        NSString *folder = [NSBundle.mainBundle.executablePath stringByDeletingLastPathComponent];
        for (NSString *file in @[@"api.js", @"client.js", @"devices.js", @"desktop.js", @"welcome.js", @"entry.js", @"queue.js", @"sections.js", @"plugins.js", @"system.js", @"downloads.js", @"folders.js", @"admin.js", @"appearance.js", @"profile.js", @"preferences.js"]) {
            NSString *script = [NSString stringWithContentsOfFile:[folder stringByAppendingPathComponent:file]
                encoding:NSUTF8StringEncoding error:NULL];
            if (script) [pages evaluateScript:script];
        }
        NSString *colors = [NSString stringWithContentsOfFile:[folder stringByAppendingPathComponent:@"assets/colors.js"]
            encoding:NSUTF8StringEncoding error:NULL];
        if (colors) [pages evaluateScript:colors];

    }
    pages[@"transport"] = ^(NSString *path, NSString *method, NSString *body, JSValue *done) {
        NSMutableURLRequest *req = request(path);
        req.HTTPMethod = method;
        if (body.length) {
            [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
            req.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
        }
        [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *r, NSError *error) {
            id value = data.length ? [NSJSONSerialization JSONObjectWithData:data options:NSJSONReadingFragmentsAllowed error:nil] : nil;
            [done callWithArguments:@[@{@"status": @([(NSHTTPURLResponse *)r statusCode]), @"data": value ?: NSNull.null}]];
        }] resume];
    };
    leveling = ![NSUserDefaults.standardUserDefaults boolForKey:@"AurralEdenLevelingOff"];
    pages[@"setLeveling"] = ^(BOOL enabled) {
        [NSUserDefaults.standardUserDefaults setBool:!enabled forKey:@"AurralEdenLevelingOff"];
        leveling = enabled;
        levelTrack();
    };
    beginBridge();
    pages[@"authorize"]=^(NSString *provider, NSString *hubOrigin, JSValue *resolve){
        if (!bridge) { [resolve callWithArguments:@[@{@"error":@"unavailable"}]];return; }
        authCompletion=resolve;
        authRevision++;
        au_send_bridge(@{@"type":@"authorize",@"provider":provider,@"hubOrigin":hubOrigin ?: @"",@"id":@(authRevision)});
    };
    pages[@"accountStep"]=^(NSString *op,NSString *hubOrigin,NSDictionary *fields,JSValue *resolve){
        if (!bridge) { [resolve callWithArguments:@[@{@"error":@"unavailable"}]]; return; }
        authCompletion=resolve;
        authRevision++;
        au_send_bridge(@{@"type":@"account",@"op":op,@"hubOrigin":hubOrigin,@"fields":fields,@"id":@(authRevision)});
    };
    pages[@"desktopSettings"]=^id {return au_desktop_settings();};
    pages[@"changeDesktop"]=^id (NSString *key,BOOL value) {return au_desktop_change(key,value);};
    pages[@"entryValues"]=^id { return au_credentials(); };
    pages[@"forgetSession"]=^{
        if (!token.length) return;
        token=@"";
        startEvents();
    };
    pages[@"serverId"]=origin;
    pages[@"writerId"]=writer=[@"Mac " stringByAppendingString:[[NSUUID.UUID.UUIDString substringToIndex:8] lowercaseString]];
    pages[@"lightMode"] = ^BOOL { return [[NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqualToString:NSAppearanceNameAqua]; };
    pages[@"getAutoplay"]=^BOOL { return ![NSUserDefaults.standardUserDefaults boolForKey:@"AurralEdenAutoplayOff"]; };
    pages[@"setAutoplay"]=^(BOOL value){if(!getenv("EDEN_BENCH"))[NSUserDefaults.standardUserDefaults setBool:!value forKey:@"AurralEdenAutoplayOff"];};
    pages[@"getLeveling"] = ^BOOL { return leveling; };
    pages[@"transferFile"] = ^(NSString *path,NSString *name,JSValue *done) {
        NSMutableURLRequest *req=request(path);
        req.timeoutInterval=120;
        if (!name.length) {
            NSOpenPanel *panel = [NSOpenPanel openPanel];
            panel.message=@"Restore a backup. This replaces server data and restarts Aurral.";
            if (![path isEqualToString:@"/backup/restore"] || [panel runModal]!=NSModalResponseOK) {
                [done callWithArguments:@[@(-1)]];
                return;
            }
            req.HTTPMethod=@"POST";
            [req setValue:@"application/zip" forHTTPHeaderField:@"Content-Type"];
            [[session uploadTaskWithRequest:req fromFile:panel.URL completionHandler:^(NSData *data,NSURLResponse *reply,NSError *error){
                [done callWithArguments:@[@([(NSHTTPURLResponse *)reply statusCode])]];
            }] resume];
            return;
        }
        [[session downloadTaskWithRequest:req completionHandler:^(NSURL *url,NSURLResponse *r,NSError *error){
            NSInteger status=[(NSHTTPURLResponse *)r statusCode];
            if (status==200 && url) {
                NSSavePanel *panel=[NSSavePanel savePanel];
                panel.nameFieldStringValue=name.lastPathComponent;
                if ([panel runModal]!=NSModalResponseOK) status=-1;
                else {
                    NSData *data=[NSData dataWithContentsOfURL:url options:NSDataReadingMappedIfSafe error:nil];
                    if (![data writeToURL:panel.URL options:NSDataWritingAtomic error:nil])status=0;
                }
            } else if(error) status=0;
            [done callWithArguments:@[@(status)]];
        }] resume];
    };
    pages[@"historyFiles"] = ^id { return historyFiles() ?: (id)NSNull.null; };
    pages[@"secureFields"] = ^id(NSString *title, NSArray *fields, NSString *submit) {
        return secureFields(title, fields, submit) ?: (id)NSNull.null;
    };
    pages[@"putText"] = ^(NSString *text) {
        [NSPasteboard.generalPasteboard clearContents];
        [NSPasteboard.generalPasteboard setString:text forType:NSPasteboardTypeString];
    };
    pages[@"openURL"] = ^(NSString *text) {
        NSURL *url = [NSURL URLWithString:text];
        if ([url.scheme isEqualToString:@"https"]) [NSWorkspace.sharedWorkspace openURL:url];
    };
    pages[@"replaceSession"] = ^(NSString *value) { token = [value copy]; ownsToken=YES; startEvents(); };
    setupDevices();
    startEvents();
    [pages evaluateScript:@"globalThis.dispatch = AurralClient.create((path,method,body) => new Promise(resolve => transport(path,method,body ? JSON.stringify(body) : '', resolve)), "
        "{desktop:true, desktopSettings,changeDesktop, account:(op,origin,fields)=>new Promise(resolve=>accountStep(op,origin,fields,resolve)), credentials:entryValues,forget:forgetSession,authorize:(provider,origin)=>new Promise(resolve=>authorize(provider,origin||'',resolve)),writer:writerId,server:serverId, transfer:(path,name)=>new Promise(done=>transferFile(path,name,done)), get light(){return lightMode()}, async importHistory(){ const files=historyFiles(); return files && AurralShared.readImportedHistory(files.map(f=>({name:f.name,text:async()=>f.body}))) }, "
        "secure:secureFields, copy:putText, open:openURL, replaceSession, get autoplay(){return getAutoplay()},set autoplay(v){setAutoplay(v)},get leveling(){return getLeveling()},set leveling(enabled){setLeveling(enabled)}})"];
}

static NSData *reply;
void au_dispatch(const uint8_t *bytes, size_t n) {
    reply = nil;
    NSString *cmd = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    JSValue *pending = [pages[@"dispatch"] callWithArguments:@[cmd]];
    if (!pending.isObject) { reply = [@"error" dataUsingEncoding:NSUTF8StringEncoding]; return; }
    [pending invokeMethod:@"then" withArguments:@[^(NSString *text) {
        reply = [text dataUsingEncoding:NSUTF8StringEncoding];
    }]];
}

uint64_t au_answered(void) { return reply.length; }

uint64_t au_reply(uint8_t *out, size_t cap) {
    size_t n = reply.length;
    if (!n) return 0;
    if (n <= cap) memcpy(out, reply.bytes, n);
    reply = nil;
    return n;
}

void au_open_link(const uint8_t *bytes, size_t n) {
    NSString *s = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSURL *url = [NSURL URLWithString:s];
    if ([url.scheme isEqualToString:@"https"]) [NSWorkspace.sharedWorkspace openURL:url];
}

void au_load(const uint8_t *bytes, size_t n) {
    uint64_t revision = ++generation;
    [pageTask cancel];
    response = nil;
    pageTask = pageRequest(bytes,n,^(NSData *data) {
        if (revision == generation) response = data;
    });
    [pageTask resume];
}

static NSURLSessionDataTask *pageRequest(const uint8_t *bytes, size_t n, void (^done)(NSData *)) {
    NSString *q = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSArray *args = [q componentsSeparatedByString:@"\t"];
    JSValue *target = [pages[@"AurralPages"] invokeMethod:@"request" withArguments:@[args]];
    if (target.isNull) { done([@"0\tlist" dataUsingEncoding:NSUTF8StringEncoding]); return nil; }
    NSString *path = target.isObject ? target[@"path"].toString : target.toString;
    if (![path hasPrefix:@"/"]) { done([@"error" dataUsingEncoding:NSUTF8StringEncoding]); return nil; }
    NSMutableURLRequest *req = request(path);
    if (target.isObject) {
        req.HTTPMethod = @"POST";
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        req.HTTPBody = [NSJSONSerialization dataWithJSONObject:target[@"body"].toDictionary options:0 error:nil];
    }
    return [session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
        id json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        JSValue *rows = nil;
        if (json && [(NSHTTPURLResponse *)r statusCode] == 200) {
            rows = [pages[@"AurralPages"] invokeMethod:@"present" withArguments:@[args, json]];
        }
        done([(rows.isString ? rows.toString : @"error") dataUsingEncoding:NSUTF8StringEncoding]);
    }];
}

uint64_t au_read(uint8_t *out, size_t cap) {
    if (!response) return 0;
    size_t n = response.length;
    if (n <= cap) memcpy(out, response.bytes, n);
    response = nil;
    return n;
}

uint64_t au_cover(uint64_t album, uint64_t side, uint8_t *out, size_t cap) {
    if (side != 80 && side != 288) return 2;
    NSNumber *key = @(album * 2 + (side == 288));
    if (!album || cap < side * side * 4) return 2;
    id cached = images[key];
    if (cached == NSNull.null) return 0;
    if (cached) {
        if (![cached length]) return 2;
        memcpy(out, [cached bytes], side * side * 4);
        return 1;
    }
    if (images.count >= 200) [images removeObjectForKey:images.allKeys.firstObject];
    images[key] = NSNull.null;
    NSString *path = [[pages[@"AurralPages"] invokeMethod:@"art" withArguments:@[@(album)]] toString];
    [[session dataTaskWithRequest:request(path) completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
        NSBitmapImageRep *bitmap = data ? [NSBitmapImageRep imageRepWithData:data] : nil;
        CGImageRef image = bitmap.CGImage;
        if (!image) { images[key] = NSData.data; return; }
        NSMutableData *rgba = [NSMutableData dataWithLength:side * side * 4];
        CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
        CGContextRef ctx = CGBitmapContextCreate(rgba.mutableBytes,side,side,8,side*4,cs,(CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        CGFloat width = CGImageGetWidth(image), height = CGImageGetHeight(image);
        CGFloat scale = side / MIN(width, height);
        width *= scale;
        height *= scale;
        CGContextDrawImage(ctx, CGRectMake((side-width)/2, (side-height)/2, width, height), image);
        CGContextRelease(ctx);
        CGColorSpaceRelease(cs);
        images[key] = rgba;
        au_art_ready(album);
    }] resume];
    return 0;
}

NSImage *au_cached_art(uint64_t album) {
    for (NSNumber *large in @[@1,@0]) {
        id pixels=images[@(album*2+large.unsignedLongLongValue)];
        NSUInteger side=large.boolValue?288:80;
        if(![pixels isKindOfClass:NSData.class] || [pixels length]!=side*side*4)continue;
        NSBitmapImageRep *rep=[[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:side pixelsHigh:side
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:side*4 bitsPerPixel:32];
        if(!rep)return nil;
        memcpy(rep.bitmapData,[pixels bytes],side*side*4);
        NSImage *result=[[NSImage alloc]initWithSize:NSMakeSize(side,side)];
        [result addRepresentation:rep];
        return result;
    }
    return nil;
}

void au_copy(const uint8_t *bytes, size_t n) {
    NSString *text = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    [NSPasteboard.generalPasteboard clearContents];
    [NSPasteboard.generalPasteboard setString:text forType:NSPasteboardTypeString];
}

static NSURL *streamURL(NSString *path) {
    if(!path.length||!token.length)return nil;
    JSValue *valid=[pages[@"AurralDevices"] invokeMethod:@"mediaPath" withArguments:@[path]];
    if(!valid.isString)return nil;
    NSString *base=[valid toString];
    return [NSURL URLWithString:[NSString stringWithFormat:@"%@%@%@token=%@",origin,base,[base containsString:@"?"]?@"&":@"?",token]];
}

void au_audio_options(const uint8_t *bytes,size_t n) {
    NSString *args=[[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSArray *fields=[args componentsSeparatedByString:@"\t"];
    if(fields.count<2)return;
    smart=[fields[0] isEqual:@"true"];
    if(smart)au_loop_load(player,session,pages);
    else au_loop_stop(YES);
    if(upcoming && player.currentItem!=upcoming)[player removeItem:upcoming];
    upcoming=nil;
    NSURL *url=streamURL(fields[1]);
    if(!url||!player||smart||!player.currentItem)return;
    AVPlayerItem *item=[AVPlayerItem playerItemWithURL:url];
    if([player canInsertItem:item afterItem:player.currentItem]){
        [player insertItem:item afterItem:player.currentItem];
        upcoming=item;
    }
}

void au_play(const uint8_t *bytes, size_t n, uint64_t elapsed, double level) {
    if (observer) [NSNotificationCenter.defaultCenter removeObserver:observer];
    au_loop_stop(NO);
    ended=NO;
    NSString *path=[[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSURL *url=streamURL(path);
    BOOL promoted=upcoming&&upcoming==player.currentItem&&!elapsed&&[[(AVURLAsset *)upcoming.asset URL] isEqual:url];
    upcoming=nil;
    if(!promoted){
        [player pause];
        [player removeAllItems];
        if(!url){player=nil;return;}
        player=[AVQueuePlayer queuePlayerWithItems:@[[AVPlayerItem playerItemWithURL:url]]];
        player.audioOutputDeviceUniqueID=speaker;
        if(elapsed)[player seekToTime:CMTimeMake(elapsed,1000)];
        player.muted=getenv("EDEN_MUTE")!=NULL;
    }
    volume=level;
    levelTrack();
    observer = [NSNotificationCenter.defaultCenter addObserverForName:AVPlayerItemDidPlayToEndTimeNotification
        object:player.currentItem queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { ended = YES; }];
    [player play];
    if(smart)au_loop_load(player,session,pages);
}

void au_control(uint64_t action, double value) {
    if(au_loop_control(action,value))return;
    switch (action) {
        case 1: [player pause]; break;
        case 2: [player play]; break;
        case 3: [player seekToTime:CMTimeMakeWithSeconds(value, 1000)]; break;
        case 4: volume = value; applyVolume(); break;
        case 5:
            au_loop_stop(NO);
            upcoming=nil;
            [measurement cancel];
            [player pause];
            player=nil;
            if (observer) [NSNotificationCenter.defaultCenter removeObserver:observer];
            observer=nil;
            break;
    }
}

int64_t au_position(void) {
    int64_t loop=au_loop_position();
    if(loop!=-2)return loop;
    if (ended) return -1;
    if (!player || player.currentItem.status == AVPlayerItemStatusFailed) return -2;
    double seconds = CMTimeGetSeconds(player.currentTime);
    return isfinite(seconds) ? (int64_t)(seconds * 1000) : 0;
}

uint64_t au_bench(void) {
    if (!getenv("EDEN_BENCH")) return 0;
    if (getenv("EDEN_CASE")) return strtoul(getenv("EDEN_CASE"),NULL,10);
    if (getenv("EDEN_SSO")) return 12;
    if (getenv("EDEN_SIGN_IN")) return 11;
    if (getenv("EDEN_RESUME")) return 10;
    if (getenv("EDEN_PLUGINS")) return 9;
    if (getenv("EDEN_SETTINGS")) return getenv("EDEN_COMPACT") ? 8 : 7;
    if (getenv("EDEN_PANEL")) return 6;
    if (getenv("EDEN_SCREENS")) return getenv("EDEN_COMPACT") ? 5 : 4;
    if (getenv("EDEN_PLAYLIST")) return 3;
    return getenv("EDEN_COMPACT") ? 2 : 1;
}
void au_mark(uint64_t event, uint64_t value) {
    fprintf(stdout, "%llu %llu\n",event,value);
    fflush(stdout);
}

static int64_t saved;
void au_star(const uint8_t *bytes, size_t n, uint64_t liked) {
    NSString *key = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSCharacterSet *safe = [NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'():"];
    NSString *song = [key stringByAddingPercentEncodingWithAllowedCharacters:safe];
    NSMutableURLRequest *req = request(@"/library/favorites");
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:@{@"ids":@[song],@"starred":[NSNumber numberWithBool:liked != 0]} options:0 error:nil];
    saved = 0;
    [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
        saved = [(NSHTTPURLResponse *)r statusCode] == 200 ? (liked ? 1 : 2) : -1;
    }] resume];
}

int64_t au_saved(void) { return saved; }

static int64_t written;
static void waitForPlaylist(NSString *key, int delay) {
    if (delay > 3200) { written = -1; return; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [[session dataTaskWithRequest:request(@"/playlists/status") completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
            NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
            if ([[json[@"staticPlaylists"] valueForKey:@"id"] containsObject:key]) written = 1;
            else waitForPlaylist(key,delay*2);
        }] resume];
    });
}

static void waitForChange(NSDictionary *change, int delay) {
    if (delay > 3200) { written = -1; return; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [[session dataTaskWithRequest:request(change[@"path"]) completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
            id jobs = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
            if (jobs && [[pages[@"AurralPages"] invokeMethod:@"confirmed" withArguments:@[change, jobs]] toBool]) written = 1;
            else waitForChange(change, delay * 2);
        }] resume];
    });
}

void au_write(const uint8_t *bytes, size_t n) {
    NSString *payload = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    JSValue *action = [pages[@"AurralPages"] invokeMethod:@"write" withArguments:@[payload]];
    if (!action.isObject) { written = -1; return; }
    NSMutableURLRequest *req = request(action[@"path"].toString);
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    if (action[@"method"].isString) req.HTTPMethod = action[@"method"].toString;
    if (action[@"body"].isObject)
        req.HTTPBody = [NSJSONSerialization dataWithJSONObject:action[@"body"].toDictionary options:0 error:nil];
    if ([action[@"path"].toString hasPrefix:@"/play-events"]) {
        [[session dataTaskWithRequest:req] resume];
        return;
    }
    written = 0;
    [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *r, NSError *err) {
        if ([(NSHTTPURLResponse *)r statusCode] / 100 != 2) { written = -1; return; }
        NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        if (action[@"confirm"].isObject) waitForChange(action[@"confirm"].toDictionary,100);
        else if ([json[@"queued"] boolValue] && json[@"playlistId"]) waitForPlaylist(json[@"playlistId"],100);
        else written = 1;
    }] resume];
}

int64_t au_written(void) { return written; }

uint64_t au_restore(uint8_t *out, size_t cap) {
    if (!getenv("EDEN_QUEUE")) return 0;
    NSData *data = [NSData dataWithContentsOfFile:@(getenv("EDEN_QUEUE"))];
    if (data.length == 0 || data.length > cap) return 0;
    memcpy(out,data.bytes,data.length);
    return data.length;
}

void au_store(const uint8_t *bytes, size_t n) {
    if(n) {
        NSString *snapshot=[[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
        if(snapshot)[devices invokeMethod:@"update" withArguments:@[snapshot]];
    }
    if (!getenv("EDEN_QUEUE")) return;
    NSString *path=@(getenv("EDEN_QUEUE"));
    if (!n) { [[NSFileManager defaultManager] removeItemAtPath:path error:nil]; return; }
    [[NSData dataWithBytes:bytes length:n] writeToFile:path atomically:YES];
}

uint64_t au_sprite(const uint8_t *bytes, size_t n, uint64_t rgb, uint8_t *out, size_t cap) {
    NSString *name = [[NSString alloc] initWithBytes:bytes length:n encoding:NSUTF8StringEncoding];
    NSString *path = [NSString stringWithFormat:@"assets/%@.rgba",name];
    NSData *data = [NSData dataWithContentsOfFile:path];
    if (data.length != 16384 || cap < data.length) return 0;
    memcpy(out, data.bytes, data.length);
    if (![@[@"logo",@"smart",@"google",@"discord",@"spotify",@"youtube",@"listenbrainz",@"navidrome",@"plex",@"jellyfin"] containsObject:name]) {
        for (size_t i=0; i<data.length; i+=4) {
            out[i] = rgb >> 16;
            out[i+1] = rgb >> 8;
            out[i+2] = rgb;
        }
    }
    return 1;
}

uint64_t au_extra(uint8_t *out,size_t cap) {
    if (!extra) return 0;
    size_t n=extra.length;
    if (n<=cap) memcpy(out,extra.bytes,n);
    extra=nil;
    return n;
}

void au_end_session(void) {
    au_loop_stop(NO);
    [deviceTick invalidate];
    [events cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    events=nil;
    if (!ownsToken || !token.length) return;
    NSMutableURLRequest *req=request(@"/auth/logout");
    req.HTTPMethod=@"POST";
    req.timeoutInterval=2;
    __block BOOL finished=NO;
    [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error){
        finished=YES;
    }] resume];
    NSDate *deadline=[NSDate dateWithTimeIntervalSinceNow:2.5];
    while(!finished && deadline.timeIntervalSinceNow>0){
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    }
    token=@"";
}
