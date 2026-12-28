#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface PNMCrashMonitor : NSObject
- (instancetype)initWithDirectory:(NSString *)directory;
- (BOOL)activate;
- (nullable NSData *)pendingIncident;
- (void)purge;
- (void)updateContext:(nullable NSData *)context;
@end
NS_ASSUME_NONNULL_END
