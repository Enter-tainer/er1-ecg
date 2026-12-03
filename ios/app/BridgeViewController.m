/* BridgeViewController.m —— 唯一页面（#40 v33：单页 + 去掉记录回读/上传）
 *
 * v33 结构（系统 grouped list，ER1ListKit；无 tab bar）：
 *   0 连接     ：设备名 / 状态（已连接·未连接·连接中…）/ 电量 / [连接·断开·连接中…]
 *   1 实时数据 ：大号 HR（bpm，72pt monospaced，Dynamic Type 全档）+ RR + RMSSD + 测量状态
 *   2 功能     ：对外广播心率（HRS 桥接）开关 / 写入健康 App 开关（授权三态判断）
 *   3 高级     ：ER1 名称匹配（子串，alert 输入）
 *
 * 保留的自 v24/v27 行为（不要退化）：
 *   * 1s 定时刷新 + fingerprint 去抖：内容不变不 reloadData；
 *   * 用户正在拖动/惯性滚动时先记 refreshPending，滚动结束再刷（真机「跳两下」）；
 *   * 健康开关：先查 authorizationStatusForType 再决定
 *     （已授权=直接开 / 已拒绝=弹框引导去设置并回弹 / 未决定=请求权限），
 *     授权飞行中不被 1s 刷新拨回去；
 *   * 连接按钮：已连接=红「断开」/ 连接中=灰+转圈「连接中…」(可点取消) / 未连接=蓝「连接」。
 *
 * 只改 UI 与触发点：BLE 连接、0x03 实时轮询、HRS 广播、HealthKit 写入、日志全部不动。
 */

#import "BridgeViewController.h"

#import "BridgeController.h"
#import "ER1ListKit.h"
#import "HealthKitWriter.h"
#import "Log.h"
#import "SettingsViewController.h"

#if TARGET_OS_SIMULATOR
#import "SimEr1Transport.h"
#endif

typedef NS_ENUM(NSInteger, LiveSection) {
    LiveSectionConnection = 0,
    LiveSectionLive,
    LiveSectionFeatures,
    LiveSectionAdvanced,
    LiveSectionCount,
};

typedef NS_ENUM(NSInteger, ConnectRow) {
    ConnectRowDevice = 0,
    ConnectRowBattery,
    ConnectRowAction,
};

typedef NS_ENUM(NSInteger, LiveRow) {
    LiveRowHeartRate = 0,
    LiveRowRR,
    LiveRowRMSSD,
    LiveRowMeasurement,
};

/* 连接按钮的三种系统样式（颜色语义按用户要求固定） */
typedef NS_ENUM(NSInteger, ConnectPillStyle) {
    ConnectPillStyleFilled = 0, /* 未连接：蓝底白字「连接」 */
    ConnectPillStyleDanger,     /* 已连接：红底白字「断开」 */
    ConnectPillStyleGray,       /* 连接中：灰底 + 系统转圈「连接中…」 */
};

@interface BridgeViewController () <BridgeControllerDelegate, UICollectionViewDataSource, UICollectionViewDelegate>
@property (nonatomic, strong) BridgeController *bridge;
@property (nonatomic, strong) UICollectionView *collectionView;
@property (nonatomic, strong) NSTimer *timer;
@property (nonatomic, assign) BOOL refreshPending;
@property (nonatomic, strong) UISwitch *hrsSwitch;
@property (nonatomic, strong) UISwitch *healthSwitch;
@property (nonatomic, strong) UIButton *connectButton;
/* 健康授权请求在飞时，1s 定时刷新不许改写开关状态（否则看起来「点了没反应」） */
@property (nonatomic, assign) BOOL healthAuthorizing;
@property (nonatomic, assign) BOOL demoLive;
@property (nonatomic, copy) NSString *lastFingerprint;

/* 健康开关的前置判断 / 回弹 / 引导 */
- (BOOL)healthPermissionDenied;
- (void)collapseHealthSwitch;
- (void)showHealthPermissionAlertWithMessage:(NSString *)message;
- (void)scrollToBottomForShot;
@end

@implementation BridgeViewController {
    BridgeController *_injectedBridge;
}

- (instancetype)initWithBridge:(BridgeController *)bridge {
    self = [super initWithNibName:nil bundle:nil];
    if (self) {
        _injectedBridge = bridge;
    }
    return self;
}

