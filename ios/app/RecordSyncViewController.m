/* RecordSyncViewController.m —— 「记录」页（#40 UX **v24** / HIG H2）
 *
 * 结构（**全部系统 grouped list**：UICollectionView + UICollectionLayoutListConfiguration
 *       (.insetGrouped) + UICollectionViewListCell + UIListContentConfiguration；
 *       section 背景/10pt 圆角/分隔线由系统提供，见 ER1ListKit）：
 *
 *   1 设备    ER1 0300 ＋ 已连接 / 未连接 · 电量 · [断开(红) / 连接(蓝)]
 *   2 同步    「2 条未同步」/「上次同步 今天 23:10」 + [同步]（filled 蓝）
 *             footer「从 ER1 传到手机」
 *   3 上传    「1 条未上传」/「共 4.6 MB」 + [上传]（filled 蓝）
 *             footer「从手机传到云端」
 *   4 记录    RID（等宽单行）+ meta「2026-10-18 23:02 · 24 小时 · 11.2 MB」
 *             ＋ 状态（UICellAccessoryLabel：已上传/未上传/未同步/同步中/上传中/同步失败/上传失败）
 *
 * 一卡一概念（v5 §3）：设备=名词，同步/上传=动词+它的输入，记录=被操作的对象列表。
 * 术语只有两个方向：**同步 = ER1 → 手机**，**上传 = 手机 → 云端**。
 *
 * v24 用户反馈（逐条）：
 *   B —— 按钮必须是系统按钮：filled（蓝底白字）/ 断开（红底白字）/ 停止（gray），高 46pt，
 *        cornerStyle .medium，系统按压 dim；改完 config 必须**重新赋值** button.configuration。
 *   C —— 记录页改用系统 grouped list：删掉 26pt 手绘卡片、自绘 header/footer、自绘 chip。
 *
 * **不做**（v5 §7.3 明确删除）：统计行（设备3·本机2·已上传1）、「同一 RID 只显示一条…」
 * footer、「ER1 已清理」/「建议尽快传输」、记录页的「自动同步」开关（只在设置页）。
 *
 * 无障碍：
 *   * 状态标签在常规字号走系统 UICellAccessoryLabel（iOS 16+）；旧系统/AX 档并进
 *     secondary 行首的彩色文字 —— AX5 时不挤内容列（v15 P1）。
 *   * 状态文字 + 语义色双通道；浅色下取 High-Contrast 变体（ER1HighContrastColor）。
 *   * 行高全部自适应；文案全是 preferredFont / UIFontMetrics（H5）。
 * Nav: large title「记录」+ 右上 ⚙︎（设置）；下拉刷新只 LIST（不发 0xF2）。
 */

#import "RecordSyncViewController.h"

#import "BridgeController.h"
#import "ER1ListKit.h"
#import "Log.h"
#import "SettingsViewController.h"
#if DEBUG
#import "UIDemoState.h"
#endif

typedef NS_ENUM(NSInteger, RecordSection) {
    RecordSectionDevice = 0,
    RecordSectionSync,
    RecordSectionUpload,
    RecordSectionRecords,
};

/* v24（B）：按钮只有三种系统样式，别再加自定义变体。 */
typedef NS_ENUM(NSInteger, RecordPillStyle) {
    RecordPillStyleFilled = 0, /* 正常动作：filled 蓝底白字 */
    RecordPillStyleFilledDanger, /* 断开：filled 红底白字 */
    RecordPillStyleGray, /* 停止/次要动作：gray 灰底 */
};

/* ---------------------------------------------------------------- 纯展示 helper */

/** 大小：0 → "—"（未知不写 0 KB） */
static NSString *ER1SizeText(unsigned long long bytes) {
    if (bytes == 0) return @"—";
    if (bytes >= (1ull << 20)) return [NSString stringWithFormat:@"%.1f MB", (double)bytes / 1048576.0];
    return [NSString stringWithFormat:@"%llu KB", bytes / 1024];
}

/** 时长：小时/分钟，0 → "—" */
static NSString *ER1DurationText(double hours) {
    if (hours <= 0.0) return @"—";
    if (hours >= 1.0) return [NSString stringWithFormat:@"%.0f 小时", hours];
    return [NSString stringWithFormat:@"%.0f 分钟", MAX(1.0, hours * 60.0)];
}

/** RID = `R` + YYYYMMDDHHMMSS → 「YYYY-MM-DD HH:mm」；解不出来返回 nil（上层写 "—"）。 */
static NSString *ER1RecordDateText(NSString *rid) {
    if (rid.length < 15 || ![rid hasPrefix:@"R"]) return nil;
    NSString *digits = [rid substringWithRange:NSMakeRange(1, 14)];
    static NSCharacterSet *nonDigits;
    static dispatch_once_t onceChars;
    dispatch_once(&onceChars, ^{
        nonDigits = [[NSCharacterSet decimalDigitCharacterSet] invertedSet];
    });
    if ([digits rangeOfCharacterFromSet:nonDigits].location != NSNotFound) return nil;
    NSDateComponents *c = [[NSDateComponents alloc] init];
    c.year = [[digits substringWithRange:NSMakeRange(0, 4)] integerValue];
    c.month = [[digits substringWithRange:NSMakeRange(4, 2)] integerValue];
    c.day = [[digits substringWithRange:NSMakeRange(6, 2)] integerValue];
    c.hour = [[digits substringWithRange:NSMakeRange(8, 2)] integerValue];
    c.minute = [[digits substringWithRange:NSMakeRange(10, 2)] integerValue];
    c.second = [[digits substringWithRange:NSMakeRange(12, 2)] integerValue];
    if (c.year < 2000 || c.year > 2100 || c.month < 1 || c.month > 12 || c.day < 1 || c.day > 31) return nil;
    static NSCalendar *cal;
    static NSDateFormatter *fmt;
    static dispatch_once_t onceFormatter;
    dispatch_once(&onceFormatter, ^{
        cal = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
        fmt = [[NSDateFormatter alloc] init];
        fmt.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
        fmt.calendar = cal;
        fmt.dateFormat = @"yyyy-MM-dd HH:mm";
    });
    NSDate *date = [cal dateFromComponents:c];
    return date != nil ? [fmt stringFromDate:date] : nil;
}

