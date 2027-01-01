// Native macOS menu bar tray helper for AirBridge (NSStatusBar + NSMenu).
// Communicates with server/lib/trayController.js using NDJSON over stdin/stdout.
// Build: clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa -framework Carbon -o airbridge-tray airbridge-tray.m

#import <Carbon/Carbon.h>
#import <Cocoa/Cocoa.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const OSType kAirBridgeHotKeySignature = 'ABRG';
static const UInt32 kAirBridgeRevokeHotKeyId = 1;
static const NSInteger kAirBridgeProtocolVersion = 4;
static const NSUInteger kAirBridgeMaxPopoverPeers = 12;
static const NSUInteger kAirBridgeMaxDropPaths = 500;
static const NSUInteger kAirBridgeMaxDropUrls = 32;
static const NSUInteger kAirBridgeMaxDropEventBytes = 63488;
static const NSTimeInterval kAirBridgeHoverOpenDelay = 0.25;
static const NSTimeInterval kAirBridgeDragExitDismissDelay = 0.25;
static const NSTimeInterval kAirBridgeDragWatchdogInterval = 0.15;

static NSArray<NSPasteboardType> *supportedDragTypes(void) {
  return @[
    NSPasteboardTypeFileURL,
    NSPasteboardTypeURL,
    NSPasteboardTypeString
  ];
}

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

static BOOL pasteboardHasSupportedPayload(NSPasteboard *pb) {
  if (!pb) {
    return NO;
  }
  NSArray<NSURL *> *fileURLs =
      [pb readObjectsForClasses:@[ [NSURL class] ]
                        options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
  for (NSURL *url in fileURLs) {
    if (url.isFileURL && url.path.length > 0) {
      return YES;
    }
  }

  NSArray<NSURL *> *anyURLs = [pb readObjectsForClasses:@[ [NSURL class] ]
                                                options:nil];
  for (NSURL *url in anyURLs) {
    if (!url.isFileURL && url.absoluteString.length > 0) {
      return YES;
    }
  }

  NSString *urlString = [pb stringForType:NSPasteboardTypeURL];
  if ([urlString isKindOfClass:[NSString class]]) {
    NSString *trimmed =
        [urlString stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length > 0) {
      return YES;
    }
  }

  NSString *plainText = [pb stringForType:NSPasteboardTypeString];
  if ([plainText isKindOfClass:[NSString class]]) {
    NSString *trimmed =
        [plainText stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length > 0) {
      return YES;
    }
  }
  return NO;
}

static NSUInteger serializedJsonByteLength(NSDictionary *payload) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload
                                                 options:0
                                                   error:&err];
  if (!data || err) {
    return NSUIntegerMax;
  }
  return data.length;
}