- (instancetype)init {
    return [self initWithNibName:nil bundle:nil];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"ER1 RR 桥";
    self.navigationItem.largeTitleDisplayMode = UINavigationItemLargeTitleDisplayModeAlways;
    self.view.backgroundColor = [UIColor systemBackgroundColor];

    _bridge = _injectedBridge ?: [[BridgeController alloc] init];
    _bridge.delegate = self;

    /* 右上角齿轮 → 设置页（pageSheet，设置页自带「完成」） */
    UIBarButtonItem *gear = [[UIBarButtonItem alloc] initWithImage:[UIImage systemImageNamed:@"gearshape"]
                                                             style:UIBarButtonItemStylePlain
                                                            target:self
                                                            action:@selector(openSettings)];
    gear.accessibilityLabel = @"设置";
    self.navigationItem.rightBarButtonItem = gear;

    _hrsSwitch = [[UISwitch alloc] init];
    _hrsSwitch.accessibilityLabel = @"对外广播心率";
    [_hrsSwitch addTarget:self action:@selector(hrsChanged) forControlEvents:UIControlEventValueChanged];
    _healthSwitch = [[UISwitch alloc] init];
    _healthSwitch.accessibilityLabel = @"写入健康 App";
    [_healthSwitch addTarget:self action:@selector(healthChanged) forControlEvents:UIControlEventValueChanged];

    _connectButton = ER1PillButton(@"连接", [UIButtonConfiguration filledButtonConfiguration], self,
                                   @selector(connectTapped));

    [self buildCollectionView];

#if TARGET_OS_SIMULATOR
    _demoLive = [[NSProcessInfo processInfo].environment[@"ER1_UX_LIVE_DEMO"] isEqualToString:@"1"];
#endif
    [self refresh];
    __weak typeof(self) weakSelf = self;
    _timer = [NSTimer scheduledTimerWithTimeInterval:1.0
                                            repeats:YES
                                              block:^(NSTimer *_Nonnull t) {
        [weakSelf refresh];
    }];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(contentSizeCategoryDidChange:)
                                                 name:UIContentSizeCategoryDidChangeNotification
                                               object:nil];
}

- (void)dealloc {
    [_timer invalidate];
    _bridge.delegate = nil;
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)viewSafeAreaInsetsDidChange {
    [super viewSafeAreaInsetsDidChange];
    [self viewDidLayoutSubviews];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    /* 单页没有 tab bar；ER1ListBottomOverlap 会返回 0，仍留 +16 余量让最后一行不贴底。 */
    UIEdgeInsets inset = self.collectionView.contentInset;
    CGFloat want = ER1ListBottomOverlap(self) + 16.0;
    if (fabs(inset.bottom - want) > 0.5) {
        inset.bottom = want;
        self.collectionView.contentInset = inset;
        self.collectionView.scrollIndicatorInsets = inset;
    }
}

- (void)viewWillAppear:(BOOL)animated {
    [super viewWillAppear:animated];
    self.navigationItem.title = @"ER1 RR 桥";
    [self refresh];
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
#if TARGET_OS_SIMULATOR
    /* 截图用（仅模拟器 DEBUG 包）：AX5 / 小屏时滚到底看「功能」+「高级」 */
    if ([[NSProcessInfo processInfo].environment[@"ER1_SIM_SCROLL_BOTTOM"] isEqualToString:@"1"]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
                           [self scrollToBottomForShot];
                       });
    }
#endif
}

- (void)scrollToBottomForShot {
    NSInteger lastSection = (NSInteger)[self.collectionView numberOfSections] - 1;
    if (lastSection < 0) return;
    NSInteger lastItem = [self itemCountForSection:lastSection] - 1;
    if (lastItem < 0) return;
    NSIndexPath *last = [NSIndexPath indexPathForItem:lastItem inSection:lastSection];
    [self.collectionView scrollToItemAtIndexPath:last
                                atScrollPosition:UICollectionViewScrollPositionBottom
                                        animated:NO];
}

- (void)openSettings {
    SettingsViewController *vc = [[SettingsViewController alloc] initWithBridge:_bridge];
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:vc];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    [self presentViewController:nav animated:YES completion:nil];
}

// ---------------------------------------------------------------- 骨架