@interface RecordSyncViewController () <UICollectionViewDataSource, UICollectionViewDelegate>

@property (nonatomic, strong) BridgeController *bridge;
@property (nonatomic, strong) UICollectionView *collectionView;
@property (nonatomic, strong) UIButton *connectButton;
@property (nonatomic, strong) UIButton *syncButton;
@property (nonatomic, strong) UIButton *syncStopButton;
@property (nonatomic, strong) UIButton *uploadButton;
@property (nonatomic, strong) UIButton *uploadStopButton;
@property (nonatomic, strong) UIProgressView *syncProgressView;
@property (nonatomic, strong) UIProgressView *uploadProgressView;
@property (nonatomic, strong) UIBarButtonItem *settingsItem;
@property (nonatomic, strong) NSDictionary *device;
@property (nonatomic, strong) NSDictionary *sync;
@property (nonatomic, strong) NSArray<NSDictionary *> *records;
@property (nonatomic, strong) NSTimer *timer;
@property (nonatomic, copy) NSString *lastFingerprint;
@property (nonatomic, assign) BOOL presentedSettings;

/* 每次 refresh 算好的两段「视图模型」（configure 只读这些，不再各自推导状态） */
@property (nonatomic, copy) NSString *syncTitle;
@property (nonatomic, copy) NSString *syncSubtitle;
@property (nonatomic, copy) NSString *syncPercent;
@property (nonatomic, assign) float syncProgress; /* <0 = 不显示进度行 */
@property (nonatomic, copy) NSString *syncButtonTitle;
@property (nonatomic, assign) BOOL syncButtonStops; /* YES = 停止（gray） */
@property (nonatomic, assign) BOOL syncFailed;
@property (nonatomic, copy) NSString *uploadTitle;
@property (nonatomic, copy) NSString *uploadSubtitle;
@property (nonatomic, copy) NSString *uploadPercent;
@property (nonatomic, assign) float uploadProgress; /* <0 = 不显示进度行 */
@property (nonatomic, copy) NSString *uploadButtonTitle;
@property (nonatomic, assign) BOOL uploadButtonStops;
@property (nonatomic, assign) BOOL uploadNeedsSettings;

@end

@implementation RecordSyncViewController

- (instancetype)initWithBridge:(BridgeController *)bridge {
    self = [super initWithNibName:nil bundle:nil];
    if (self) {
        _bridge = bridge;
    }
    return self;
}