static NSDictionary *extractDropPayload(NSPasteboard *pb,
                                        NSString *targetDeviceId) {
  if (!pb) {
    return nil;
  }

  NSMutableArray<NSString *> *paths = [NSMutableArray array];
  NSMutableSet<NSString *> *seenPaths = [NSMutableSet set];
  NSArray<NSURL *> *fileURLs =
      [pb readObjectsForClasses:@[ [NSURL class] ]
                        options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
  for (NSURL *url in fileURLs) {
    if (paths.count >= kAirBridgeMaxDropPaths) {
      break;
    }
    if (url.isFileURL && url.path.length > 0 && ![seenPaths containsObject:url.path]) {
      [seenPaths addObject:url.path];
      [paths addObject:url.path];
    }
  }

  NSMutableArray<NSString *> *urls = [NSMutableArray array];
  if (paths.count == 0) {
    NSMutableSet<NSString *> *seenUrls = [NSMutableSet set];
    NSArray<NSURL *> *anyURLs = [pb readObjectsForClasses:@[ [NSURL class] ]
                                                  options:nil];
    for (NSURL *url in anyURLs) {
      if (urls.count >= kAirBridgeMaxDropUrls) {
        break;
      }
      if (!url.isFileURL && url.absoluteString.length > 0 &&
          ![seenUrls containsObject:url.absoluteString]) {
        [seenUrls addObject:url.absoluteString];
        [urls addObject:url.absoluteString];
      }
    }
    if (urls.count == 0) {
      NSString *urlString = [pb stringForType:NSPasteboardTypeURL];
      if ([urlString isKindOfClass:[NSString class]]) {
        NSString *trimmed =
            [urlString stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (trimmed.length > 0) {
          [urls addObject:trimmed];
        }
      }
    }
  }

  NSString *text = nil;
  if (paths.count == 0 && urls.count == 0) {
    NSString *plainText = [pb stringForType:NSPasteboardTypeString];
    if ([plainText isKindOfClass:[NSString class]]) {
      NSString *trimmed =
          [plainText stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
      if (trimmed.length > 0) {
        text = trimmed;
      }
    }
  }

  if (paths.count == 0 && urls.count == 0 && text.length == 0) {
    return nil;
  }

  NSMutableDictionary *payload = [NSMutableDictionary dictionary];
  payload[@"type"] = @"drop";
  if ([targetDeviceId isKindOfClass:[NSString class]] && targetDeviceId.length > 0) {
    payload[@"targetDeviceId"] = targetDeviceId;
  }

  if (paths.count > 0) {
    payload[@"paths"] = paths;
    while (paths.count > 0 &&
           serializedJsonByteLength(payload) > kAirBridgeMaxDropEventBytes) {
      [paths removeLastObject];
    }
    if (paths.count == 0) {
      return nil;
    }
  } else if (urls.count > 0) {
    payload[@"urls"] = urls;
    while (urls.count > 0 &&
           serializedJsonByteLength(payload) > kAirBridgeMaxDropEventBytes) {
      [urls removeLastObject];
    }
    if (urls.count == 0) {
      return nil;
    }
  } else if (text.length > 0) {
    NSString *bounded = text;
    payload[@"text"] = bounded;
    while (bounded.length > 0 &&
           serializedJsonByteLength(payload) > kAirBridgeMaxDropEventBytes) {
      NSUInteger nextLen = bounded.length > 1024 ? bounded.length - 512 : bounded.length / 2;
      if (nextLen == 0) {
        bounded = @"";
        break;
      }
      NSRange range = [bounded rangeOfComposedCharacterSequenceAtIndex:nextLen - 1];
      bounded = [bounded substringToIndex:range.location];
      payload[@"text"] = bounded;
    }
    if (bounded.length == 0) {
      return nil;
    }
  }

  return payload;
}

static NSImage *createAirBridgeIcon(BOOL activeBadge) {
  NSSize size = NSMakeSize(18.0, 18.0);
  NSImage *image = [NSImage imageWithSize:size
                                  flipped:YES
                           drawingHandler:^BOOL(NSRect dstRect) {
                             (void)dstRect;
                             if (activeBadge) {
                               [[NSColor labelColor] setFill];
                             } else {
                               [[NSColor blackColor] setFill];
                             }

                             // Exact AirBridge emblem from docs/brand/airbridge-emblem.svg (viewBox 0 0 1000 1000).
                             const CGFloat s = 15.0 / 680.0;
                             const CGFloat ox = 9.0 - 500.0 * s;
                             const CGFloat oy = 9.0 - 500.0 * s;
                             NSPoint (^pt)(CGFloat, CGFloat) = ^NSPoint(CGFloat x, CGFloat y) {
                               return NSMakePoint(ox + x * s, oy + y * s);
                             };

                             NSBezierPath *left = [NSBezierPath bezierPath];
                             [left moveToPoint:pt(160, 290)];
                             [left curveToPoint:pt(225, 225) controlPoint1:pt(160, 245) controlPoint2:pt(185, 225)];
                             [left lineToPoint:pt(425, 272)];
                             [left curveToPoint:pt(470, 325) controlPoint1:pt(455, 278) controlPoint2:pt(470, 295)];
                             [left lineToPoint:pt(470, 435)];
                             [left curveToPoint:pt(385, 470) controlPoint1:pt(440, 448) controlPoint2:pt(412, 460)];
                             [left lineToPoint:pt(385, 390)];
                             [left curveToPoint:pt(355, 352) controlPoint1:pt(385, 370) controlPoint2:pt(375, 358)];
                             [left lineToPoint:pt(270, 330)];
                             [left curveToPoint:pt(245, 358) controlPoint1:pt(250, 325) controlPoint2:pt(245, 338)];
                             [left lineToPoint:pt(245, 642)];
                             [left curveToPoint:pt(270, 670) controlPoint1:pt(245, 662) controlPoint2:pt(250, 675)];
                             [left lineToPoint:pt(355, 648)];
                             [left curveToPoint:pt(385, 610) controlPoint1:pt(375, 642) controlPoint2:pt(385, 630)];
                             [left lineToPoint:pt(385, 530)];
                             [left curveToPoint:pt(470, 510) controlPoint1:pt(412, 520) controlPoint2:pt(440, 512)];
                             [left lineToPoint:pt(470, 675)];
                             [left curveToPoint:pt(425, 728) controlPoint1:pt(470, 705) controlPoint2:pt(455, 722)];
                             [left lineToPoint:pt(225, 775)];
                             [left curveToPoint:pt(160, 710) controlPoint1:pt(185, 775) controlPoint2:pt(160, 755)];
                             [left closePath];
                             [left fill];

                             NSBezierPath *right = [NSBezierPath bezierPath];
                             [right moveToPoint:pt(840, 290)];
                             [right curveToPoint:pt(775, 225) controlPoint1:pt(840, 245) controlPoint2:pt(815, 225)];
                             [right lineToPoint:pt(575, 272)];
                             [right curveToPoint:pt(530, 325) controlPoint1:pt(545, 278) controlPoint2:pt(530, 295)];
                             [right lineToPoint:pt(530, 435)];
                             [right curveToPoint:pt(615, 470) controlPoint1:pt(560, 448) controlPoint2:pt(588, 460)];
                             [right lineToPoint:pt(615, 390)];
                             [right curveToPoint:pt(645, 352) controlPoint1:pt(615, 370) controlPoint2:pt(625, 358)];
                             [right lineToPoint:pt(730, 330)];
                             [right curveToPoint:pt(755, 358) controlPoint1:pt(750, 325) controlPoint2:pt(755, 338)];
                             [right lineToPoint:pt(755, 642)];
                             [right curveToPoint:pt(730, 670) controlPoint1:pt(755, 662) controlPoint2:pt(750, 675)];
                             [right lineToPoint:pt(645, 648)];
                             [right curveToPoint:pt(615, 610) controlPoint1:pt(625, 642) controlPoint2:pt(615, 630)];
                             [right lineToPoint:pt(615, 530)];
                             [right curveToPoint:pt(530, 510) controlPoint1:pt(588, 520) controlPoint2:pt(560, 512)];
                             [right lineToPoint:pt(530, 675)];
                             [right curveToPoint:pt(575, 728) controlPoint1:pt(530, 705) controlPoint2:pt(545, 722)];
                             [right lineToPoint:pt(775, 775)];
                             [right curveToPoint:pt(840, 710) controlPoint1:pt(815, 775) controlPoint2:pt(840, 755)];
                             [right closePath];
                             [right fill];

                             if (activeBadge) {
                               NSBezierPath *ring =
                                   [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(10.5, 0.5, 7.0, 7.0)];
                               [[NSColor windowBackgroundColor] setFill];
                               [ring fill];

                               NSBezierPath *dot =
                                   [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(11.5, 1.5, 5.0, 5.0)];
                               [[NSColor systemRedColor] setFill];
                               [dot fill];
                             }

                             return YES;
                           }];
  [image setTemplate:!activeBadge];
  return image;
}

static OSStatus airbridgeHotKeyHandler(
    EventHandlerCallRef nextHandler,
    EventRef theEvent,
    void *userData) {
  (void)nextHandler;
  (void)userData;
  EventHotKeyID hotKeyID;
  OSStatus status = GetEventParameter(
      theEvent,
      kEventParamDirectObject,
      typeEventHotKeyID,
      NULL,
      sizeof(hotKeyID),
      NULL,
      &hotKeyID);
  if (status == noErr &&
      hotKeyID.signature == kAirBridgeHotKeySignature &&
      hotKeyID.id == kAirBridgeRevokeHotKeyId) {
    emitJsonLine(@{@"type" : @"action", @"id" : @"revoke_remote_input"});
    return noErr;
  }
  return eventNotHandledErr;
}

@interface AirBridgeDropRowView : NSView
@property(nonatomic, copy) NSString *targetDeviceId;
@property(nonatomic, assign) BOOL dropHighlighted;
@property(nonatomic, copy) void (^onDragEntered)(void);
@property(nonatomic, copy) void (^onDragExited)(void);
@property(nonatomic, copy) BOOL (^onDropPasteboard)(NSPasteboard *pb, NSString *targetDeviceId);
@property(nonatomic, strong) NSTextField *titleLabel;
@property(nonatomic, strong) NSTextField *subtitleLabel;
- (instancetype)initWithTitle:(NSString *)title
                     subtitle:(NSString *)subtitle
               targetDeviceId:(NSString *)targetDeviceId;
@end

@implementation AirBridgeDropRowView

- (instancetype)initWithTitle:(NSString *)title
                     subtitle:(NSString *)subtitle
               targetDeviceId:(NSString *)targetDeviceId {
  self = [super initWithFrame:NSMakeRect(0, 0, 240, 42)];
  if (self) {
    _targetDeviceId = [targetDeviceId copy];
    [self registerForDraggedTypes:supportedDragTypes()];

    NSTextField *titleField = [NSTextField labelWithString:title ?: @""];
    titleField.font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    titleField.textColor = [NSColor labelColor];
    titleField.lineBreakMode = NSLineBreakByTruncatingTail;
    titleField.translatesAutoresizingMaskIntoConstraints = NO;
    [self addSubview:titleField];
    _titleLabel = titleField;

    NSTextField *subtitleField = [NSTextField labelWithString:subtitle ?: @""];
    subtitleField.font = [NSFont systemFontOfSize:11.0 weight:NSFontWeightRegular];
    subtitleField.textColor = [NSColor secondaryLabelColor];
    subtitleField.lineBreakMode = NSLineBreakByTruncatingTail;
    subtitleField.translatesAutoresizingMaskIntoConstraints = NO;
    [self addSubview:subtitleField];
    _subtitleLabel = subtitleField;

    [NSLayoutConstraint activateConstraints:@[
      [titleField.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:10.0],
      [titleField.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-10.0],
      [titleField.topAnchor constraintEqualToAnchor:self.topAnchor constant:5.0],
      [subtitleField.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:10.0],
      [subtitleField.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-10.0],
      [subtitleField.topAnchor constraintEqualToAnchor:titleField.bottomAnchor constant:1.0],
      [subtitleField.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:-5.0],
    ]];
  }
  return self;
}

- (void)setDropHighlighted:(BOOL)dropHighlighted {
  if (_dropHighlighted == dropHighlighted) {
    return;
  }
  _dropHighlighted = dropHighlighted;
  self.titleLabel.textColor = dropHighlighted ? [NSColor selectedMenuItemTextColor] : [NSColor labelColor];
  self.subtitleLabel.textColor =
      dropHighlighted ? [[NSColor selectedMenuItemTextColor] colorWithAlphaComponent:0.85]
                      : [NSColor secondaryLabelColor];
  [self setNeedsDisplay:YES];
}

- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];
  if (self.dropHighlighted) {
    NSBezierPath *path = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 2.0, 1.0)
                                                         xRadius:6.0
                                                         yRadius:6.0];
    [[NSColor controlAccentColor] setFill];
    [path fill];
  }
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
  if (self.onDragEntered) {
    self.onDragEntered();
  }
  if (!pasteboardHasSupportedPayload([sender draggingPasteboard])) {
    self.dropHighlighted = NO;
    return NSDragOperationNone;
  }
  self.dropHighlighted = YES;
  return NSDragOperationCopy;
}