- (ER1ListSectionSpec *)specForSection:(NSInteger)section {
    switch ((LiveSection)section) {
        case LiveSectionConnection: return [ER1ListSectionSpec sectionWithHeader:@"连接" footer:nil];
        case LiveSectionLive: return [ER1ListSectionSpec sectionWithHeader:@"实时数据" footer:nil];
        case LiveSectionFeatures:
            return [ER1ListSectionSpec
                sectionWithHeader:@"功能"
                               footer:@"对外广播：其它设备/App 能按标准心率服务（0x180D）收到你的心率。"];
        case LiveSectionAdvanced:
        default: return [ER1ListSectionSpec sectionWithHeader:@"高级" footer:nil];
    }
}

- (UICollectionViewCompositionalLayout *)makeLayout {
    ER1ListLayoutBuilder *builder = [[ER1ListLayoutBuilder alloc] init];
    __weak typeof(self) weakSelf = self;
    builder.specForSection = ^ER1ListSectionSpec *_Nullable(NSInteger section) {
        __strong typeof(weakSelf) self_ = weakSelf;
        return self_ ? [self_ specForSection:section] : nil;
    };
    builder.itemCountForSection = ^NSInteger(NSInteger section) {
        __strong typeof(weakSelf) self_ = weakSelf;
        return self_ ? [self_ itemCountForSection:section] : 0;
    };
    return [builder buildLayout];
}

