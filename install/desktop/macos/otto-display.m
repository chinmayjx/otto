// otto-display: a virtual display on this Mac, for the app's Desktop section (docs/device-components.md, the
// macos-screen-sharing provider). A screen of its own, sized for a phone, that macOS draws whether or not the lid is
// open, and that Screen Sharing streams: far fewer pixels than the Retina panel, and something to show with the lid
// shut. It lasts as long as this process does (a launchd agent keeps it running).
// While the lid is open the app is shown the Mac's own screen instead (box/device/src/vnc-crop.ts), but this display
// stays: it has to be there before the lid closes, or a Mac with no screen left sleeps.
//
//   otto-display [--width 1080] [--height 2160] [--hidpi] [--main] [--name Otto] [--serial 1]
//
// --main makes it the main display (the menu bar and new windows go there). Without it the Mac's own display stays main
// while it's on; with the lid closed this one is the only display, and so the main one.
// --hidpi doubles the pixels per point (sharper text, half the room).
// --serial gives a second one its own identity (to replace a running one without the Mac ever having no display).
//
// SIGUSR1 changes its resolution to what ~/.local/state/otto/display-size says ("1600x900"): the app's Mobile/Desktop
// button, through otto-device (box/device/src/vnc-crop.ts). Started again, it takes that size too, over --width/--height.
//
// CGVirtualDisplay is CoreGraphics' own, but private: Apple doesn't document it. BetterDisplay, DeskPad and others use
// it the same way. Its classes are looked up by name, so a macOS without them fails here with a message, not at load.
//
// Build: clang -fobjc-arc -framework Foundation -framework CoreGraphics -o otto-display otto-display.m
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

@interface CGVirtualDisplayDescriptor : NSObject
@property (retain, nonatomic) dispatch_queue_t queue;
@property (retain, nonatomic) NSString *name;
@property (nonatomic) unsigned int maxPixelsWide;
@property (nonatomic) unsigned int maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) unsigned int serialNum;
@property (nonatomic) unsigned int productID;
@property (nonatomic) unsigned int vendorID;
@property (copy, nonatomic) void (^terminationHandler)(id, id);
@end

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
@end

@interface CGVirtualDisplaySettings : NSObject
@property (retain, nonatomic) NSArray *modes;
@property (nonatomic) unsigned int hiDPI;
@end

@interface CGVirtualDisplay : NSObject
@property (readonly, nonatomic) unsigned int displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

static unsigned int arg(NSArray<NSString *> *args, NSString *name, unsigned int dflt) {
  NSUInteger i = [args indexOfObject:name];
  return i != NSNotFound && i + 1 < args.count ? (unsigned int)[args[i + 1] intValue] : dflt;
}

static NSString *sizeFile(void) { return [NSHomeDirectory() stringByAppendingPathComponent:@".local/state/otto/display-size"]; }

/** The size in the file, if there's one. */
static BOOL readSize(unsigned int *w, unsigned int *h) {
  NSString *s = [NSString stringWithContentsOfFile:sizeFile() encoding:NSUTF8StringEncoding error:nil];
  unsigned int a = 0, b = 0;
  if (!s || sscanf(s.UTF8String, "%ux%u", &a, &b) != 2 || a < 320 || b < 320 || a > 3840 || b > 3840) return NO;
  *w = a; *h = b;
  return YES;
}

static Class Settings, Mode;

/** The display's one mode, w×h pixels. */
static BOOL setMode(CGVirtualDisplay *display, unsigned int width, unsigned int height, BOOL hidpi) {
  CGVirtualDisplaySettings *s = [[Settings alloc] init];
  s.hiDPI = hidpi ? 1 : 0;
  // With HiDPI the mode is in points: the panel has twice the pixels each way.
  unsigned int w = hidpi ? width / 2 : width, h = hidpi ? height / 2 : height;
  s.modes = @[ [[Mode alloc] initWithWidth:w height:h refreshRate:60] ];
  BOOL ok = [display applySettings:s];
  printf("otto-display: %ux%u%s%s\n", width, height, hidpi ? " (HiDPI)" : "", ok ? "" : " refused");
  fflush(stdout);
  return ok;
}