- (NSDragOperation)draggingUpdated:(id<NSDraggingInfo>)sender {
  if (!pasteboardHasSupportedPayload([sender draggingPasteboard])) {
    self.dropHighlighted = NO;
    return NSDragOperationNone;
  }
  self.dropHighlighted = YES;
  return NSDragOperationCopy;
}

- (void)draggingExited:(id<NSDraggingInfo>)sender {
  (void)sender;
  self.dropHighlighted = NO;
  if (self.onDragExited) {
    self.onDragExited();
  }
}

- (BOOL)prepareForDragOperation:(id<NSDraggingInfo>)sender {
  return pasteboardHasSupportedPayload([sender draggingPasteboard]);
}

- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
  self.dropHighlighted = NO;
  if (self.onDropPasteboard) {
    return self.onDropPasteboard([sender draggingPasteboard], self.targetDeviceId);
  }
  return NO;
}

- (void)concludeDragOperation:(id<NSDraggingInfo>)sender {
  (void)sender;
  self.dropHighlighted = NO;
}

@end

@interface AirBridgePopoverRootView : NSView
@property(nonatomic, copy) void (^onDragEntered)(void);
@property(nonatomic, copy) void (^onDragExited)(void);
@end

@implementation AirBridgePopoverRootView

- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (self) {
    [self registerForDraggedTypes:supportedDragTypes()];
  }
  return self;
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
  (void)sender;
  if (self.onDragEntered) {
    self.onDragEntered();
  }
  return NSDragOperationNone;
}