- (void)buildCollectionView {
    _collectionView = [[UICollectionView alloc] initWithFrame:CGRectZero collectionViewLayout:[self makeLayout]];
    _collectionView.backgroundColor = [UIColor systemBackgroundColor];
    _collectionView.dataSource = self;
    _collectionView.delegate = self;
    _collectionView.alwaysBounceVertical = YES;
    _collectionView.translatesAutoresizingMaskIntoConstraints = NO;
    [_collectionView registerClass:[UICollectionViewListCell class] forCellWithReuseIdentifier:@"cell"];
    /* 「功能」段有 footer（分组脚注说明），所以 header / footer 必须分别注册；
       只注册 header 会在请求 footer 时抛
       「could not dequeue a view of kind: UICollectionElementKindSectionFooter with identifier header」。 */
    [_collectionView registerClass:[UICollectionViewListCell class]
        forSupplementaryViewOfKind:UICollectionElementKindSectionHeader
               withReuseIdentifier:@"header"];
    [_collectionView registerClass:[UICollectionViewListCell class]
        forSupplementaryViewOfKind:UICollectionElementKindSectionFooter
               withReuseIdentifier:@"footer"];
    [self.view addSubview:_collectionView];
    [NSLayoutConstraint activateConstraints:@[
        [_collectionView.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [_collectionView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [_collectionView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [_collectionView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];
}

- (void)contentSizeCategoryDidChange:(NSNotification *)note {
    _collectionView.collectionViewLayout = [self makeLayout];
    [_collectionView reloadData];
}

// ---------------------------------------------------------------- 数据

- (BOOL)isConnected {
#if TARGET_OS_SIMULATOR
    if (_demoLive) return YES;
#endif
    return [[_bridge deviceCardInfo][@"connected"] boolValue];
}

- (BOOL)isConnecting {
    /* 正在扫描/连接（还没连上）—— 按钮要显示「连接中…」+ 转圈 */
    BOOL connecting = [[_bridge deviceCardInfo][@"connecting"] boolValue];
    if (!connecting && _bridge.isRunning && ![self isConnected]) connecting = YES;
#if TARGET_OS_SIMULATOR
    if (_demoLive) return NO;
#endif
    return connecting;
}

- (NSString *)deviceName {
    NSString *name = [_bridge deviceCardInfo][@"name"];
    if (name.length > 0) return name;
#if TARGET_OS_SIMULATOR
    if (_demoLive) return @"ER1 0300";
#endif
    return @"ER1";
}

- (int)hrValue {
    if (_demoLive && _bridge.lastHr == 0) return 72;   /* 仅模拟器 demo 截图 */
    return _bridge.lastHr;
}
- (double)rrValue {
    if (_demoLive && _bridge.lastRrMs <= 0) return 833;
    return _bridge.lastRrMs;
}
- (double)rmssdValue {
    if (_demoLive && _bridge.rmssd <= 0) return 41;
    return _bridge.rmssd;
}
- (int)batteryValue {
    if (_demoLive && _bridge.battery <= 0) return 94;
    if (![self isConnected]) return -1;   /* 未连接：电量显示 — */
    return _bridge.battery;
}

/* 连接卡的状态文案：已连接 / 未连接 / 连接中… */
- (NSString *)connectionStatusText {
    if ([self isConnected]) return @"已连接";
    if ([self isConnecting]) return @"连接中…";
    return @"未连接";
}

- (UIColor *)connectionStatusColor {
    if ([self isConnected]) return ER1HighContrastColor([UIColor systemGreenColor]);
    if ([self isConnecting]) return [UIColor systemBlueColor];
    return [UIColor secondaryLabelColor];
}

- (void)refresh {
    BOOL connected = [self isConnected];
    BOOL running = _bridge.isRunning;

    _hrsSwitch.on = _bridge.bridgeEnabled;
    /* 授权请求在飞时先别改开关，等回调再定；平时按持久化值同步。 */
    if (!_healthAuthorizing) _healthSwitch.on = [HealthKitWriter shared].writesHeartbeatSeries;
    _healthSwitch.enabled = YES;

    [self updateConnectButton];

    /* 只在内容真正变化时 reload，避免打断滚动/开关动画/VoiceOver（H8）。
       健康权限状态也进指纹：用户去系统设置开完权限回来，引导行要消失。 */
    NSString *fp = [NSString stringWithFormat:@"%@|%d|%d|%d|%d|%.0f|%.0f|%d|%d|%d|%d|%d|%@",
                    [self deviceName], [self batteryValue], (int)running, (int)connected,
                    [self isConnecting], [self rrValue], [self rmssdValue], [self hrValue],
                    (int)_bridge.bridgeEnabled, (int)[HealthKitWriter shared].writesHeartbeatSeries,
                    (int)[self healthPermissionDenied], (int)[self isConnected],
                    [self measurementText]];
    if (![fp isEqualToString:_lastFingerprint]) {
        _lastFingerprint = fp;
        /* 用户正在滚/惯性滚动时 reloadData 会打断滚动（真机表现为「跳两下」）；
           先记 pending，等滚动结束再刷新。 */
        if (_collectionView.isDragging || _collectionView.isDecelerating) {
            _refreshPending = YES;
        } else {
            _refreshPending = NO;
            [_collectionView reloadData];
        }
    }
}

- (void)scrollViewDidEndDragging:(UIScrollView *)scrollView willDecelerate:(BOOL)decelerate {
    if (!decelerate && _refreshPending) {
        _refreshPending = NO;
        [self refresh];
    }
}

- (void)scrollViewDidEndDecelerating:(UIScrollView *)scrollView {
    if (_refreshPending) {
        _refreshPending = NO;
        [self refresh];
    }
}

// ---------------------------------------------------------------- 连接按钮

- (void)connectTapped {
    /* 按钮语义：运行中=停 / 未运行=启。连接中（扫描/连接）点它也是取消，
       不会出现「扫不到设备 → 永远连接中… → 没按钮可按」。 */
    if (_bridge.isRunning) {
        [_bridge stop];
    } else {
        [_bridge start];
    }
}

/* 系统按钮三态：filled（蓝底下白字）/ filled+Danger（红）/ gray + 转圈。
   坑：configuration 是值语义，改完 base*Color 必须**重新赋值**给 button。 */
- (void)applyConnectButtonTitle:(NSString *)title
                          style:(ConnectPillStyle)style
                        spinner:(BOOL)spinner
                        enabled:(BOOL)enabled {
    UIButtonConfiguration *config = (style == ConnectPillStyleGray)
                                        ? [UIButtonConfiguration grayButtonConfiguration]
                                        : [UIButtonConfiguration filledButtonConfiguration];
    config.title = title;
    config.cornerStyle = UIButtonConfigurationCornerStyleMedium;
    config.showsActivityIndicator = spinner;
    if (style == ConnectPillStyleDanger) {
        config.baseBackgroundColor = [UIColor systemRedColor];
        config.baseForegroundColor = [UIColor whiteColor];
    } else if (style == ConnectPillStyleFilled) {
        config.baseBackgroundColor = [UIColor systemBlueColor];
        config.baseForegroundColor = [UIColor whiteColor];
    }
    _connectButton.configuration = config;   /* ← 必须重新赋值，否则样式不刷新 */
    _connectButton.enabled = enabled;
    _connectButton.accessibilityTraits = enabled ? UIAccessibilityTraitButton
                                                 : (UIAccessibilityTraitButton | UIAccessibilityTraitNotEnabled);
    _connectButton.accessibilityLabel = title;
}

- (void)updateConnectButton {
    BOOL connected = [self isConnected];
    BOOL connecting = [self isConnecting];
    if (connecting && !connected) {
        /* 连接中：灰底 + 系统转圈；仍可点（轻点=取消），避免卡在「连接中…」没路可退 */
        [self applyConnectButtonTitle:@"连接中…" style:ConnectPillStyleGray spinner:YES enabled:YES];
        _connectButton.accessibilityHint = @"正在连接 ER1，轻点取消";
        return;
    }
    if (connected) {
        [self applyConnectButtonTitle:@"断开" style:ConnectPillStyleDanger spinner:NO enabled:YES];
        _connectButton.accessibilityHint = @"断开并停止 ER1 连接";
        return;
    }
    [self applyConnectButtonTitle:@"连接" style:ConnectPillStyleFilled spinner:NO enabled:YES];
    _connectButton.accessibilityHint = @"连接 ER1";
}

// ---------------------------------------------------------------- 开关

- (void)hrsChanged {
    _bridge.bridgeEnabled = _hrsSwitch.on;
    [Log info:@"主页：对外广播心率 %@", _hrsSwitch.on ? @"开" : @"关"];
    [self refresh];
}

- (void)healthChanged {
    BOOL on = _healthSwitch.on;
    HealthKitWriter *writer = [HealthKitWriter shared];
    if (!on) {
        writer.writesHeartbeatSeries = NO;
        [Log info:@"主页：写入健康 关"];
        [self refresh];
        return;
    }
    if (![writer isAvailable]) {
        /* iPad 无 Health / 模拟器：明确告知，开关回弹（不能"点了没反应"）。 */
        writer.writesHeartbeatSeries = NO;
        [self collapseHealthSwitch];
        [self showHealthPermissionAlertWithMessage:@"这台设备不能写入健康数据。"];
        return;
    }
    switch ([writer writeAuthorizationStatus]) {
        case ER1HealthWriteStatusAuthorized:
            /* 系统权限早就给了：直接开，不要再走 requestAuthorization（它不会再弹框） */
            writer.writesHeartbeatSeries = YES;
            [Log info:@"主页：写入健康 开（系统已授权）"];
            [self refresh];
            return;
        case ER1HealthWriteStatusDenied:
            /* 已经拒绝过：requestAuthorization 不弹框也不回调 → 只能引导去设置 */
            writer.writesHeartbeatSeries = NO;
            [self collapseHealthSwitch];
            [self showHealthPermissionAlertWithMessage:
                      @"之前拒绝过健康数据写入。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开权限。"];
            return;
        case ER1HealthWriteStatusNotDetermined:
        case ER1HealthWriteStatusUnavailable:
        default:
            break;
    }
    /* 未决定：请求权限（系统只在第一次弹框）。飞行中冻结开关，避免 1s refresh 把它拨回去。 */
    _healthAuthorizing = YES;
    __weak typeof(self) weakSelf = self;
    [writer requestAuthorizationWithCompletion:^(BOOL granted, NSError *error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        self_->_healthAuthorizing = NO;
        writer.writesHeartbeatSeries = granted;
        [self_ refresh];
        if (granted) {
            [Log info:@"主页：写入健康 开（刚授权）"];
            return;
        }
        [self_ collapseHealthSwitch];
        NSString *message = error.localizedDescription.length > 0
                                ? error.localizedDescription
                                : @"未获得健康数据写入权限。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开。";
        [self_ showHealthPermissionAlertWithMessage:message];
    }];
}

/* 开关回弹（系统动画），并停在「关」 */
- (void)collapseHealthSwitch {
    _healthSwitch.on = NO;
    [_healthSwitch setOn:NO animated:YES];
}

- (void)showHealthPermissionAlertWithMessage:(NSString *)message {
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"未获得健康数据权限"
                                                                  message:message
                                                           preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"去设置"
                                             style:UIAlertActionStyleDefault
                                           handler:^(UIAlertAction *action) {
                                               NSURL *url = [NSURL URLWithString:UIApplicationOpenSettingsURLString];
                                               if (url != nil &&
                                                   [[UIApplication sharedApplication] canOpenURL:url]) {
                                                   [[UIApplication sharedApplication] openURL:url
                                                                                      options:@{}
                                                                            completionHandler:nil];
                                               }
                                           }]];
    [alert addAction:[UIAlertAction actionWithTitle:@"好" style:UIAlertActionStyleCancel handler:nil]];
    [self presentViewController:alert animated:YES completion:nil];
}

- (void)chooseNameSubstring {
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"ER1 名称匹配"
                                                                  message:@"填写设备广播名里的子串（默认 ER1）"
                                                           preferredStyle:UIAlertControllerStyleAlert];
    [alert addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = self->_bridge.nameSubstring;
        field.placeholder = @"ER1";
        field.autocapitalizationType = UITextAutocapitalizationTypeAllCharacters;
        field.accessibilityLabel = @"ER1 名称匹配";
    }];
    [alert addAction:[UIAlertAction actionWithTitle:@"取消" style:UIAlertActionStyleCancel handler:nil]];
    [alert addAction:[UIAlertAction actionWithTitle:@"保存"
                                             style:UIAlertActionStyleDefault
                                           handler:^(UIAlertAction *action) {
                                               NSString *text = alert.textFields.firstObject.text;
                                               self->_bridge.nameSubstring = text.length > 0 ? text : @"ER1";
                                               [self.collectionView reloadData];
                                           }]];
    [self presentViewController:alert animated:YES completion:nil];
}

// ---------------------------------------------------------------- 测量状态文案

- (NSString *)measurementText {
    if (![self isConnected]) return @"未连接";
#if TARGET_OS_SIMULATOR
    /* 截图用：模拟器 demo 注入下没有真实 0x03 流，按「测量中」渲染，避免大号 HR 旁边写「未开始」 */
    if (_demoLive) return @"测量中 · RR 实时";
#endif
    if (!_bridge.isRunning) return @"已连接 · 未开始";
    if (!_bridge.contact) return @"未贴合 · 检查电极";
    switch (_bridge.mode) {
        case BridgeModeStreaming: return @"测量中 · RR 实时";
        case BridgeModeDegraded: return @"降级 · 仅心率";
        default: return _bridge.modeText ?: @"测量中";
    }
}

- (NSString *)measurementSymbol {
    if (![self isConnected]) return @"bolt.slash";
#if TARGET_OS_SIMULATOR
    if (_demoLive) return @"waveform.path.ecg";
#endif
    if (!_bridge.isRunning) return @"pause.circle";
    if (!_bridge.contact) return @"hand.raised";
    return @"waveform.path.ecg";
}

- (UIColor *)measurementColor {
    if (![self isConnected]) return [UIColor secondaryLabelColor];
#if TARGET_OS_SIMULATOR
    if (_demoLive) return ER1HighContrastColor([UIColor systemGreenColor]);
#endif
    if (!_bridge.isRunning) return [UIColor systemBlueColor];
    if (!_bridge.contact) return [UIColor systemOrangeColor];
    return [UIColor systemGreenColor];
}

// ---------------------------------------------------------------- UICollectionViewDataSource

- (NSInteger)numberOfSectionsInCollectionView:(UICollectionView *)collectionView {
    return LiveSectionCount;
}

/* 只有「明确被系统拒绝」时才多显示一行引导；
   未决定 / 已授权 / 本机没有 HealthKit 都不加（避免"没权限"横幅一直挂着）。 */
- (BOOL)healthPermissionDenied {
    return [[HealthKitWriter shared] writeAuthorizationStatus] == ER1HealthWriteStatusDenied;
}

- (NSInteger)itemCountForSection:(NSInteger)section {
    switch ((LiveSection)section) {
        case LiveSectionConnection: return 3;                    /* 设备 / 电量 / 连接按钮 */
        case LiveSectionLive: return 4;                          /* HR / RR / RMSSD / 测量状态 */
        case LiveSectionFeatures: return [self healthPermissionDenied] ? 3 : 2; /* HRS / 健康 / 引导行 */
        case LiveSectionAdvanced:
        default: return 1;                                       /* ER1 名称匹配 */
    }
}

- (NSInteger)collectionView:(UICollectionView *)collectionView numberOfItemsInSection:(NSInteger)section {
    return [self itemCountForSection:section];
}

- (__kindof UICollectionViewCell *)collectionView:(UICollectionView *)collectionView
                           cellForItemAtIndexPath:(NSIndexPath *)indexPath {
    UICollectionViewListCell *cell =
        (UICollectionViewListCell *)[collectionView dequeueReusableCellWithReuseIdentifier:@"cell" forIndexPath:indexPath];
    ER1PrepareListCell(cell);
    switch ((LiveSection)indexPath.section) {
        case LiveSectionConnection: [self configureConnectionCell:cell row:indexPath.item]; break;
        case LiveSectionLive: [self configureLiveCell:cell row:indexPath.item]; break;
        case LiveSectionFeatures: [self configureFeatureCell:cell row:indexPath.item]; break;
        case LiveSectionAdvanced:
        default: [self configureAdvancedCell:cell]; break;
    }
    return cell;
}

- (UICollectionReusableView *)collectionView:(UICollectionView *)collectionView
           viewForSupplementaryElementOfKind:(NSString *)kind
                                 atIndexPath:(NSIndexPath *)indexPath {
    ER1ListSectionSpec *spec = [self specForSection:indexPath.section];
    BOOL header = [kind isEqualToString:UICollectionElementKindSectionHeader];
    UICollectionViewListCell *cell = (UICollectionViewListCell *)[collectionView
        dequeueReusableSupplementaryViewOfKind:kind
                           withReuseIdentifier:(header ? @"header" : @"footer")
                                  forIndexPath:indexPath];
    if (header) {
        ER1ApplyGroupedHeader(cell, spec.headerText);
    } else {
        ER1ApplyGroupedFooter(cell, spec.footerText);
    }
    return cell;
}

// ---------------------------------------------------------------- 行配置：连接

- (void)configureConnectionCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (row == ConnectRowDevice) {
        NSString *name = [self deviceName];
        NSString *status = [self connectionStatusText];
        UIListContentConfiguration *content = ER1ValueRow(name, status);
        content.secondaryTextProperties.color = [self connectionStatusColor];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = name;
        cell.accessibilityValue = status;
        return;
    }
    if (row == ConnectRowBattery) {
        int battery = [self batteryValue];
        NSString *value = battery >= 0 ? [NSString stringWithFormat:@"%d%%", battery] : @"—";
        UIListContentConfiguration *content = ER1ValueRow(@"电量", value);
        content.secondaryTextProperties.color = (battery >= 0 && battery < 20) ? [UIColor systemOrangeColor]
                                                                             : [UIColor secondaryLabelColor];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = @"电量";
        cell.accessibilityValue = value;
        return;
    }
    /* 整行系统按钮：已连接 → 红「断开」；连接中 → 灰+转圈「连接中…」；未连接 → 蓝「连接」 */
    [self updateConnectButton];
    ER1HostViewInCellInsets(cell, _connectButton, NSDirectionalEdgeInsetsMake(6.0, 16.0, 6.0, 16.0));
    cell.isAccessibilityElement = NO;
    cell.accessibilityElements = @[ _connectButton ];
}

