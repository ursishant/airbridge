// Native macOS menu bar tray helper for AirBridge (NSStatusBar + NSMenu).
// Communicates with server/lib/trayController.js using NDJSON over stdin/stdout.
// Build: clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa -framework UserNotifications -o airbridge-tray airbridge-tray.m

#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void emitJsonLine(NSDictionary *payload) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload
                                                 options:0
                                                   error:&err];
  if (!data || err) {
    return;
  }
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static NSImage *createAirBridgeTemplateIcon(void) {
  NSSize size = NSMakeSize(18.0, 18.0);
  NSImage *image = [NSImage imageWithSize:size
                                  flipped:NO
                           drawingHandler:^BOOL(NSRect dstRect) {
                             (void)dstRect;
                             [[NSColor blackColor] setStroke];
                             [[NSColor blackColor] setFill];

                             // Outer bridge arc
                             NSBezierPath *arc1 = [NSBezierPath bezierPath];
                             [arc1 setLineWidth:1.7];
                             [arc1 setLineCapStyle:NSLineCapStyleRound];
                             [arc1 appendBezierPathWithArcWithCenter:NSMakePoint(9.0, 5.0)
                                                              radius:7.0
                                                          startAngle:35.0
                                                            endAngle:145.0];
                             [arc1 stroke];

                             // Inner bridge arc
                             NSBezierPath *arc2 = [NSBezierPath bezierPath];
                             [arc2 setLineWidth:1.7];
                             [arc2 setLineCapStyle:NSLineCapStyleRound];
                             [arc2 appendBezierPathWithArcWithCenter:NSMakePoint(9.0, 5.0)
                                                              radius:4.0
                                                          startAngle:35.0
                                                            endAngle:145.0];
                             [arc2 stroke];

                             // Center node dot
                             NSBezierPath *dot =
                                 [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(7.4, 3.4, 3.2, 3.2)];
                             [dot fill];
                             return YES;
                           }];
  [image setTemplate:YES];
  return image;
}

@interface AirBridgeTrayDelegate : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSMenu *menu;
@property(nonatomic, assign) BOOL userNotificationsAvailable;
@end

@implementation AirBridgeTrayDelegate

- (void)setupUserNotificationsIfBundled {
  self.userNotificationsAvailable = NO;
  NSString *bundleId = [[NSBundle mainBundle] bundleIdentifier];
  if (![bundleId isKindOfClass:[NSString class]] || bundleId.length == 0) {
    return;
  }
  if (@available(macOS 10.14, *)) {
    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      if (!center) {
        return;
      }
      center.delegate = self;
      self.userNotificationsAvailable = YES;
      [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                            completionHandler:^(BOOL granted, NSError * _Nullable error) {
                              (void)granted;
                              (void)error;
                            }];
    } @catch (NSException *ex) {
      (void)ex;
      self.userNotificationsAvailable = NO;
    }
  }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
  (void)center;
  (void)notification;
  if (@available(macOS 11.0, *)) {
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
  } else {
    completionHandler(0);
  }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
  (void)center;
  NSString *actionId = response.notification.request.content.userInfo[@"action_id"];
  if (![actionId isKindOfClass:[NSString class]] || actionId.length == 0) {
    actionId = @"open_dashboard";
  }
  emitJsonLine(@{@"type" : @"action", @"id" : actionId});
  if (completionHandler) {
    completionHandler();
  }
}

- (void)showFallbackOsascriptNotificationWithTitle:(NSString *)title body:(NSString *)body {
  NSString *safeTitle = title.length > 0 ? title : @"AirBridge";
  NSString *safeBody = body.length > 0 ? body : @"";
  dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_LOW, 0), ^{
    @try {
      NSTask *task = [[NSTask alloc] init];
      task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/osascript"];
      task.arguments = @[
        @"-e",
        @"on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
        @"--",
        safeTitle,
        safeBody,
      ];
      task.standardOutput = [NSFileHandle fileHandleWithNullDevice];
      task.standardError = [NSFileHandle fileHandleWithNullDevice];
      NSError *launchErr = nil;
      [task launchAndReturnError:&launchErr];
    } @catch (NSException *ex) {
      (void)ex;
    }
  });
}