/** The main display is the one at (0, 0): this one there with main, else the others first and this one right of them. */
static void arrange(CGDirectDisplayID id, BOOL main) {
  CGDisplayConfigRef config;
  if (CGBeginDisplayConfiguration(&config) != kCGErrorSuccess) return;
  CGDirectDisplayID all[16], order[16];
  uint32_t count = 0, n = 0;
  CGGetActiveDisplayList(16, all, &count);
  if (main) order[n++] = id;
  for (uint32_t i = 0; i < count; i++) if (all[i] != id) order[n++] = all[i];
  if (!main) order[n++] = id;
  int32_t x = 0;
  for (uint32_t i = 0; i < n; i++) {
    CGConfigureDisplayOrigin(config, order[i], x, 0);
    x += (int32_t)CGDisplayBounds(order[i]).size.width;
  }
  CGError e = CGCompleteDisplayConfiguration(config, kCGConfigureForSession);
  printf("otto-display: %s main%s\n", main ? "this display" : "the Mac's own display", e == kCGErrorSuccess ? "" : " (refused)");
  fflush(stdout);
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSArray<NSString *> *args = [[NSProcessInfo processInfo] arguments];
    unsigned int width = arg(args, @"--width", 1080), height = arg(args, @"--height", 2160);
    readSize(&width, &height);
    BOOL hidpi = [args containsObject:@"--hidpi"], main = [args containsObject:@"--main"];
    NSUInteger n = [args indexOfObject:@"--name"];
    NSString *name = n != NSNotFound && n + 1 < args.count ? args[n + 1] : @"Otto";

    Class Descriptor = NSClassFromString(@"CGVirtualDisplayDescriptor"), Display = NSClassFromString(@"CGVirtualDisplay");
    Settings = NSClassFromString(@"CGVirtualDisplaySettings");
    Mode = NSClassFromString(@"CGVirtualDisplayMode");
    if (!Descriptor || !Display || !Settings || !Mode) {
      fprintf(stderr, "otto-display: this macOS has no CGVirtualDisplay\n");
      return 1;
    }

    CGVirtualDisplayDescriptor *d = [[Descriptor alloc] init];
    d.queue = dispatch_get_main_queue();
    d.name = name;
    // Room for any size it's changed to later.
    d.maxPixelsWide = 3840;
    d.maxPixelsHigh = 3840;
    // A plausible physical size (about 110 dpi at the first size), so macOS picks sensible defaults.
    d.sizeInMillimeters = CGSizeMake(width * 25.4 / 110, height * 25.4 / 110);
    d.vendorID = 0x4f54; // "OT"
    d.productID = 0x0001;
    d.serialNum = arg(args, @"--serial", 1);
    d.terminationHandler = ^(id a, id b) {
      fprintf(stderr, "otto-display: macOS ended the display\n");
      exit(1);
    };
    CGVirtualDisplay *display = [[Display alloc] initWithDescriptor:d];
    if (!display) {
      fprintf(stderr, "otto-display: macOS refused the display\n");
      return 1;
    }

    if (!setMode(display, width, height, hidpi)) return 1;
    CGDirectDisplayID id = display.displayID;
    printf("otto-display: display %u\n", id);
    fflush(stdout);

    // Give macOS a moment to bring the new display up, then place it (macOS may remember it as main from before).
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ arrange(id, main); });

    // SIGUSR1: the size in the file.
    signal(SIGUSR1, SIG_IGN);
    dispatch_source_t usr1 = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGUSR1, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(usr1, ^{
      unsigned int w, h;
      if (!readSize(&w, &h)) { fprintf(stderr, "otto-display: no size in %s\n", sizeFile().UTF8String); return; }
      if (setMode(display, w, h, hidpi))
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ arrange(id, main); });
    });
    dispatch_resume(usr1);

    // The display lasts while this runs.
    dispatch_main();
  }
  return 0;
}