// ---------------------------------------------------------------- 行配置：实时数据

- (void)configureLiveCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (row == LiveRowHeartRate) {
        int hr = [self hrValue];
        UIListContentConfiguration *content = [UIListContentConfiguration subtitleCellConfiguration];
        content.text = hr > 0 ? [NSString stringWithFormat:@"%d", hr] : @"—";
        if (hr > 0) {
            /* 大号等宽数字（HR 72pt bold），Dynamic Type 全档不设 cap */
            content.textProperties.font = [[UIFontMetrics metricsForTextStyle:UIFontTextStyleLargeTitle]
                scaledFontForFont:[UIFont monospacedDigitSystemFontOfSize:72 weight:UIFontWeightBold]];
        } else {
            /* 无数据：小号 secondary 破折号，不渲染 72pt 白条 */
            content.textProperties.font = [UIFont preferredFontForTextStyle:UIFontTextStyleTitle2];
            content.textProperties.color = [UIColor secondaryLabelColor];
        }
        content.secondaryText = hr > 0 ? @"bpm · 实时心率" : @"暂无数据";
        content.secondaryTextProperties.font = [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline];
        content.secondaryTextProperties.color = [UIColor secondaryLabelColor];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = hr > 0 ? [NSString stringWithFormat:@"实时心率 %d bpm", hr] : @"实时心率暂无数据";
        return;
    }
    if (row == LiveRowRR || row == LiveRowRMSSD) {
        NSString *title = row == LiveRowRR ? @"RR 间期" : @"RMSSD";
        double value = row == LiveRowRR ? [self rrValue] : [self rmssdValue];
        NSString *text = value > 0 ? [NSString stringWithFormat:@"%.0f ms", value] : @"—";
        UIListContentConfiguration *content = ER1ValueRow(title, text);
        content.secondaryTextProperties.font = [[UIFontMetrics metricsForTextStyle:UIFontTextStyleBody]
            scaledFontForFont:[UIFont monospacedDigitSystemFontOfSize:17 weight:UIFontWeightSemibold]];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = [NSString stringWithFormat:@"%@ %@", title, text];
        return;
    }
    /* 测量状态（一行文案 + 语义色 + SF Symbol） */
    UIColor *color = [self measurementColor];
    UIListContentConfiguration *content = ER1ValueRow(@"状态", [self measurementText]);
    content.secondaryTextProperties.color = color;
    content.image = [UIImage systemImageNamed:[self measurementSymbol]];
    content.imageProperties.tintColor = color;
    content.imageProperties.maximumSize = CGSizeMake(22, 22);
    cell.contentConfiguration = content;
    cell.accessibilityLabel = [NSString stringWithFormat:@"状态：%@", [self measurementText]];
}