- (instancetype)init {
    return [self initWithNibName:nil bundle:nil];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"记录";
    self.navigationItem.largeTitleDisplayMode = UINavigationItemLargeTitleDisplayModeAlways;
    self.view.backgroundColor = [UIColor systemBackgroundColor];
    self.settingsItem = [[UIBarButtonItem alloc] initWithImage:[UIImage systemImageNamed:@"gearshape"]
                                                         style:UIBarButtonItemStylePlain
                                                        target:self
                                                        action:@selector(openSettings)];
    self.settingsItem.accessibilityLabel = @"设置";
    self.navigationItem.rightBarButtonItem = self.settingsItem;

    [self buildControls];
    [self buildCollectionView];
    [self refresh];
    __weak typeof(self) weakSelf = self;
    _timer = [NSTimer scheduledTimerWithTimeInterval:2.0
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
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)viewSafeAreaInsetsDidChange {
    [super viewSafeAreaInsetsDidChange];
    [self viewDidLayoutSubviews];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    /* iOS 26 悬浮 tab bar 不占 safe area：按实际重叠像素补 contentInset（+16 余量），
       保证滚动到底时最后一行 + footer 完整可见（v24：原先固定用 tabBar.frame.height，
       底部还会被悬浮条压住一行）。 */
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
    self.navigationItem.title = @"记录";
    self.navigationItem.largeTitleDisplayMode = UINavigationItemLargeTitleDisplayModeAlways;
    [_bridge uiRefresh];
    [self refresh];
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
#if TARGET_OS_SIMULATOR
    if (!_presentedSettings && [[NSProcessInfo processInfo].environment[@"ER1_SIM_OPEN_SETTINGS"] isEqualToString:@"1"]) {
        _presentedSettings = YES;
        [self openSettings];
    }
    /* 截图用（仅模拟器 DEBUG 包）：滚到底看记录行 + 阶段 chip */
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

// ---------------------------------------------------------------- 控件（系统配置）

- (UIButton *)pillWithTitle:(NSString *)title
              configuration:(UIButtonConfiguration *)configuration
                     action:(SEL)action {
    return ER1PillButton(title, configuration, self, action);
}

- (void)applyPill:(UIButton *)button
            title:(NSString *)title
            style:(RecordPillStyle)style {
    [self applyPill:button title:title style:style spinner:NO enabled:YES];
}

/* v27（用户原话）：「点了连接之后，最起码应该变灰加上转圈图标变成连接中吧」。
   spinner 用 UIButton.Configuration.showsActivityIndicator（系统按钮自带的活动指示器），
   配合 gray 样式 + disabled，就是 iOS 原生的「连接中…」按钮，不用自绘 UIActivityIndicatorView。 */
- (void)applyPill:(UIButton *)button
            title:(NSString *)title
            style:(RecordPillStyle)style
          spinner:(BOOL)spinner
          enabled:(BOOL)enabled {
    /* v24（B）：用户原话「现在也不是红色啊，也没有背景，手感一样和啥都没点到一样」。
       回到**系统 UIButton.Configuration**：filled（蓝底白字）/ filled+红（断开）/
       gray（停止）。不画背景、不加 layer、不加手势 —— 按压 dim 由系统给。
       坑：configuration 是值语义，改完 base*Color 必须**重新赋值**给 button，
       直接改 button.configuration.baseForegroundColor 是不生效的。 */
    UIButtonConfiguration *config = (style == RecordPillStyleGray)
                                        ? [UIButtonConfiguration grayButtonConfiguration]
                                        : [UIButtonConfiguration filledButtonConfiguration];
    config.title = title;
    config.cornerStyle = UIButtonConfigurationCornerStyleMedium;
    config.showsActivityIndicator = spinner;
    if (style == RecordPillStyleFilledDanger) {
        config.baseBackgroundColor = [UIColor systemRedColor];
        config.baseForegroundColor = [UIColor whiteColor];
    } else if (style == RecordPillStyleFilled) {
        config.baseBackgroundColor = [UIColor systemBlueColor];
        config.baseForegroundColor = [UIColor whiteColor];
    }
    button.configuration = config;   /* ← 必须重新赋值，否则样式不刷新 */
    button.enabled = enabled;
    button.accessibilityTraits = enabled ? UIAccessibilityTraitButton
                                         : (UIAccessibilityTraitButton | UIAccessibilityTraitNotEnabled);
    button.accessibilityLabel = title;
}

- (void)buildControls {
    _connectButton = [self pillWithTitle:@"连接"
                          configuration:[UIButtonConfiguration filledButtonConfiguration]
                                 action:@selector(connectTapped)];
    _syncButton = [self pillWithTitle:@"同步"
                       configuration:[UIButtonConfiguration filledButtonConfiguration]
                              action:@selector(syncTapped)];
    _syncStopButton = [self pillWithTitle:@"停止"
                           configuration:[UIButtonConfiguration grayButtonConfiguration]
                                  action:@selector(syncStopTapped)];
    _uploadButton = [self pillWithTitle:@"上传"
                         configuration:[UIButtonConfiguration filledButtonConfiguration]
                                action:@selector(uploadTapped)];
    _uploadStopButton = [self pillWithTitle:@"停止"
                             configuration:[UIButtonConfiguration grayButtonConfiguration]
                                    action:@selector(uploadStopTapped)];

    _syncProgressView = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleDefault];
    _syncProgressView.isAccessibilityElement = YES;
    _syncProgressView.accessibilityLabel = @"同步进度";
    _uploadProgressView = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleDefault];
    _uploadProgressView.isAccessibilityElement = YES;
    _uploadProgressView.accessibilityLabel = @"上传进度";
}

// ---------------------------------------------------------------- 骨架

- (ER1ListSectionSpec *)specForSection:(NSInteger)section {
    switch ((RecordSection)section) {
        case RecordSectionDevice:
            return [ER1ListSectionSpec sectionWithHeader:@"设备" footer:nil];
        case RecordSectionSync:
            return [ER1ListSectionSpec sectionWithHeader:@"同步" footer:@"从 ER1 传到手机"];
        case RecordSectionUpload:
            return [ER1ListSectionSpec sectionWithHeader:@"上传" footer:@"从手机传到云端"];
        case RecordSectionRecords:
            return [ER1ListSectionSpec sectionWithHeader:@"记录" footer:nil];
    }
    return [ER1ListSectionSpec section];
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
    /* v24（C）：section header/footer 用系统 list cell（groupedHeader/groupedFooter），
       不再注册自绘 ER1SectionTextView。 */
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
    UIRefreshControl *refreshControl = [[UIRefreshControl alloc] init];
    [refreshControl addTarget:self action:@selector(pullToRefresh:) forControlEvents:UIControlEventValueChanged];
    _collectionView.refreshControl = refreshControl;
}

- (void)contentSizeCategoryDidChange:(NSNotification *)note {
    (void)note;
    _collectionView.collectionViewLayout = [self makeLayout];
    [_collectionView reloadData];
}

- (BOOL)isAccessibilityTextSize {
    return UIContentSizeCategoryIsAccessibilityCategory(
        self.traitCollection.preferredContentSizeCategory);
}

// ---------------------------------------------------------------- 数据

- (NSDictionary *)recordsDeviceCard {
#if DEBUG
    if ([UIDemoState active]) return [UIDemoState deviceCard];
#endif
    return [_bridge deviceCardInfo];
}

- (NSString *)uploadProblem {
    /* 未配置上传 = Worker 地址/Token 缺失。配置好之后不再显示 banner/提示行。 */
    return _bridge.uploadConfigProblem;
}

