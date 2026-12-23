#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>

// AVPlayer routes by UID. A zero-length choice follows macOS's default output.
static NSString *property(AudioDeviceID device, AudioObjectPropertySelector selector) {
    AudioObjectPropertyAddress addr={selector,kAudioObjectPropertyScopeGlobal,kAudioObjectPropertyElementMain};
    CFStringRef value=NULL;
    UInt32 bytes=sizeof(value);
    if(AudioObjectGetPropertyData(device,&addr,0,NULL,&bytes,&value)!=noErr)return nil;
    return CFBridgingRelease(value);
}

NSArray *au_speakers(void) {
    AudioObjectPropertyAddress addr={kAudioHardwarePropertyDevices,kAudioObjectPropertyScopeGlobal,kAudioObjectPropertyElementMain};
    UInt32 bytes=0;
    if(AudioObjectGetPropertyDataSize(kAudioObjectSystemObject,&addr,0,NULL,&bytes)!=noErr)return @[];
    NSMutableData *buffer=[NSMutableData dataWithLength:bytes];
    if(AudioObjectGetPropertyData(kAudioObjectSystemObject,&addr,0,NULL,&bytes,buffer.mutableBytes)!=noErr)return @[];
    AudioDeviceID *list=buffer.mutableBytes;
    AudioDeviceID primary=0;
    UInt32 n=sizeof(primary);
    addr.mSelector=kAudioHardwarePropertyDefaultOutputDevice;
    AudioObjectGetPropertyData(kAudioObjectSystemObject,&addr,0,NULL,&n,&primary);
    NSMutableArray *items=[NSMutableArray arrayWithObject:@{@"name":@"System default",@"detail":property(primary,kAudioObjectPropertyName) ?: @"",@"key":@"default"}];
    for(UInt32 i=0;i<bytes/sizeof(AudioDeviceID);++i){
        AudioDeviceID device=list[i];
        AudioObjectPropertyAddress streams={kAudioDevicePropertyStreams,kAudioDevicePropertyScopeOutput,kAudioObjectPropertyElementMain};
        if(AudioObjectGetPropertyDataSize(device,&streams,0,NULL,&n)!=noErr||n==0)continue;
        NSString *uid=property(device,kAudioDevicePropertyDeviceUID);
        NSString *label=property(device,kAudioObjectPropertyName);
        if(!uid.length||!label.length)continue;
        NSString *icon=[label.lowercaseString containsString:@"headphone"]||[label.lowercaseString containsString:@"airpods"]?@"headphones":@"speaker.wave.2";
        [items addObject:@{@"name":label,@"key":uid,@"icon":icon}];
    }
    return items;
}