// ---------------------------------------------------------------- 行配置：功能

- (void)configureFeatureCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (row == 0) {
        UIListContentConfiguration *content = ER1ValueRow(@"对外广播心率（HRS）", nil);
        cell.contentConfiguration = content;
        [_hrsSwitch removeTarget:self action:@selector(hrsChanged) forControlEvents:UIControlEventValueChanged];
        [_hrsSwitch addTarget:self action:@selector(hrsChanged) forControlEvents:UIControlEventValueChanged];
        ER1SetTrailingCustomView(cell, _hrsSwitch);
        cell.isAccessibilityElement = NO;
        cell.accessibilityElements = @[ _hrsSwitch ];
        return;
    }
    if (row == 1) {
        UIListContentConfiguration *content = ER1ValueRow(@"写入健康 App（HR/SDNN/HRV）", nil);
        cell.contentConfiguration = content;
        /* cell 复用后仍必须绑定 target —— 每次 configure 都重新挂一次
           （先 remove 再 add，保证同一个开关对象只有一条 target 链，不会重复触发）。 */
        [_healthSwitch removeTarget:self action:@selector(healthChanged) forControlEvents:UIControlEventValueChanged];
        [_healthSwitch addTarget:self action:@selector(healthChanged) forControlEvents:UIControlEventValueChanged];
        ER1SetTrailingCustomView(cell, _healthSwitch);
        cell.isAccessibilityElement = NO;
        cell.accessibilityElements = @[ _healthSwitch ];
        return;
    }
    UIListContentConfiguration *content = ER1SubtitleRow(@"未获得健康数据权限",
                                                         @"到「设置 › 隐私与安全性 › 健康」里开启写入");
    content.textProperties.color = [UIColor secondaryLabelColor];
    cell.contentConfiguration = content;
    cell.accessibilityLabel = @"未获得健康数据权限，到系统设置里开启写入";
}

- (void)configureAdvancedCell:(UICollectionViewListCell *)cell {
    NSString *value = _bridge.nameSubstring ?: @"ER1";
    UIListContentConfiguration *content = ER1ValueRow(@"ER1 名称匹配", value);
    cell.contentConfiguration = content;
    ER1SetTrailingDisclosure(cell);
    cell.accessibilityLabel = [NSString stringWithFormat:@"ER1 名称匹配 %@", value];
    cell.accessibilityTraits |= UIAccessibilityTraitButton;
}

// ---------------------------------------------------------------- 交互

- (BOOL)collectionView:(UICollectionView *)collectionView shouldHighlightItemAtIndexPath:(NSIndexPath *)indexPath {
    return indexPath.section == LiveSectionAdvanced;
}

- (void)collectionView:(UICollectionView *)collectionView didSelectItemAtIndexPath:(NSIndexPath *)indexPath {
    [collectionView deselectItemAtIndexPath:indexPath animated:YES];
    if (indexPath.section == LiveSectionAdvanced) [self chooseNameSubstring];
}

// ---------------------------------------------------------------- BridgeControllerDelegate

- (void)bridgeDidUpdate:(BridgeController *)c {
    [self refresh];
}

@end