- (void)refresh {
    _device = [self recordsDeviceCard];
    _sync = [_bridge recordSyncStatus];
    _records = [_bridge mergedRecords];
    [self recomputeSectionModels];

    NSString *fingerprint = [NSString stringWithFormat:@"%@|%@|%ld|%lu|%@|%d|%d|%@|%@|%d",
                                                       _sync[@"phase"] ?: @"",
                                                       _sync[@"detail"] ?: @"",
                                                       (long)[_sync[@"pending"] integerValue],
                                                       (unsigned long)_records.count,
                                                       [self uploadProblem] ?: @"",
                                                       (int)[self isAccessibilityTextSize],
                                                       (int)(_syncProgress >= 0),
                                                       _syncTitle ?: @"",
                                                       _uploadTitle ?: @"",
                                                       (int)[_device[@"connected"] boolValue] * 2 +
                                                       (int)[_device[@"connecting"] boolValue]];
    if (![fingerprint isEqualToString:_lastFingerprint]) {
        _lastFingerprint = fingerprint;
        CGPoint offset = _collectionView.contentOffset;
        [_collectionView reloadData];
        if (offset.y >= 0 && offset.y <= _collectionView.contentSize.height) _collectionView.contentOffset = offset;
    }
}

- (void)pullToRefresh:(UIRefreshControl *)refreshControl {
    /* v30（用户原话）：「同步中不让下拉是什么意思，直接改成下拉 noop 不就行了，弹个框干嘛」。
       同步进行中下拉 = 什么都不做，转圈立刻收起来，不弹任何框；也不去打扰正在跑的 LIST/回读。 */
    NSString *phase = [_sync[@"phase"] description] ?: @"";
    NSArray<NSString *> *busyPhases = @[ @"listing", @"reading", @"verifying", @"ingesting" ];
    if ([busyPhases containsObject:phase]) {
        [refreshControl endRefreshing];
        return;
    }
    [_bridge refreshCloudRecordsWithCompletion:nil];
    __weak typeof(self) weakSelf = self;
    [_bridge refreshDeviceListWithCompletion:^(NSString *note) {
        dispatch_async(dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) self_ = weakSelf;
            [refreshControl endRefreshing];
            [self_ refresh];
            /* 失败原因也不再弹框（下拉刷新是随手动作，弹框打断太吵）：只记日志。 */
            if (note.length > 0) [Log info:@"记录页：下拉刷新未完成：%@", note];
        });
    }];
}

// ---------------------------------------------------------------- 两段状态推导

