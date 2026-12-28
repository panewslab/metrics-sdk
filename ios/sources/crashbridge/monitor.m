#import "crashbridge.h"
#import <CrashReporter.h>
#import <PLCrashReporterConfig.h>

@implementation PNMCrashMonitor {
    PLCrashReporter *_reporter;
}

- (instancetype)initWithDirectory:(NSString *)directory {
    self = [super init];
    if (self) {
        PLCrashReporterConfig *configuration = [[PLCrashReporterConfig alloc]
            initWithSignalHandlerType:PLCrashReporterSignalHandlerTypeBSD
            symbolicationStrategy:PLCrashReporterSymbolicationStrategyNone
            shouldRegisterUncaughtExceptionHandler:NSGetUncaughtExceptionHandler() == NULL
            basePath:directory];
        _reporter = [[PLCrashReporter alloc] initWithConfiguration:configuration];
    }
    return self;
}

- (BOOL)activate {
    return [_reporter enableCrashReporter];
}

- (void)updateContext:(NSData *)context {
    _reporter.customData = context;
}

- (void)purge {
    if ([_reporter hasPendingCrashReport]) [_reporter purgePendingCrashReport];
}

// All parsing and serialization happens on the next launch, never in a signal handler.
- (NSData *)pendingIncident {
    if (![_reporter hasPendingCrashReport]) return nil;
    NSData *data = [_reporter loadPendingCrashReportData];
    if (!data) return nil;
    PLCrashReport *report = [[PLCrashReport alloc] initWithData:data error:NULL];
    if (!report.customData.length || !report.systemInfo.timestamp) {
        [self purge];
        return nil;
    }
    NSArray *stack = report.hasExceptionInfo ? report.exceptionInfo.stackFrames : nil;
    if (!stack.count) {
        for (PLCrashReportThreadInfo *thread in report.threads) {
            if (!thread.crashed) continue;
            stack = thread.stackFrames;
            break;
        }
    }

    NSMutableArray *frames = [NSMutableArray array];
    for (PLCrashReportStackFrameInfo *frame in stack) {
        uint64_t ip = frame.instructionPointer;
        PLCrashReportBinaryImageInfo *image = [report imageForAddress:ip];
        if (!image.hasImageUUID || ip < image.imageBaseAddress) continue;
        [frames addObject:@{@"image":image.imageUUID, @"offset":@(ip - image.imageBaseAddress),
                            @"file":image.imageName.lastPathComponent ?: @""}];
        if (frames.count == 32) break;
    }

    NSString *name = report.hasExceptionInfo ? report.exceptionInfo.exceptionName : report.signalInfo.name;
    NSDictionary *incident = @{
        @"name":name ?: @"NativeCrash",
        @"at":@((int64_t)(report.systemInfo.timestamp.timeIntervalSince1970 * 1000)),
        @"context":[report.customData base64EncodedStringWithOptions:0],
        @"frames":frames
    };
    return [NSJSONSerialization dataWithJSONObject:incident options:0 error:NULL];
}
@end