- (void)draggingExited:(id<NSDraggingInfo>)sender {
  (void)sender;
  if (self.onDragExited) {
    self.onDragExited();
  }
}

@end

@interface AirBridgeDropPopoverController : NSViewController
@property(nonatomic, copy) void (^onDragEntered)(void);
@property(nonatomic, copy) void (^onDragExited)(void);
@property(nonatomic, copy) BOOL (^onDropPasteboard)(NSPasteboard *pb, NSString *targetDeviceId);
@property(nonatomic, copy) void (^onRequestDismiss)(void);
- (void)rebuildWithPeers:(NSArray<NSDictionary *> *)peers;
@end

@implementation AirBridgeDropPopoverController

- (void)loadView {
  AirBridgePopoverRootView *root =
      [[AirBridgePopoverRootView alloc] initWithFrame:NSMakeRect(0, 0, 260, 120)];
  __weak typeof(self) weakSelf = self;
  root.onDragEntered = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf && strongSelf.onDragEntered) {
      strongSelf.onDragEntered();
    }
  };
  root.onDragExited = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf && strongSelf.onDragExited) {
      strongSelf.onDragExited();
    }
  };
  self.view = root;
}

- (void)cancelOperation:(id)sender {
  (void)sender;
  if (self.onRequestDismiss) {
    self.onRequestDismiss();
  }
}

- (void)rebuildWithPeers:(NSArray<NSDictionary *> *)peers {
  if (!self.isViewLoaded) {
    (void)self.view;
  }
  NSView *root = self.view;
  for (NSView *sub in [root.subviews copy]) {
    [sub removeFromSuperview];
  }

  NSStackView *stack = [[NSStackView alloc] initWithFrame:NSZeroRect];
  stack.orientation = NSUserInterfaceLayoutOrientationVertical;
  stack.alignment = NSLayoutAttributeLeading;
  stack.spacing = 4.0;
  stack.edgeInsets = NSEdgeInsetsMake(10.0, 8.0, 10.0, 8.0);
  stack.translatesAutoresizingMaskIntoConstraints = NO;
  [root addSubview:stack];

  [NSLayoutConstraint activateConstraints:@[
    [stack.topAnchor constraintEqualToAnchor:root.topAnchor],
    [stack.leadingAnchor constraintEqualToAnchor:root.leadingAnchor],
    [stack.trailingAnchor constraintEqualToAnchor:root.trailingAnchor],
    [stack.bottomAnchor constraintEqualToAnchor:root.bottomAnchor],
  ]];

  NSTextField *header = [NSTextField labelWithString:@"Drop to Share"];
  header.font = [NSFont systemFontOfSize:11.0 weight:NSFontWeightSemibold];
  header.textColor = [NSColor secondaryLabelColor];
  [stack addArrangedSubview:header];

  __weak typeof(self) weakSelf = self;
  void (^handleEnter)(void) = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf && strongSelf.onDragEntered) {
      strongSelf.onDragEntered();
    }
  };
  void (^handleExit)(void) = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf && strongSelf.onDragExited) {
      strongSelf.onDragExited();
    }
  };
  BOOL (^handleDrop)(NSPasteboard *, NSString *) = ^BOOL(NSPasteboard *pb, NSString *targetId) {
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf && strongSelf.onDropPasteboard) {
      return strongSelf.onDropPasteboard(pb, targetId);
    }
    return NO;
  };

  AirBridgeDropRowView *roomRow =
      [[AirBridgeDropRowView alloc] initWithTitle:@"Share with Room"
                                         subtitle:@"Vault or room clipboard"
                                   targetDeviceId:nil];
  roomRow.translatesAutoresizingMaskIntoConstraints = NO;
  roomRow.onDragEntered = handleEnter;
  roomRow.onDragExited = handleExit;
  roomRow.onDropPasteboard = handleDrop;
  [stack addArrangedSubview:roomRow];
  [roomRow.widthAnchor constraintEqualToConstant:244.0].active = YES;

  NSBox *separator = [[NSBox alloc] initWithFrame:NSZeroRect];
  separator.boxType = NSBoxSeparator;
  separator.translatesAutoresizingMaskIntoConstraints = NO;
  [stack addArrangedSubview:separator];
  [separator.widthAnchor constraintEqualToConstant:244.0].active = YES;

  NSUInteger addedPeers = 0;
  for (NSDictionary *peer in peers) {
    if (addedPeers >= kAirBridgeMaxPopoverPeers) {
      break;
    }
    NSString *peerId = peer[@"id"];
    NSString *peerName = peer[@"name"];
    if (![peerId isKindOfClass:[NSString class]] || peerId.length == 0 ||
        ![peerName isKindOfClass:[NSString class]] || peerName.length == 0) {
      continue;
    }
    NSString *peerOS = [peer[@"os"] isKindOfClass:[NSString class]] ? peer[@"os"] : @"";
    NSString *subtitle = peerOS.length > 0 ? peerOS : @"Connected peer";

    AirBridgeDropRowView *peerRow =
        [[AirBridgeDropRowView alloc] initWithTitle:peerName
                                           subtitle:subtitle
                                     targetDeviceId:peerId];
    peerRow.translatesAutoresizingMaskIntoConstraints = NO;
    peerRow.onDragEntered = handleEnter;
    peerRow.onDragExited = handleExit;
    peerRow.onDropPasteboard = handleDrop;
    [stack addArrangedSubview:peerRow];
    [peerRow.widthAnchor constraintEqualToConstant:244.0].active = YES;
    addedPeers++;
  }

  if (addedPeers == 0) {
    NSTextField *emptyLabel = [NSTextField labelWithString:@"No connected peers"];
    emptyLabel.font = [NSFont systemFontOfSize:11.0 weight:NSFontWeightRegular];
    emptyLabel.textColor = [NSColor tertiaryLabelColor];
    [stack addArrangedSubview:emptyLabel];
  }

  CGFloat contentHeight = 20.0 + 16.0 + 44.0 + 8.0 +
                          (addedPeers > 0 ? (CGFloat)addedPeers * 46.0 : 20.0);
  if (contentHeight > 520.0) {
    contentHeight = 520.0;
  }
  self.preferredContentSize = NSMakeSize(260.0, contentHeight);
}