- (void)recomputeSectionModels {
    NSString *phase = [_sync[@"phase"] description] ?: @"idle";
    NSArray<NSString *> *syncBusyPhases = @[ @"listing", @"reading", @"verifying", @"ingesting" ];
    BOOL syncBusy = [syncBusyPhases containsObject:phase];
    BOOL uploadBusy = [phase isEqualToString:@"uploading"] || [_sync[@"uploading"] boolValue];
    NSString *syncError = [_sync[@"error"] description] ?: @"";
    NSString *uploadError = [_sync[@"uploadError"] description] ?: @"";
    BOOL uploadFailed = [phase isEqualToString:@"error"] && uploadError.length > 0;
    BOOL syncFailed = [phase isEqualToString:@"error"] && uploadError.length == 0;
    BOOL waitingWiFi = [phase isEqualToString:@"waiting_wifi"];
    double progress = [_sync[@"progress"] doubleValue];
    NSString *lastSyncText = [_sync[@"lastSyncText"] description] ?: @"从未同步";
    NSString *lastUploadText = [_sync[@"lastUploadText"] description] ?: @"从未上传";
    /* 「上次同步 今天 23:10」；从未同步时不能再加前缀（会读成"上次同步 从未同步"） */
    NSString *lastSyncLine = [lastSyncText isEqualToString:@"从未同步"]
                                 ? lastSyncText
                                 : [NSString stringWithFormat:@"上次同步 %@", lastSyncText];
    NSString *lastUploadLine = [lastUploadText isEqualToString:@"从未上传"]
                                   ? lastUploadText
                                   : [NSString stringWithFormat:@"上次上传 %@", lastUploadText];

    /* 数量：只描述「这一段要处理什么」，不是跨段统计（v5 §0-3） */
    NSInteger pendingSync = 0;
    NSInteger pendingUpload = 0;
    unsigned long long uploadBytes = 0;
    for (NSDictionary *record in _records) {
        NSString *status = [record[@"status"] description] ?: @"";
        if ([status isEqualToString:@"pending"] || [status isEqualToString:@"syncing"]) {
            pendingSync += 1;
        } else if ([status isEqualToString:@"synced"] || [status isEqualToString:@"waiting_wifi"] ||
                   [status isEqualToString:@"failed"]) {
            pendingUpload += 1;
            uploadBytes += [record[@"bytes"] unsignedLongLongValue];
        }
    }

    /* ---------------- 同步段 */
    _syncFailed = syncFailed;
    _syncPercent = nil;
    _syncProgress = -1;
    _syncButtonTitle = nil;
    _syncButtonStops = NO;

    if (syncBusy) {
        _syncTitle = @"同步中";
        if (progress >= 0) {
            _syncPercent = [NSString stringWithFormat:@"%d%%", (int)lround(progress * 100.0)];
            _syncProgress = (float)MIN(1.0, MAX(0.0, progress));
        }
        NSInteger total = [_sync[@"fileTotal"] integerValue];
        NSInteger index = [_sync[@"fileIndex"] integerValue];
        if (total > 0 && index > 0) {
            _syncSubtitle = [NSString stringWithFormat:@"第 %ld 条 · 共 %ld 条", (long)MIN(index, total), (long)total];
        } else {
            NSString *detail = [_sync[@"detail"] description];
            _syncSubtitle = detail.length > 0 ? detail : @"检查设备记录…";
        }
        _syncButtonTitle = @"停止";
        _syncButtonStops = YES;
    } else if (syncFailed) {
        _syncTitle = @"同步失败";
        _syncSubtitle = syncError.length > 0 ? syncError : @"与设备的连接中断了";
        _syncButtonTitle = @"重试";
    } else if ([phase isEqualToString:@"blocked_recording"]) {
        /* 「暂停」会让人以为是自己按了暂停；实际是设备正在测量，App 主动等待。 */
        _syncTitle = @"ER1 正在测量";
        _syncSubtitle = @"测量结束后自动同步";
    } else if ([phase isEqualToString:@"blocked_charging"]) {
        _syncTitle = @"充电中，暂停同步";
        NSString *detail = [_sync[@"detail"] description];
        _syncSubtitle = detail.length > 0 ? detail : @"拔掉数据线后自动同步";
        _syncButtonTitle = @"重试";
    } else if ([phase isEqualToString:@"notConnected"]) {
        _syncTitle = pendingSync > 0 ? [NSString stringWithFormat:@"%ld 条未同步", (long)pendingSync]
                                     : @"没有待同步记录";
        _syncSubtitle = pendingSync > 0 ? @"连接 ER1 后开始同步" : lastSyncLine;
    } else if (pendingSync > 0) {
        _syncTitle = [NSString stringWithFormat:@"%ld 条未同步", (long)pendingSync];
        _syncSubtitle = lastSyncLine;
        _syncButtonTitle = @"同步";
    } else {
        _syncTitle = @"没有待同步记录";
        _syncSubtitle = lastSyncLine;
    }

    /* ---------------- 上传段 */
    _uploadTitle = nil;
    _uploadSubtitle = nil;
    _uploadPercent = nil;
    _uploadProgress = -1;
    _uploadButtonTitle = nil;
    _uploadButtonStops = NO;
    _uploadNeedsSettings = NO;

    NSString *problem = [self uploadProblem];
    if (problem.length > 0) {
        _uploadTitle = @"未配置上传";
        _uploadSubtitle = problem;
        _uploadNeedsSettings = YES;
    } else if (uploadBusy) {
        NSUInteger done = (NSUInteger)MAX(0, [_sync[@"uploadDone"] integerValue]);
        NSUInteger total = (NSUInteger)MAX(0, [_sync[@"uploadTotal"] integerValue]);
        _uploadTitle = @"上传中";
        if (total > 0) {
            /* 4/6 → 66%：上传按「已完成的对象数」向下取整，别把刚传完一半的进度报高 */
            _uploadPercent = [NSString stringWithFormat:@"%d%%",
                                                       (int)floor(100.0 * (double)MIN(done, total) / (double)total)];
            _uploadProgress = (float)((double)MIN(done, total) / (double)total);
        }
        unsigned long long bytes = 0;
        NSString *currentRID = [_sync[@"uploadCurrentRID"] description] ?: @"";
        for (NSDictionary *record in _records) {
            if (currentRID.length > 0 && [[record[@"rid"] description] isEqualToString:currentRID]) {
                bytes = [record[@"bytes"] unsignedLongLongValue];
                break;
            }
        }
        if (bytes == 0) bytes = uploadBytes;
        if (total > 0) {
            _uploadSubtitle = [NSString stringWithFormat:@"%lu/%lu 个文件 · %@", (unsigned long)MIN(done, total),
                                                         (unsigned long)total, ER1SizeText(bytes)];
        } else {
            _uploadSubtitle = ER1SizeText(bytes);
        }
        _uploadButtonTitle = @"停止";
        _uploadButtonStops = YES;
    } else if (uploadFailed) {
        _uploadTitle = @"上传失败";
        _uploadSubtitle = uploadError;
        _uploadButtonTitle = @"重试";
    } else if (pendingUpload > 0) {
        _uploadTitle = [NSString stringWithFormat:@"%ld 条未上传", (long)pendingUpload];
        if (waitingWiFi) {
            _uploadSubtitle = [NSString stringWithFormat:@"等待 Wi-Fi · 共 %@", ER1SizeText(uploadBytes)];
        } else {
            _uploadSubtitle = [NSString stringWithFormat:@"共 %@", ER1SizeText(uploadBytes)];
        }
        _uploadButtonTitle = @"上传";
    } else {
        _uploadTitle = @"没有待上传记录";
        _uploadSubtitle = lastUploadLine;
    }
}

// ---------------------------------------------------------------- 动作

- (void)openSettings {
    SettingsViewController *vc = [[SettingsViewController alloc] initWithBridge:_bridge];
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:vc];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    [self presentViewController:nav animated:YES completion:nil];
}

- (void)connectTapped {
    /* v27：按钮语义收敛成「运行中=停 / 未运行=启」，所以连接中（扫描/连接）时点它也是取消，
       不会出现「扫不到设备 → 永远连接中… → 没按钮可按」。
       已连接 → 红「断开」；连接中 → 灰「连接中…」(可点取消)；未连接 → 蓝「连接」。 */
    if (_bridge.isRunning) {
        [_bridge stop];
    } else {
        [_bridge start];
    }
}

- (void)syncTapped {
    if (_syncButtonStops) return; /* 停止走 syncStopTapped */
    NSString *phase = [_sync[@"phase"] description] ?: @"idle";
    if ([phase isEqualToString:@"notConnected"]) {
        [_bridge start];
        return;
    }
    if ([phase isEqualToString:@"blocked_charging"] || [phase isEqualToString:@"blocked_recording"] ||
        [phase isEqualToString:@"error"]) {
        [_bridge retryBlockedSyncNow];
        return;
    }
    [_bridge syncNowManual];
}

