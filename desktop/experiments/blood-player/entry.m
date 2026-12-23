#import <AppKit/AppKit.h>

// Secure fields are AppKit controls so the password is never drawn as scene
// text, included in accessibility names or serialized by the Blood dispatcher.
static BOOL submitted;
@interface AurralEntry : NSView
@property(copy) NSString *mode;
@property(strong) NSMutableDictionary<NSString *,NSTextField *> *controls;
@end
@implementation AurralEntry
- (BOOL)isFlipped {return YES;}
- (void)submit:(id)sender {submitted=YES;}
- (void)build:(NSString *)mode {
    self.mode=mode;
    self.controls=[NSMutableDictionary dictionary];
    BOOL setup=[mode isEqual:@"setup"];
    BOOL folder=[mode isEqual:@"folder"];
    NSArray *fields=@{@"welcome":@[@"email",@"Email address"],@"verify":@[@"code",@"Verification code"],
        @"handle":@[@"handle",@"Handle"],@"linked":@[@"username",@"Username on this server"],
        @"folder":@[@"folder",@"Library folder"],@"browse":@[@"folder",@"Enter or choose a folder."]}[mode];
    NSArray *labels=fields ? @[fields[1]] : setup ? @[@"Username",@"Password",@"Confirm password"] : @[@"Username",@"Password"];
    NSArray *names=fields ? @[fields[0]] : @[@"username",@"password",@"confirm"];
    CGFloat height=(setup||folder||[mode isEqual:@"linked"])?44:48;
    NSTextField *prev=nil;
    for (NSUInteger i=0;i<labels.count;i++) {
        NSView *border=[[NSView alloc]initWithFrame:NSMakeRect(0,setup?(i==2?165:i*82):i*58,self.bounds.size.width,height)];
        border.wantsLayer=YES;
        border.layer.cornerRadius=8;
        border.layer.backgroundColor=[NSColor colorWithWhite:0.078 alpha:1].CGColor;
        border.layer.borderWidth=1;
        border.layer.borderColor=[NSColor colorWithWhite:0.18 alpha:1].CGColor;
        border.autoresizingMask=NSViewWidthSizable;
        NSTextField *control=i?[NSSecureTextField new]:[NSTextField new];
        control.frame=NSMakeRect(12,(height-24)/2,self.bounds.size.width-24,24);
        control.autoresizingMask=NSViewWidthSizable;
        control.bezeled=NO;
        control.drawsBackground=NO;
        CGFloat size=height==44||NSApp.mainWindow.contentView.bounds.size.width<768?16:14;
        NSFont *font=[NSFont fontWithName:@"PlusJakartaSans-Regular" size:size] ?: [NSFont systemFontOfSize:size];
        control.font=folder?[NSFont monospacedSystemFontOfSize:size weight:NSFontWeightRegular]:font;
        if (setup&&i==0) control.stringValue=@"admin";
        control.textColor=NSColor.whiteColor;
        control.placeholderAttributedString=[[NSAttributedString alloc] initWithString:labels[i]
            attributes:@{NSFontAttributeName:control.font,NSForegroundColorAttributeName:[NSColor colorWithWhite:0.54 alpha:1]}];
        control.accessibilityLabel=labels[i];
        control.focusRingType=NSFocusRingTypeNone;
        control.target=self;
        control.action=@selector(submit:);
        control.cell.sendsActionOnEndEditing=NO;
        control.cell.scrollable=YES;
        control.cell.usesSingleLineMode=YES;
        prev.nextKeyView=control;
        prev=control;
        [border addSubview:control];
        [self addSubview:border];
        self.controls[names[i]]=control;
    }
    prev.nextKeyView=self.controls[names[0]];
}
@end
static AurralEntry *entry, *saved;
uint64_t au_validation(void) {
    if (![entry.mode isEqual:@"setup"]) return 0;
    NSString *user=entry.controls[@"username"].stringValue;
    NSString *password=entry.controls[@"password"].stringValue;
    NSString *confirm=entry.controls[@"confirm"].stringValue;
    BOOL brief=password.length>0&&password.length<8;
    BOOL mismatch=confirm.length&&![password isEqual:confirm];
    NSView *last=entry.controls[@"confirm"].superview;
    if (last.frame.origin.y!=(brief?189:165)) [last setFrameOrigin:NSMakePoint(0,brief?189:165)];
    if ([user stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length && password.length>=8 && [password isEqual:confirm]) return 1;
    return brief*2+mismatch*4;
}

NSDictionary *au_credentials(void) {
    NSMutableDictionary *fields=[NSMutableDictionary dictionary];
    for (NSString *name in entry.controls) fields[name]=entry.controls[name].stringValue;
    return fields;
}

BOOL au_submitted(void) {
    BOOL pressed=submitted;
    submitted=NO;
    return pressed;
}

void au_fields(const uint8_t *bytes,size_t length) {
    NSString *layout=[[NSString alloc]initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
    NSArray<NSString *> *parts=[layout componentsSeparatedByString:@"\t"];
    if (parts.count<4 || ![entry.mode isEqual:parts[1]]) {
        if (parts.count<4 || (![parts[1] isEqual:@"folder"] && ![parts[1] isEqual:@"browse"] && ![parts[1] isEqual:@"setup"])) saved=nil;
        else if ([entry.mode isEqual:@"setup"]) saved=entry;
        [entry removeFromSuperview];
        entry=nil;
        submitted=NO;
    }
    if (parts.count<4) return;
    NSWindow *window=NSApp.mainWindow ?: NSApp.keyWindow;
    if (!window)for(NSWindow *candidate in NSApp.windows)if(candidate.isVisible&&candidate.canBecomeMainWindow){window=candidate;break;}
    NSView *content=window.contentView;
    if(!content)return;
    NSString *mode=parts[1];
    BOOL folder=[mode isEqual:@"folder"];
    CGFloat h=folder||[mode isEqual:@"linked"]?44:[mode isEqual:@"setup"]?233:[mode isEqual:@"login"]?106:48;
    CGFloat y=parts[3].doubleValue;
    CGFloat width=parts[2].doubleValue;
    NSRect box=NSMakeRect((content.bounds.size.width-width)*0.5,content.isFlipped?y:content.bounds.size.height-y-h,width-(folder?44:0),h);
    BOOL refresh=entry==nil || [mode isEqual:@"browse"];
    if (entry) entry.frame=box;
    else {
        if (saved && [mode isEqual:@"setup"]) { entry=saved; saved=nil; entry.frame=box; }
        else {
            entry=[[AurralEntry alloc]initWithFrame:box];
            entry.appearance=[NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
            [entry build:mode];
        }
        [content addSubview:entry positioned:NSWindowAbove relativeTo:nil];
    }
    if (refresh&&parts.count>4) {
        if ([mode isEqual:@"linked"]) entry.controls[@"username"].stringValue=parts[4];
        if (folder||[mode isEqual:@"browse"]) entry.controls[@"folder"].stringValue=parts[4];
    }
}

uint64_t au_sign_in_check(void) {
    if (!getenv("EDEN_SIGN_IN") || !getenv("EDEN_BENCH") || !entry.window ||
        ![entry.mode isEqual:@"login"] || ![entry.controls[@"password"] isKindOfClass:NSSecureTextField.class]) return 0;
    NSTextField *name=entry.controls[@"username"];
    NSTextField *password=entry.controls[@"password"];
    if (!name || name.stringValue.length || password.stringValue.length) return 0;
    NSBitmapImageRep *picture=[entry bitmapImageRepForCachingDisplayInRect:entry.bounds];
    if (picture) {
        [entry cacheDisplayInRect:entry.bounds toBitmapImageRep:picture];
        [[picture representationUsingType:NSBitmapImageFileTypePNG properties:@{}]
            writeToFile:@"sign-in-controls.png" atomically:YES];
    }
    name.stringValue=@"test";
    password.stringValue=@"password";
    [password sendAction:password.action to:password.target];
    return submitted ? 1 : 0;
}