@end

@interface AirBridgeStatusDropView : NSView
@property(nonatomic, copy) void (^onMouseInteract)(void);
@property(nonatomic, copy) void (^onDragEntered)(void);
@property(nonatomic, copy) void (^onDragExited)(void);
@property(nonatomic, copy) BOOL (^onDropPasteboard)(NSPasteboard *pb);
@end

@implementation AirBridgeStatusDropView

- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (self) {
    self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [self registerForDraggedTypes:supportedDragTypes()];
  }
  return self;
}

- (void)mouseDown:(NSEvent *)event {
  if (self.onMouseInteract) {
    self.onMouseInteract();
  }
  [self.superview mouseDown:event];
}

- (void)rightMouseDown:(NSEvent *)event {
  if (self.onMouseInteract) {
    self.onMouseInteract();
  }
  [self.superview rightMouseDown:event];
}

- (void)otherMouseDown:(NSEvent *)event {
  if (self.onMouseInteract) {
    self.onMouseInteract();
  }
  [self.superview otherMouseDown:event];
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
  if (!pasteboardHasSupportedPayload([sender draggingPasteboard])) {
    return NSDragOperationNone;
  }
  if (self.onDragEntered) {
    self.onDragEntered();
  }
  return NSDragOperationCopy;
}

- (NSDragOperation)draggingUpdated:(id<NSDraggingInfo>)sender {
  if (!pasteboardHasSupportedPayload([sender draggingPasteboard])) {
    return NSDragOperationNone;
  }
  return NSDragOperationCopy;
}

- (void)draggingExited:(id<NSDraggingInfo>)sender {
  (void)sender;
  if (self.onDragExited) {
    self.onDragExited();
  }
}

- (BOOL)prepareForDragOperation:(id<NSDraggingInfo>)sender {
  return pasteboardHasSupportedPayload([sender draggingPasteboard]);
}

- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
  if (self.onDropPasteboard) {
    return self.onDropPasteboard([sender draggingPasteboard]);
  }
  return NO;
}

@end

@interface AirBridgeTrayDelegate : NSObject <NSApplicationDelegate, NSPopoverDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSMenu *menu;
@property(nonatomic, strong) NSImage *defaultIcon;
@property(nonatomic, strong) NSImage *activeIcon;
@property(nonatomic, strong) AirBridgeStatusDropView *statusDropView;
@property(nonatomic, strong) NSPopover *dropPopover;
@property(nonatomic, strong) AirBridgeDropPopoverController *dropPopoverController;
@property(nonatomic, strong) NSArray<NSDictionary *> *peers;
@property(nonatomic, strong) NSTimer *hoverOpenTimer;
@property(nonatomic, strong) NSTimer *dismissTimer;
@property(nonatomic, strong) NSTimer *dragWatchdogTimer;
@property(nonatomic, strong) id escapeKeyMonitor;
@property(nonatomic, assign) BOOL dragInsideStatusButton;
@property(nonatomic, assign) BOOL dragInsidePopover;
@property(nonatomic, assign) NSTimeInterval outsideBoundsSince;
@property(nonatomic, assign) EventHandlerRef hotKeyHandlerRef;
@property(nonatomic, assign) EventHotKeyRef hotKeyRef;
@property(nonatomic, assign) BOOL hotKeyHandlerInstalled;
@property(nonatomic, assign) BOOL hotKeyFallbackReported;
@end

@implementation AirBridgeTrayDelegate

- (void)emitCapabilitiesEvent:(BOOL)globalRevokeHotkey {
  emitJsonLine(@{
    @"type" : @"capabilities",
    @"protocolVersion" : @(kAirBridgeProtocolVersion),
    @"capabilities" : @{
      @"submenu" : @YES,
      @"globalRevokeHotkey" : @(globalRevokeHotkey),
      @"statusBadge" : @YES,
      @"dragDropPopover" : @YES
    }
  });
}

- (void)invalidateDropTimers {
  if (self.hoverOpenTimer) {
    [self.hoverOpenTimer invalidate];
    self.hoverOpenTimer = nil;
  }
  if (self.dismissTimer) {
    [self.dismissTimer invalidate];
    self.dismissTimer = nil;
  }
  if (self.dragWatchdogTimer) {
    [self.dragWatchdogTimer invalidate];
    self.dragWatchdogTimer = nil;
  }
  self.outsideBoundsSince = 0;
}

- (void)removeEscapeKeyMonitor {
  if (self.escapeKeyMonitor) {
    [NSEvent removeMonitor:self.escapeKeyMonitor];
    self.escapeKeyMonitor = nil;
  }
}

- (void)dismissDropPopover {
  [self invalidateDropTimers];
  [self removeEscapeKeyMonitor];
  self.dragInsideStatusButton = NO;
  self.dragInsidePopover = NO;
  if (self.statusItem && self.statusItem.button) {
    [self.statusItem.button highlight:NO];
  }
  if (self.dropPopover && self.dropPopover.isShown) {
    [self.dropPopover performClose:nil];
  }
}