- (void)syncStopTapped {
    [_bridge cancelSyncOnly];
}

- (void)uploadTapped {
    /* 「上传」与「重试」是同一个动作：把「未上传」的产物补传一次（不受自动开关约束） */
    [_bridge uploadPendingNow];
}

- (void)uploadStopTapped {
    [_bridge cancelUploadsNow];
}

// ---------------------------------------------------------------- UICollectionViewDataSource

- (NSInteger)numberOfSectionsInCollectionView:(UICollectionView *)collectionView {
    return 4;
}

- (BOOL)showsSyncProgressRow {
    return _syncProgress >= 0;
}

- (BOOL)showsSyncButtonRow {
    return _syncButtonTitle.length > 0;
}

- (BOOL)showsUploadProgressRow {
    return _uploadProgress >= 0;
}

- (BOOL)showsUploadButtonRow {
    return _uploadButtonTitle.length > 0;
}

- (NSInteger)itemCountForSection:(NSInteger)section {
    switch ((RecordSection)section) {
        case RecordSectionDevice:
            return 3; /* 设备名 + 电量 + 整行 pill（重连/连接） */
        case RecordSectionSync:
            return 1 + ([self showsSyncProgressRow] ? 1 : 0) + ([self showsSyncButtonRow] ? 1 : 0);
        case RecordSectionUpload:
            return 1 + ([self showsUploadProgressRow] ? 1 : 0) + ([self showsUploadButtonRow] ? 1 : 0);
        case RecordSectionRecords:
            return _records.count > 0 ? (NSInteger)_records.count : 1;
    }
    return 0;
}

- (NSInteger)collectionView:(UICollectionView *)collectionView numberOfItemsInSection:(NSInteger)section {
    return [self itemCountForSection:section];
}

