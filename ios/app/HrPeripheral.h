/* HrPeripheral：CBPeripheralManager —— 把手机变成标准 BLE 心率带
 *
 * 广播/服务（Bluetooth SIG HRS v1.0，SPEC §2/§4）：
 *   Service 0x180D（广播包里必须带，客户端才能按服务过滤发现）
 *   0x2A37 Heart Rate Measurement：notify + read
 *        flags=0x16（支持接触+已接触+带 RR）/ 0x06（仅 HR）/ 0x04（未接触）
 *        payload = [flags][hr u8][rr u16 LE ×1]（每条通知只带 1 个 RR）
 *  0x2A38 Body Sensor Location：read = 0x01（胸部）
 *
 * 关键坑（SPEC §4.2 点名）
 * ------------------------
 * `updateValue:forCharacteristic:onSubscribedCentrals:` 在发送队列满时返回 NO，
 * 这条 RR 就丢了。必须把 payload 缓存进待发队列，等
 * `peripheralManagerIsReadyToUpdateSubscribers:` 回调再补发——这是 iOS 上
 * 最容易丢 RR 的地方。
 *
 * 未开始时 0x2A37 的初始值是 flags=0x04, hr=0（"支持接触但未接触"），
 * 这样客户端 Read 一次也有合法值，不会因为只给 notify 而放弃订阅。
 */
#import <CoreBluetooth/CoreBluetooth.h>
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, HrPeripheralState) {
    HrPeripheralStateIdle = 0,
    HrPeripheralStateAdvertising,
    HrPeripheralStateUnavailable,
};

@class HrPeripheral;

@protocol HrPeripheralDelegate <NSObject>
@optional
- (void)hrPeripheral:(HrPeripheral *)p stateChanged:(HrPeripheralState)state text:(NSString *)text;
- (void)hrPeripheral:(HrPeripheral *)p subscribersChanged:(NSUInteger)count;
- (void)hrPeripheral:(HrPeripheral *)p log:(NSString *)msg;
@end

@interface HrPeripheral : NSObject

@property (nonatomic, weak, nullable) id<HrPeripheralDelegate> delegate;

/** 广播名（默认 ER1-RR-Bridge）。 */
@property (nonatomic, copy) NSString *advertisedName;

@property (nonatomic, readonly) HrPeripheralState state;
@property (nonatomic, readonly) BOOL advertising;
@property (nonatomic, readonly) BOOL serviceReady;
@property (nonatomic, readonly) NSUInteger subscriberCount;
@property (nonatomic, readonly) unsigned long long notifications;
@property (nonatomic, readonly) unsigned long long drops;
@property (nonatomic, readonly) unsigned long long errors;
@property (nonatomic, readonly) int lastFlags;
@property (nonatomic, readonly) int lastHr;

- (void)start;
- (void)stop;

/** 发一条心率测量；返回 NO 表示发送队列满、已缓存等待补发（不算丢）。 */
- (BOOL)notifyHr:(int)hr rrMs:(double)rrMs hasRR:(BOOL)hasRR contact:(BOOL)contact;

@end

NS_ASSUME_NONNULL_END