- (void)scheduleDismissPopover {
  if (self.dismissTimer) {
    [self.dismissTimer invalidate];
    self.dismissTimer = nil;
  }
  __weak typeof(self) weakSelf = self;
  self.dismissTimer = [NSTimer scheduledTimerWithTimeInterval:kAirBridgeDragExitDismissDelay
                                                      repeats:NO
                                                        block:^(NSTimer *timer) {
                                                          (void)timer;
                                                          __strong typeof(weakSelf) strongSelf = weakSelf;
                                                          if (!strongSelf) {
                                                            return;
                                                          }
                                                          strongSelf.dismissTimer = nil;
                                                          if (!strongSelf.dragInsideStatusButton &&
                                                              !strongSelf.dragInsidePopover) {
                                                            [strongSelf dismissDropPopover];
                                                          }
                                                        }];
}

- (void)cancelDismissPopover {
  if (self.dismissTimer) {
    [self.dismissTimer invalidate];
    self.dismissTimer = nil;
  }
  self.outsideBoundsSince = 0;
}

- (void)startDragWatchdog {
  if (self.dragWatchdogTimer) {
    [self.dragWatchdogTimer invalidate];
    self.dragWatchdogTimer = nil;
  }
  self.outsideBoundsSince = 0;
  __weak typeof(self) weakSelf = self;
  self.dragWatchdogTimer = [NSTimer scheduledTimerWithTimeInterval:kAirBridgeDragWatchdogInterval
                                                           repeats:YES
                                                             block:^(NSTimer *timer) {
                                                               (void)timer;
                                                               __strong typeof(weakSelf) strongSelf = weakSelf;
                                                               if (!strongSelf || !strongSelf.dropPopover ||
                                                                   !strongSelf.dropPopover.isShown) {
                                                                 [strongSelf invalidateDropTimers];
                                                                 return;
                                                               }
                                                               // Dismiss immediately if the active drag mouse button was released elsewhere.
                                                               if (([NSEvent pressedMouseButtons] & 1) == 0) {
                                                                 [strongSelf dismissDropPopover];
                                                                 return;
                                                               }
                                                               NSPoint cursor = [NSEvent mouseLocation];
                                                               BOOL inside = NO;
                                                               NSWindow *statusWindow = strongSelf.statusItem.button.window;
                                                               if (statusWindow &&
                                                                   NSPointInRect(cursor, NSInsetRect(statusWindow.frame, -12.0, -12.0))) {
                                                                 inside = YES;
                                                               }
                                                               NSWindow *popWindow =
                                                                   strongSelf.dropPopoverController.view.window;
                                                               if (!inside && popWindow &&
                                                                   NSPointInRect(cursor, NSInsetRect(popWindow.frame, -12.0, -12.0))) {
                                                                 inside = YES;
                                                               }
                                                               if (inside) {
                                                                 strongSelf.outsideBoundsSince = 0;
                                                               } else {
                                                                 NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
                                                                 if (strongSelf.outsideBoundsSince == 0) {
                                                                   strongSelf.outsideBoundsSince = now;
                                                                 } else if (now - strongSelf.outsideBoundsSince >=
                                                                            kAirBridgeDragExitDismissDelay) {
                                                                   [strongSelf dismissDropPopover];
                                                                 }
                                                               }
                                                             }];
}

- (void)showDropPopover {
  if (!self.statusItem || !self.statusItem.button) {
    return;
  }
  if (!self.dropPopoverController) {
    self.dropPopoverController = [[AirBridgeDropPopoverController alloc] init];
    __weak typeof(self) weakSelf = self;
    self.dropPopoverController.onDragEntered = ^{
      __strong typeof(weakSelf) strongSelf = weakSelf;
      if (!strongSelf) {
        return;
      }
      strongSelf.dragInsidePopover = YES;
      [strongSelf cancelDismissPopover];
    };
    self.dropPopoverController.onDragExited = ^{
      __strong typeof(weakSelf) strongSelf = weakSelf;
      if (!strongSelf) {
        return;
      }
      strongSelf.dragInsidePopover = NO;
      [strongSelf scheduleDismissPopover];
    };
    self.dropPopoverController.onDropPasteboard = ^BOOL(NSPasteboard *pb, NSString *targetId) {
      __strong typeof(weakSelf) strongSelf = weakSelf;
      if (!strongSelf) {
        return NO;
      }
      return [strongSelf handleDropPasteboard:pb targetDeviceId:targetId];
    };
    self.dropPopoverController.onRequestDismiss = ^{
      __strong typeof(weakSelf) strongSelf = weakSelf;
      if (strongSelf) {
        [strongSelf dismissDropPopover];
      }
    };
  }

  [self.dropPopoverController rebuildWithPeers:self.peers ?: @[]];

  if (!self.dropPopover) {
    self.dropPopover = [[NSPopover alloc] init];
    self.dropPopover.behavior = NSPopoverBehaviorTransient;
    self.dropPopover.animates = YES;
    self.dropPopover.delegate = self;
    self.dropPopover.contentViewController = self.dropPopoverController;
  }

  if (!self.dropPopover.isShown) {
    NSStatusBarButton *button = self.statusItem.button;
    [self.dropPopover showRelativeToRect:button.bounds
                                  ofView:button
                           preferredEdge:NSRectEdgeMinY];
    [self removeEscapeKeyMonitor];
    __weak typeof(self) weakSelf = self;
    self.escapeKeyMonitor =
        [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                              handler:^NSEvent *(NSEvent *event) {
                                                if (event.keyCode == 53) {
                                                  __strong typeof(weakSelf) strongSelf = weakSelf;
                                                  if (strongSelf) {
                                                    [strongSelf dismissDropPopover];
                                                  }
                                                  return nil;
                                                }
                                                return event;
                                              }];
    [self startDragWatchdog];
  }
}