- (__kindof UICollectionViewCell *)collectionView:(UICollectionView *)collectionView
                           cellForItemAtIndexPath:(NSIndexPath *)indexPath {
    UICollectionViewListCell *cell =
        (UICollectionViewListCell *)[collectionView dequeueReusableCellWithReuseIdentifier:@"cell" forIndexPath:indexPath];
    ER1PrepareListCell(cell);
    switch ((RecordSection)indexPath.section) {
        case RecordSectionDevice:
            [self configureDeviceCell:cell row:indexPath.item];
            break;
        case RecordSectionSync:
            [self configureSyncCell:cell row:indexPath.item];
            break;
        case RecordSectionUpload:
            [self configureUploadCell:cell row:indexPath.item];
            break;
        case RecordSectionRecords:
            [self configureRecordCell:cell row:indexPath.item];
            break;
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

// ---------------------------------------------------------------- 行配置：设备

- (void)configureDeviceCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (row == 0) {
        BOOL connected = [_device[@"connected"] boolValue];
        NSString *name = [_device[@"name"] description];
        if (name.length == 0) name = @"ER1";
        NSString *status = connected ? @"已连接" : @"未连接";
        UIListContentConfiguration *content = ER1ValueRow(name, status);
        content.secondaryTextProperties.color =
            connected ? ER1HighContrastColor([UIColor systemGreenColor]) : [UIColor secondaryLabelColor];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = name;
        cell.accessibilityValue = status;
        return;
    }
    if (row == 1) {
        int battery = [_device[@"battery"] intValue];
        NSString *value = battery >= 0 ? [NSString stringWithFormat:@"%d%%", battery] : @"—";
        UIListContentConfiguration *content = ER1ValueRow(@"电量", value);
        content.secondaryTextProperties.color =
            (battery >= 0 && battery < 20) ? [UIColor systemOrangeColor] : [UIColor secondaryLabelColor];
        cell.contentConfiguration = content;
        cell.accessibilityLabel = @"电量";
        cell.accessibilityValue = value;
        return;
    }
    /* 整行系统按钮：已连接 → 红色「断开」（filled red）；未连接 → 蓝色「连接」（filled blue）。
       颜色/背景都走系统 UIButton.Configuration，按压有系统 dim（v24 B）。 */
    BOOL connected = [_device[@"connected"] boolValue];
    BOOL connecting = [_device[@"connecting"] boolValue];
    /* v27：连接中 → 系统 gray 按钮 + 自带转圈 + 「连接中…」+ disabled（用户原话照做）。
       已连接 → 红底白字「断开」；未连接 → 蓝底白字「连接」。 */
    if (connecting && !connected) {
        [self applyPill:_connectButton
                  title:@"连接中…"
                  style:RecordPillStyleGray
                spinner:YES
                enabled:YES];  /* 仍可点：轻点=取消（stop），避免扫不到设备时卡在「连接中…」没路可退 */
        _connectButton.accessibilityHint = @"正在连接 ER1，轻点取消";
    } else {
        [self applyPill:_connectButton
                  title:(connected ? @"断开" : @"连接")
                  style:(connected ? RecordPillStyleFilledDanger : RecordPillStyleFilled)
                spinner:NO
                enabled:YES];
        _connectButton.accessibilityHint = connected ? @"断开并停止 ER1 连接" : @"连接 ER1";
    }
    ER1HostViewInCellInsets(cell, _connectButton, NSDirectionalEdgeInsetsMake(6.0, 16.0, 6.0, 16.0));
    cell.isAccessibilityElement = NO;
    cell.accessibilityElements = @[ _connectButton ];
}

// ---------------------------------------------------------------- 行配置：同步 / 上传（同一套骨架）

- (void)configureStatusCell:(UICollectionViewListCell *)cell
                      title:(NSString *)title
                   subtitle:(NSString *)subtitle
                 titleColor:(UIColor *)titleColor
                    percent:(NSString *)percent
                  accLabel:(NSString *)accLabel {
    UIListContentConfiguration *content = ER1SubtitleRow(title ?: @"—", subtitle);
    content.textProperties.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
    if (titleColor != nil) content.textProperties.color = titleColor;
    content.secondaryTextProperties.numberOfLines = 0;
    cell.contentConfiguration = content;
    if (percent.length > 0) {
        UILabel *pct = [[UILabel alloc] initWithFrame:CGRectZero];
        pct.text = percent;
        pct.font = ER1ScaledMonospacedFont(15.0, UIFontWeightSemibold);
        pct.adjustsFontForContentSizeCategory = YES;
        pct.textColor = [UIColor secondaryLabelColor];
        pct.accessibilityElementsHidden = YES;
        [pct setContentCompressionResistancePriority:UILayoutPriorityRequired
                                      forAxis:UILayoutConstraintAxisHorizontal];
        ER1SetTrailingCustomView(cell, pct);
    }
    cell.accessibilityLabel = accLabel ?: title;
    if (subtitle.length > 0) {
        cell.accessibilityValue = [NSString stringWithFormat:@"%@，%@", title, subtitle];
    } else {
        cell.accessibilityValue = title;
    }
}

- (void)configureProgressCell:(UICollectionViewListCell *)cell
                     progress:(UIProgressView *)progressView
                        value:(float)value
                    accLabel:(NSString *)accLabel {
    progressView.translatesAutoresizingMaskIntoConstraints = NO;
    progressView.tag = ER1HostedViewTag;
    progressView.progress = (float)MIN(1.0, MAX(0.0, (double)value));
    progressView.accessibilityLabel = accLabel;
    progressView.accessibilityValue = [NSString stringWithFormat:@"%d%%", (int)lround((double)value * 100.0)];
    [cell.contentView addSubview:progressView];
    [NSLayoutConstraint activateConstraints:@[
        [progressView.leadingAnchor constraintEqualToAnchor:cell.contentView.layoutMarginsGuide.leadingAnchor],
        [progressView.trailingAnchor constraintEqualToAnchor:cell.contentView.layoutMarginsGuide.trailingAnchor],
        [progressView.centerYAnchor constraintEqualToAnchor:cell.contentView.centerYAnchor],
    ]];
    cell.isAccessibilityElement = NO;
    cell.accessibilityElements = @[ progressView ];
}

- (void)configureButtonCell:(UICollectionViewListCell *)cell button:(UIButton *)button {
    ER1HostViewInCellInsets(cell, button, NSDirectionalEdgeInsetsMake(6.0, 16.0, 6.0, 16.0));
    cell.isAccessibilityElement = NO;
    cell.accessibilityElements = @[ button ];
}

- (void)configureSyncCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    NSInteger index = 0;
    if (row == index) {
        UIColor *color = _syncFailed ? ER1HighContrastColor([UIColor systemRedColor]) : nil;
        [self configureStatusCell:cell
                            title:_syncTitle
                         subtitle:_syncSubtitle
                       titleColor:color
                          percent:_syncPercent
                         accLabel:@"同步状态"];
        return;
    }
    index += 1;
    if ([self showsSyncProgressRow] && row == index) {
        [self configureProgressCell:cell progress:_syncProgressView value:_syncProgress accLabel:@"同步进度"];
        return;
    }
    index += [self showsSyncProgressRow] ? 1 : 0;
    if (row == index) {
        UIButton *button = _syncButtonStops ? _syncStopButton : _syncButton;
        [self applyPill:button
                  title:_syncButtonTitle
                  style:(_syncButtonStops ? RecordPillStyleGray : RecordPillStyleFilled)];
        if (_syncButtonStops) {
            button.accessibilityHint = @"停止从 ER1 传到手机";
        } else if ([_syncButtonTitle isEqualToString:@"同步"]) {
            button.accessibilityHint = @"从 ER1 传记录到手机";
        }
        [self configureButtonCell:cell button:button];
        return;
    }
    cell.contentConfiguration = nil;
}

- (void)configureUploadCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    NSInteger index = 0;
    if (row == index) {
        UIColor *color = nil;
        if ([_uploadTitle isEqualToString:@"上传失败"]) {
            color = ER1HighContrastColor([UIColor systemRedColor]);
        }
        [self configureStatusCell:cell
                            title:_uploadTitle
                         subtitle:_uploadSubtitle
                       titleColor:color
                          percent:_uploadPercent
                         accLabel:@"上传状态"];
        if (_uploadNeedsSettings) {
            UILabel *cta = [[UILabel alloc] initWithFrame:CGRectZero];
            cta.text = @"去设置";
            cta.font = [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline];
            cta.adjustsFontForContentSizeCategory = YES;
            cta.textColor = [UIColor systemBlueColor];
            cta.accessibilityElementsHidden = YES;
            ER1SetTrailingCustomView(cell, cta);
            cell.accessibilityHint = @"双击打开设置";
            cell.accessibilityTraits |= UIAccessibilityTraitButton;
        }
        return;
    }
    index += 1;
    if ([self showsUploadProgressRow] && row == index) {
        [self configureProgressCell:cell progress:_uploadProgressView value:_uploadProgress accLabel:@"上传进度"];
        return;
    }
    index += [self showsUploadProgressRow] ? 1 : 0;
    if (row == index) {
        UIButton *button = _uploadButtonStops ? _uploadStopButton : _uploadButton;
        [self applyPill:button
                  title:_uploadButtonTitle
                  style:(_uploadButtonStops ? RecordPillStyleGray : RecordPillStyleFilled)];
        if (_uploadButtonStops) {
            button.accessibilityHint = @"停止把记录传到云端";
        } else if ([_uploadButtonTitle isEqualToString:@"上传"]) {
            button.accessibilityHint = @"把未上传的记录传到云端";
        }
        [self configureButtonCell:cell button:button];
        return;
    }
    cell.contentConfiguration = nil;
}

