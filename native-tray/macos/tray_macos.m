#import <Cocoa/Cocoa.h>
#import <dispatch/dispatch.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void emitJsonLine(NSDictionary *payload) {
  if (!payload) return;
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload
                                                 options:0
                                                   error:&err];
  if (!data || err) return;
  @synchronized([NSProcessInfo processInfo]) {
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
  }
}

static NSImage *createAirBridgeStatusIcon(void) {
  NSSize size = NSMakeSize(18.0, 18.0);
  NSImage *image = [[NSImage alloc] initWithSize:size];
  [image lockFocus];
  [[NSColor blackColor] setStroke];
  [[NSColor blackColor] setFill];

  // Draw two stylized radio/bridge arcs and a center node
  NSBezierPath *outerArc = [NSBezierPath bezierPath];
  [outerArc appendBezierPathWithArcWithCenter:NSMakePoint(9.0, 5.5)
                                       radius:7.0
                                   startAngle:25.0
                                     endAngle:155.0];
  outerArc.lineWidth = 1.75;
  outerArc.lineCapStyle = NSLineCapStyleRound;
  [outerArc stroke];

  NSBezierPath *innerArc = [NSBezierPath bezierPath];
  [innerArc appendBezierPathWithArcWithCenter:NSMakePoint(9.0, 5.5)
                                       radius:4.2
                                   startAngle:32.0
                                     endAngle:148.0];
  innerArc.lineWidth = 1.75;
  innerArc.lineCapStyle = NSLineCapStyleRound;
  [innerArc stroke];

  NSBezierPath *dot =
      [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(7.2, 3.7, 3.6, 3.6)];
  [dot fill];

  [image unlockFocus];
  [image setTemplate:YES];
  return image;
}

@interface AirBridgeTrayDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSMenu *menu;
- (void)applyUpdate:(NSDictionary *)payload;
- (void)handleMenuItemClick:(NSMenuItem *)sender;
@end

@implementation AirBridgeTrayDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  self.statusItem = [[NSStatusBar systemStatusBar]
      statusItemWithLength:NSVariableStatusItemLength];
  if (!self.statusItem) {
    emitJsonLine(@{
      @"type" : @"error",
      @"message" : @"Failed to create macOS NSStatusItem",
    });
    [NSApp terminate:nil];
    return;
  }

  NSStatusBarButton *button = self.statusItem.button;
  if (button) {
    button.image = createAirBridgeStatusIcon();
    button.toolTip = @"AirBridge";
    button.accessibilityTitle = @"AirBridge";
  }

  self.menu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  self.menu.autoenablesItems = NO;
  self.statusItem.menu = self.menu;

  emitJsonLine(@{
    @"type" : @"ready",
    @"backend" : @"nsstatusbar",
  });

  [self startStdinReader];
}

- (void)startStdinReader {
  __weak typeof(self) weakSelf = self;
  dispatch_async(
      dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        char *line = NULL;
        size_t cap = 0;
        ssize_t len = 0;
        while ((len = getline(&line, &cap, stdin)) != -1) {
          @autoreleasepool {
            while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
              line[--len] = '\0';
            }
            if (len == 0) continue;
            NSData *raw = [NSData dataWithBytes:line length:(NSUInteger)len];
            NSError *err = nil;
            id obj = [NSJSONSerialization JSONObjectWithData:raw
                                                     options:0
                                                       error:&err];
            if (![obj isKindOfClass:[NSDictionary class]] || err) {
              continue;
            }
            NSDictionary *msg = (NSDictionary *)obj;
            NSString *type = [msg[@"type"] isKindOfClass:[NSString class]]
                                 ? msg[@"type"]
                                 : @"";
            if ([type isEqualToString:@"quit"]) {
              dispatch_async(dispatch_get_main_queue(), ^{
                [NSApp terminate:nil];
              });
              break;
            }
            if ([type isEqualToString:@"update"]) {
              dispatch_async(dispatch_get_main_queue(), ^{
                [weakSelf applyUpdate:msg];
              });
            }
          }
        }
        free(line);
        dispatch_async(dispatch_get_main_queue(), ^{
          [NSApp terminate:nil];
        });
      });
}

- (void)applyUpdate:(NSDictionary *)payload {
  if (!self.statusItem || !self.menu) return;

  id tooltip = payload[@"tooltip"];
  if ([tooltip isKindOfClass:[NSString class]] && self.statusItem.button) {
    self.statusItem.button.toolTip = (NSString *)tooltip;
  }

  id itemsObj = payload[@"items"];
  if (![itemsObj isKindOfClass:[NSArray class]]) return;

  [self.menu removeAllItems];
  NSArray *items = (NSArray *)itemsObj;
  for (id rawItem in items) {
    if (![rawItem isKindOfClass:[NSDictionary class]]) continue;
    NSDictionary *item = (NSDictionary *)rawItem;
    NSString *itemType =
        [item[@"type"] isKindOfClass:[NSString class]] ? item[@"type"] : @"item";
    if ([itemType isEqualToString:@"separator"]) {
      [self.menu addItem:[NSMenuItem separatorItem]];
      continue;
    }

    NSString *label =
        [item[@"label"] isKindOfClass:[NSString class]] ? item[@"label"] : @"";
    NSString *itemId =
        [item[@"id"] isKindOfClass:[NSString class]] ? item[@"id"] : @"";
    BOOL enabled =
        [item[@"enabled"] respondsToSelector:@selector(boolValue)]
            ? [item[@"enabled"] boolValue]
            : YES;
    BOOL checked =
        [item[@"checked"] respondsToSelector:@selector(boolValue)]
            ? [item[@"checked"] boolValue]
            : NO;

    NSMenuItem *menuItem =
        [[NSMenuItem alloc] initWithTitle:label
                                   action:enabled ? @selector(handleMenuItemClick:)
                                                  : nil
                            keyEquivalent:@""];
    menuItem.target = enabled ? self : nil;
    menuItem.enabled = enabled;
    menuItem.representedObject = itemId;
    if ([itemType isEqualToString:@"checkbox"]) {
      menuItem.state = checked ? NSControlStateValueOn : NSControlStateValueOff;
    }
    [self.menu addItem:menuItem];
  }
}

- (void)handleMenuItemClick:(NSMenuItem *)sender {
  id rep = sender.representedObject;
  if (![rep isKindOfClass:[NSString class]]) return;
  NSString *itemId = (NSString *)rep;
  if (itemId.length == 0) return;
  emitJsonLine(@{
    @"type" : @"action",
    @"id" : itemId,
  });
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  (void)notification;
  if (self.statusItem) {
    [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
    self.statusItem = nil;
  }
}

@end

static void handleSignal(int sig) {
  (void)sig;
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp terminate:nil];
  });
}

int main(int argc, const char *argv[]) {
  (void)argc;
  (void)argv;
  @autoreleasepool {
    signal(SIGINT, handleSignal);
    signal(SIGTERM, handleSignal);

    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    AirBridgeTrayDelegate *delegate = [[AirBridgeTrayDelegate alloc] init];
    app.delegate = delegate;
    [app run];
  }
  return 0;
}