- (void)popoverDidClose:(NSNotification *)notification {
  (void)notification;
  [self invalidateDropTimers];
  [self removeEscapeKeyMonitor];
  self.dragInsideStatusButton = NO;
  self.dragInsidePopover = NO;
  if (self.statusItem && self.statusItem.button) {
    [self.statusItem.button highlight:NO];
  }
}

- (void)handleStatusButtonDragEntered {
  self.dragInsideStatusButton = YES;
  [self cancelDismissPopover];
  if (self.statusItem && self.statusItem.button) {
    [self.statusItem.button highlight:YES];
  }
  if (self.dropPopover && self.dropPopover.isShown) {
    return;
  }
  if (self.hoverOpenTimer) {
    [self.hoverOpenTimer invalidate];
    self.hoverOpenTimer = nil;
  }
  __weak typeof(self) weakSelf = self;
  self.hoverOpenTimer = [NSTimer scheduledTimerWithTimeInterval:kAirBridgeHoverOpenDelay
                                                        repeats:NO
                                                          block:^(NSTimer *timer) {
                                                            (void)timer;
                                                            __strong typeof(weakSelf) strongSelf = weakSelf;
                                                            if (!strongSelf) {
                                                              return;
                                                            }
                                                            strongSelf.hoverOpenTimer = nil;
                                                            if (strongSelf.dragInsideStatusButton) {
                                                              [strongSelf showDropPopover];
                                                            }
                                                          }];
}

- (void)handleStatusButtonDragExited {
  self.dragInsideStatusButton = NO;
  if (self.hoverOpenTimer) {
    [self.hoverOpenTimer invalidate];
    self.hoverOpenTimer = nil;
  }
  if (self.dropPopover && self.dropPopover.isShown) {
    [self scheduleDismissPopover];
  } else if (self.statusItem && self.statusItem.button) {
    [self.statusItem.button highlight:NO];
  }
}

- (BOOL)handleDropPasteboard:(NSPasteboard *)pb targetDeviceId:(NSString *)targetDeviceId {
  NSDictionary *payload = extractDropPayload(pb, targetDeviceId);
  [self dismissDropPopover];
  if (!payload) {
    return NO;
  }
  emitJsonLine(payload);
  return YES;
}

- (void)unregisterRevokeHotKey {
  if (self.hotKeyRef) {
    UnregisterEventHotKey(self.hotKeyRef);
    self.hotKeyRef = NULL;
  }
}

- (void)syncGlobalRevokeHotKey:(BOOL)remoteInputActive {
  if (!self.hotKeyHandlerInstalled) {
    return;
  }
  if (remoteInputActive) {
    if (!self.hotKeyRef) {
      EventHotKeyID hotKeyID;
      hotKeyID.signature = kAirBridgeHotKeySignature;
      hotKeyID.id = kAirBridgeRevokeHotKeyId;
      EventHotKeyRef ref = NULL;
      OSStatus status = RegisterEventHotKey(
          kVK_ANSI_R,
          cmdKey | optionKey | shiftKey,
          hotKeyID,
          GetApplicationEventTarget(),
          0,
          &ref);
      if (status == noErr && ref) {
        self.hotKeyRef = ref;
        if (self.hotKeyFallbackReported) {
          self.hotKeyFallbackReported = NO;
          [self emitCapabilitiesEvent:YES];
        }
      } else if (!self.hotKeyFallbackReported) {
        self.hotKeyFallbackReported = YES;
        [self emitCapabilitiesEvent:NO];
      }
    }
  } else {
    [self unregisterRevokeHotKey];
  }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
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

  self.defaultIcon = createAirBridgeIcon(NO);
  self.activeIcon = createAirBridgeIcon(YES);
  self.statusItem.button.image = self.defaultIcon;
  self.statusItem.button.toolTip = @"AirBridge";
  self.menu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  self.menu.autoenablesItems = NO;
  self.statusItem.menu = self.menu;
  self.peers = @[];

  AirBridgeStatusDropView *dropView =
      [[AirBridgeStatusDropView alloc] initWithFrame:self.statusItem.button.bounds];
  __weak typeof(self) weakSelf = self;
  dropView.onMouseInteract = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf) {
      [strongSelf dismissDropPopover];
    }
  };
  dropView.onDragEntered = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf) {
      [strongSelf handleStatusButtonDragEntered];
    }
  };
  dropView.onDragExited = ^{
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (strongSelf) {
      [strongSelf handleStatusButtonDragExited];
    }
  };
  dropView.onDropPasteboard = ^BOOL(NSPasteboard *pb) {
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (!strongSelf) {
      return NO;
    }
    return [strongSelf handleDropPasteboard:pb targetDeviceId:nil];
  };
  [self.statusItem.button addSubview:dropView];
  self.statusDropView = dropView;

  EventTypeSpec eventType;
  eventType.eventClass = kEventClassKeyboard;
  eventType.eventKind = kEventHotKeyPressed;
  EventHandlerRef handlerRef = NULL;
  OSStatus handlerStatus = InstallApplicationEventHandler(
      &airbridgeHotKeyHandler, 1, &eventType, NULL, &handlerRef);
  if (handlerStatus == noErr && handlerRef) {
    self.hotKeyHandlerRef = handlerRef;
    self.hotKeyHandlerInstalled = YES;
  } else {
    self.hotKeyHandlerInstalled = NO;
  }

  emitJsonLine(@{
    @"type" : @"ready",
    @"backend" : @"nsstatusbar",
    @"protocolVersion" : @(kAirBridgeProtocolVersion),
    @"capabilities" : @{
      @"submenu" : @YES,
      @"globalRevokeHotkey" : @(self.hotKeyHandlerInstalled),
      @"statusBadge" : @YES,
      @"dragDropPopover" : @YES
    }
  });
  [self startStdinReader];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  (void)notification;
  [self dismissDropPopover];
  [self unregisterRevokeHotKey];
  if (self.hotKeyHandlerRef) {
    RemoveEventHandler(self.hotKeyHandlerRef);
    self.hotKeyHandlerRef = NULL;
  }
}