- (void)applyNotify:(NSDictionary *)cmd {
  id rawTitle = cmd[@"title"];
  id rawBody = cmd[@"body"];
  id rawActionId = cmd[@"action_id"];
  id rawTag = cmd[@"tag"];

  NSString *title = ([rawTitle isKindOfClass:[NSString class]] && ((NSString *)rawTitle).length > 0)
                        ? (NSString *)rawTitle
                        : @"AirBridge";
  NSString *body = [rawBody isKindOfClass:[NSString class]] ? (NSString *)rawBody : @"";
  NSString *actionId = ([rawActionId isKindOfClass:[NSString class]] && ((NSString *)rawActionId).length > 0)
                           ? (NSString *)rawActionId
                           : @"open_dashboard";
  NSString *tag = ([rawTag isKindOfClass:[NSString class]] && ((NSString *)rawTag).length > 0)
                      ? (NSString *)rawTag
                      : [[NSUUID UUID] UUIDString];

  if (self.userNotificationsAvailable) {
    if (@available(macOS 10.14, *)) {
      @try {
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        center.delegate = self;
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = title;
        content.body = body;
        content.userInfo = @{@"action_id" : actionId};
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:tag
                                                                              content:content
                                                                              trigger:nil];
        [center addNotificationRequest:request
                 withCompletionHandler:^(NSError * _Nullable error) {
                   if (error) {
                     [self showFallbackOsascriptNotificationWithTitle:title body:body];
                   }
                 }];
        return;
      } @catch (NSException *ex) {
        (void)ex;
        self.userNotificationsAvailable = NO;
      }
    }
  }

  [self showFallbackOsascriptNotificationWithTitle:title body:body];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  [self setupUserNotificationsIfBundled];
  NSStatusBar *bar = [NSStatusBar systemStatusBar];
  if (!bar) {
    emitJsonLine(@{@"type" : @"unavailable", @"reason" : @"NSStatusBar unavailable"});
    [NSApp terminate:nil];
    return;
  }

  self.statusItem = [bar statusItemWithLength:NSVariableStatusItemLength];
  if (!self.statusItem || !self.statusItem.button) {
    emitJsonLine(@{@"type" : @"unavailable", @"reason" : @"Failed to create NSStatusItem"});
    [NSApp terminate:nil];
    return;
  }

  self.statusItem.button.image = createAirBridgeTemplateIcon();
  self.statusItem.button.toolTip = @"AirBridge";
  self.menu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  self.menu.autoenablesItems = NO;
  self.statusItem.menu = self.menu;

  emitJsonLine(@{@"type" : @"ready", @"backend" : @"nsstatusbar"});
  [self startStdinReader];
}

- (void)handleMenuItemClick:(NSMenuItem *)sender {
  NSString *actionId = sender.representedObject;
  if ([actionId isKindOfClass:[NSString class]] && actionId.length > 0) {
    emitJsonLine(@{@"type" : @"action", @"id" : actionId});
  }
}

- (void)applyUpdate:(NSDictionary *)cmd {
  NSString *tooltip = cmd[@"tooltip"];
  if ([tooltip isKindOfClass:[NSString class]]) {
    self.statusItem.button.toolTip = tooltip;
  }

  NSArray *items = cmd[@"items"];
  if (![items isKindOfClass:[NSArray class]]) {
    return;
  }

  NSMenu *nextMenu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  nextMenu.autoenablesItems = NO;

  for (id rawItem in items) {
    if (![rawItem isKindOfClass:[NSDictionary class]]) {
      continue;
    }
    NSDictionary *item = (NSDictionary *)rawItem;
    NSString *kind = item[@"type"];
    if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"separator"]) {
      [nextMenu addItem:[NSMenuItem separatorItem]];
      continue;
    }

    NSString *label = item[@"label"];
    if (![label isKindOfClass:[NSString class]] || label.length == 0) {
      continue;
    }

    BOOL enabled = item[@"enabled"] ? [item[@"enabled"] boolValue] : YES;
    NSString *actionId = item[@"id"];
    SEL action = (enabled && [actionId isKindOfClass:[NSString class]] && actionId.length > 0)
                     ? @selector(handleMenuItemClick:)
                     : NULL;

    NSMenuItem *menuItem = [[NSMenuItem alloc] initWithTitle:label
                                                      action:action
                                               keyEquivalent:@""];
    menuItem.target = self;
    menuItem.enabled = enabled;
    if ([actionId isKindOfClass:[NSString class]]) {
      menuItem.representedObject = actionId;
    }
    if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"checkbox"]) {
      BOOL checked = item[@"checked"] ? [item[@"checked"] boolValue] : NO;
      menuItem.state = checked ? NSControlStateValueOn : NSControlStateValueOff;
    }
    [nextMenu addItem:menuItem];
  }

  self.menu = nextMenu;
  self.statusItem.menu = nextMenu;
}

- (void)startStdinReader {
  dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
    char buffer[16384];
    while (fgets(buffer, sizeof(buffer), stdin) != NULL) {
      size_t len = strlen(buffer);
      while (len > 0 && (buffer[len - 1] == '\n' || buffer[len - 1] == '\r')) {
        buffer[--len] = '\0';
      }
      if (len == 0) {
        continue;
      }
      NSData *data = [NSData dataWithBytes:buffer length:len];
      NSError *err = nil;
      id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
      if (err || ![parsed isKindOfClass:[NSDictionary class]]) {
        continue;
      }
      NSDictionary *cmd = (NSDictionary *)parsed;
      NSString *type = cmd[@"type"];
      if (![type isKindOfClass:[NSString class]]) {
        continue;
      }
      if ([type isEqualToString:@"quit"]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          if (self.statusItem) {
            [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
            self.statusItem = nil;
          }
          [NSApp terminate:nil];
        });
        return;
      }
      if ([type isEqualToString:@"update"]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          [self applyUpdate:cmd];
        });
      } else if ([type isEqualToString:@"notify"]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          [self applyNotify:cmd];
        });
      }
    }

    // Stdin closed (parent exited): clean up tray icon and exit.
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.statusItem) {
        [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
        self.statusItem = nil;
      }
      [NSApp terminate:nil];
    });
  });
}

@end

int main(int argc, const char *argv[]) {
  (void)argc;
  (void)argv;
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    AirBridgeTrayDelegate *delegate = [[AirBridgeTrayDelegate alloc] init];
    [app setDelegate:delegate];
    [app run];
  }
  return 0;
}