// ---------------------------------------------------------------- 行配置：记录

- (NSString *)stageTextForRecord:(NSDictionary *)record {
    NSString *status = [record[@"status"] description] ?: @"";
    if ([status isEqualToString:@"uploaded"]) return @"已上传";
    if ([status isEqualToString:@"uploading"]) return @"上传中";
    if ([status isEqualToString:@"syncing"]) return @"同步中";
    if ([status isEqualToString:@"synced"] || [status isEqualToString:@"waiting_wifi"]) return @"未上传";
    if ([status isEqualToString:@"failed"]) return @"上传失败";
    return _syncFailed ? @"同步失败" : @"未同步";
}

- (UIColor *)stageColorForText:(NSString *)text {
    if ([text isEqualToString:@"已上传"]) return [UIColor systemGreenColor];
    if ([text isEqualToString:@"未上传"] || [text isEqualToString:@"上传中"] || [text isEqualToString:@"同步中"]) {
        return [UIColor systemBlueColor];
    }
    if ([text isEqualToString:@"同步失败"] || [text isEqualToString:@"上传失败"]) return [UIColor systemRedColor];
    return [UIColor systemGrayColor];
}

- (NSString *)metaTextForRecord:(NSDictionary *)record {
    NSString *rid = [record[@"rid"] description] ?: @"";
    NSString *dateText = ER1RecordDateText(rid);
    unsigned long long bytes = [record[@"bytes"] unsignedLongLongValue];
    double hours = [record[@"durationH"] doubleValue];
    return [NSString stringWithFormat:@"%@ · %@ · %@", dateText ?: @"—", ER1DurationText(hours),
                                      ER1SizeText(bytes)];
}

- (void)configureRecordCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (_records.count == 0) {
        UIListContentConfiguration *content = ER1SubtitleRow(@"暂无记录", @"完成一次测量后会自动出现在这里");
        content.textProperties.alignment = UIListContentTextAlignmentCenter;
        content.secondaryTextProperties.alignment = UIListContentTextAlignmentCenter;
        cell.contentConfiguration = content;
        cell.accessibilityLabel = @"暂无记录";
        cell.accessibilityValue = @"完成一次测量后会自动出现在这里";
        return;
    }
    NSDictionary *record = _records[(NSUInteger)row];
    NSString *rid = [record[@"rid"] description] ?: @"";
    NSString *meta = [self metaTextForRecord:record];
    NSString *stageText = [self stageTextForRecord:record];
    UIColor *stageColor = ER1HighContrastColor([self stageColorForText:stageText]);

    UIListContentConfiguration *content = ER1SubtitleRow(rid, meta);
    content.textProperties.font = ER1ScaledMonospacedFontCapped(16.5, UIFontWeightSemibold, 26.0);
    content.textProperties.numberOfLines = 1;
    content.textProperties.lineBreakMode = NSLineBreakByTruncatingMiddle;
    content.secondaryTextProperties.numberOfLines = 0;
    cell.contentConfiguration = content;

    /* v24（C）：状态用**系统 UICellAccessoryLabel**（iOS 16+），不再自绘胶囊。
     * AX 档（或旧系统）把它并进 meta 行首的彩色文字：accessory 会挤掉内容列（v15 P1），
     * 这也是 @available 之外的回退路径。 */
    BOOL usedSystemLabel = NO;
    if (![self isAccessibilityTextSize]) {
        usedSystemLabel = ER1SetTrailingLabelAccessory(cell, stageText);
    }
    if (!usedSystemLabel) {
        NSMutableAttributedString *attr = [[NSMutableAttributedString alloc]
            initWithString:[NSString stringWithFormat:@"%@ · ", stageText]
                attributes:@{
                    NSForegroundColorAttributeName : stageColor,
                    NSFontAttributeName : [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline],
                }];
        [attr appendAttributedString:[[NSAttributedString alloc]
                                         initWithString:meta
                                             attributes:@{
                                                 NSForegroundColorAttributeName : [UIColor secondaryLabelColor],
                                                 NSFontAttributeName :
                                                     [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline],
                                             }]];
        content.secondaryAttributedText = attr;
        cell.contentConfiguration = content;
    }

    cell.accessibilityLabel = [NSString stringWithFormat:@"记录 %@", rid];
    cell.accessibilityValue =
        [NSString stringWithFormat:@"%@，%@", [meta stringByReplacingOccurrencesOfString:@" · " withString:@"，"],
                                   stageText];
}

// ---------------------------------------------------------------- 交互

- (BOOL)collectionView:(UICollectionView *)collectionView shouldHighlightItemAtIndexPath:(NSIndexPath *)indexPath {
    if ((RecordSection)indexPath.section == RecordSectionUpload) {
        return indexPath.item == 0 && _uploadNeedsSettings;
    }
    return NO;
}

- (void)collectionView:(UICollectionView *)collectionView didSelectItemAtIndexPath:(NSIndexPath *)indexPath {
    [collectionView deselectItemAtIndexPath:indexPath animated:YES];
    if ((RecordSection)indexPath.section == RecordSectionUpload && indexPath.item == 0 && _uploadNeedsSettings) {
        [self openSettings];
    }
}

@end