- (void)handleMenuItemClick:(NSMenuItem *)sender {
  NSString *actionId = sender.representedObject;
  if ([actionId isKindOfClass:[NSString class]] && actionId.length > 0) {
    emitJsonLine(@{@"type" : @"action", @"id" : actionId});
  }
}

- (NSMenuItem *)buildLeafMenuItem:(NSDictionary *)item {
  NSString *kind = item[@"type"];
  if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"separator"]) {
    return [NSMenuItem separatorItem];
  }
  if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"submenu"]) {
    // Enforce one-level submenu depth limit.
    return nil;
  }

  NSString *label = item[@"label"];
  if (![label isKindOfClass:[NSString class]] || label.length == 0) {
    return nil;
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
  return menuItem;
}

- (void)applyUpdate:(NSDictionary *)cmd {
  NSString *tooltip = cmd[@"tooltip"];
  if ([tooltip isKindOfClass:[NSString class]]) {
    self.statusItem.button.toolTip = tooltip;
  }

  BOOL remoteInputActive = [cmd[@"remoteInputActive"] boolValue];
  if (self.statusItem && self.statusItem.button) {
    self.statusItem.button.image = remoteInputActive ? self.activeIcon : self.defaultIcon;
  }
  [self syncGlobalRevokeHotKey:remoteInputActive];

  NSMutableArray<NSDictionary *> *nextPeers = [NSMutableArray array];
  NSArray *rawPeers = cmd[@"peers"];
  if ([rawPeers isKindOfClass:[NSArray class]]) {
    for (id rawPeer in rawPeers) {
      if (nextPeers.count >= kAirBridgeMaxPopoverPeers) {
        break;
      }
      if (![rawPeer isKindOfClass:[NSDictionary class]]) {
        continue;
      }
      NSDictionary *peerDict = (NSDictionary *)rawPeer;
      NSString *peerId = peerDict[@"id"];
      NSString *peerName = peerDict[@"name"];
      if (![peerId isKindOfClass:[NSString class]] || peerId.length == 0 ||
          ![peerName isKindOfClass:[NSString class]] || peerName.length == 0) {
        continue;
      }
      NSMutableDictionary *cleanPeer = [NSMutableDictionary dictionary];
      cleanPeer[@"id"] = peerId;
      cleanPeer[@"name"] = peerName;
      NSString *peerOS = peerDict[@"os"];
      if ([peerOS isKindOfClass:[NSString class]] && peerOS.length > 0) {
        cleanPeer[@"os"] = peerOS;
      }
      NSString *deviceType = peerDict[@"deviceType"];
      if ([deviceType isKindOfClass:[NSString class]] && deviceType.length > 0) {
        cleanPeer[@"deviceType"] = deviceType;
      }
      [nextPeers addObject:cleanPeer];
    }
  }
  self.peers = nextPeers;
  if (self.dropPopover && self.dropPopover.isShown && self.dropPopoverController) {
    [self.dropPopoverController rebuildWithPeers:self.peers];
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
    if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"submenu"]) {
      NSString *label = item[@"label"];
      if (![label isKindOfClass:[NSString class]] || label.length == 0) {
        continue;
      }
      BOOL enabled = item[@"enabled"] ? [item[@"enabled"] boolValue] : YES;
      NSMenuItem *parentItem = [[NSMenuItem alloc] initWithTitle:label
                                                          action:NULL
                                                   keyEquivalent:@""];
      parentItem.enabled = enabled;

      NSMenu *subMenu = [[NSMenu alloc] initWithTitle:label];
      subMenu.autoenablesItems = NO;
      NSArray *childItems = item[@"items"];
      if ([childItems isKindOfClass:[NSArray class]]) {
        NSUInteger added = 0;
        for (id rawChild in childItems) {
          if (added >= 16) {
            break;
          }
          if (![rawChild isKindOfClass:[NSDictionary class]]) {
            continue;
          }
          NSMenuItem *childMenuItem = [self buildLeafMenuItem:(NSDictionary *)rawChild];
          if (childMenuItem) {
            [subMenu addItem:childMenuItem];
            added++;
          }
        }
      }
      [nextMenu setSubmenu:subMenu forItem:parentItem];
      [nextMenu addItem:parentItem];
      continue;
    }

    NSMenuItem *menuItem = [self buildLeafMenuItem:item];
    if (menuItem) {
      [nextMenu addItem:menuItem];
    }
  }

  self.menu = nextMenu;
  self.statusItem.menu = nextMenu;
}

- (void)startStdinReader {
  dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
    size_t bufferSize = 65536;
    char *buffer = (char *)malloc(bufferSize);
    if (!buffer) {
      return;
    }
    while (fgets(buffer, (int)bufferSize, stdin) != NULL) {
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
        free(buffer);
        dispatch_async(dispatch_get_main_queue(), ^{
          [self dismissDropPopover];
          [self unregisterRevokeHotKey];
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
      }
    }

    free(buffer);
    // Stdin closed (parent exited): clean up tray icon and exit.
    dispatch_async(dispatch_get_main_queue(), ^{
      [self dismissDropPopover];
      [self unregisterRevokeHotKey];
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
