/* SettingsViewController.m —— 设置页（#40 v33：大幅精简）
 *
 * v33 用户决定放弃「ER1 → 手机」的文件同步/上传链路，并删掉相关的全部配置项。
 * 本页只留三块（系统 grouped list 骨架 ER1ListKit，不手搓）：
 *
 *   0 诊断   ：导出日志（沿用原有导出实现：Documents/er1bridge.log + UIActivityViewController）
 *   1 关于   ：版本号 / 构建时间（Info.plist 的 ER1BuildTime）
 *
 * 已删除（v33）：Worker 地址 / Access Client ID / Secret / 凭据来源 / 测试连接 / 清除凭据 /
 *               自动同步 / 同步后自动上传 / 仅 Wi-Fi 上传 / 完成后通知 / 存储与诊断 / 清除已上传缓存。
 *
 * 「ER1 名称匹配」只保留在主页「高级」卡片一处（不再重复），本页不再有「设备」段。
 *
 * 呈现：由主页齿轮以 UIModalPresentationPageSheet + UINavigationController 弹起，
 *       右上角「完成」关闭。
 */

#import "SettingsViewController.h"

#import "BridgeController.h"
#import "ER1ListKit.h"
#import "Log.h"

typedef NS_ENUM(NSInteger, SettingsSection) {
    SettingsSectionDiagnostics = 0,
    SettingsSectionAbout,
    SettingsSectionCount,
};

typedef NS_ENUM(NSInteger, DiagnosticsRow) {
    DiagnosticsRowExportLog = 0,
};

typedef NS_ENUM(NSInteger, AboutRow) {
    AboutRowVersion = 0,
    AboutRowBuild,
};

@interface SettingsViewController () <UICollectionViewDataSource, UICollectionViewDelegate>

@property (nonatomic, strong) BridgeController *bridge;
@property (nonatomic, strong) UICollectionView *collectionView;

@end

@implementation SettingsViewController

- (instancetype)initWithBridge:(BridgeController *)bridge {
    self = [super initWithNibName:nil bundle:nil];
    if (self) {
        _bridge = bridge;
    }
    return self;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"设置";
    self.view.backgroundColor = [UIColor systemBackgroundColor];

    self.navigationItem.rightBarButtonItem =
        [[UIBarButtonItem alloc] initWithTitle:@"完成" style:UIBarButtonItemStyleDone target:self action:@selector(doneTapped)];

    [self buildCollectionView];

    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(contentSizeCategoryDidChange:)
                                                 name:UIContentSizeCategoryDidChangeNotification
                                               object:nil];
}

- (void)dealloc {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
#if TARGET_OS_SIMULATOR
    /* 截图用（仅模拟器 DEBUG 包）：本页很短，通常不需要滚，保留开关便于 AX5 拍全 */
    if ([[NSProcessInfo processInfo].environment[@"ER1_SIM_SCROLL_BOTTOM"] isEqualToString:@"1"]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
                           [self scrollToBottomForShot];
                       });
    }
#endif
}

- (void)scrollToBottomForShot {
    CGFloat maxY = self.collectionView.contentSize.height + self.collectionView.adjustedContentInset.bottom -
                   CGRectGetHeight(self.collectionView.bounds);
    if (maxY > -self.collectionView.adjustedContentInset.top) {
        [self.collectionView setContentOffset:CGPointMake(0, maxY) animated:NO];
    }
}

// ---------------------------------------------------------------- 骨架

- (ER1ListSectionSpec *)specForSection:(NSInteger)section {
    switch ((SettingsSection)section) {
        case SettingsSectionDiagnostics: return [ER1ListSectionSpec sectionWithHeader:@"诊断" footer:nil];
        case SettingsSectionAbout:
        default: return [ER1ListSectionSpec sectionWithHeader:@"关于" footer:nil];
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
    _collectionView.contentInset = UIEdgeInsetsMake(4, 0, 24, 0);
    _collectionView.translatesAutoresizingMaskIntoConstraints = NO;
    [_collectionView registerClass:[UICollectionViewListCell class] forCellWithReuseIdentifier:@"cell"];
    [_collectionView registerClass:[UICollectionViewListCell class]
        forSupplementaryViewOfKind:UICollectionElementKindSectionHeader
               withReuseIdentifier:@"header"];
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

// ---------------------------------------------------------------- UICollectionViewDataSource

- (NSInteger)numberOfSectionsInCollectionView:(UICollectionView *)collectionView {
    return SettingsSectionCount;
}

- (NSInteger)itemCountForSection:(NSInteger)section {
    switch ((SettingsSection)section) {
        case SettingsSectionDiagnostics: return 1;
        case SettingsSectionAbout:
        default: return 2;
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
    switch ((SettingsSection)indexPath.section) {
        case SettingsSectionDiagnostics: [self configureDiagnosticsCell:cell row:indexPath.item]; break;
        case SettingsSectionAbout:
        default: [self configureAboutCell:cell row:indexPath.item]; break;
    }
    return cell;
}

- (UICollectionReusableView *)collectionView:(UICollectionView *)collectionView
           viewForSupplementaryElementOfKind:(NSString *)kind
                                 atIndexPath:(NSIndexPath *)indexPath {
    ER1ListSectionSpec *spec = [self specForSection:indexPath.section];
    UICollectionViewListCell *cell = (UICollectionViewListCell *)[collectionView
        dequeueReusableSupplementaryViewOfKind:kind
                           withReuseIdentifier:@"header"
                                  forIndexPath:indexPath];
    ER1ApplyGroupedHeader(cell, spec.headerText);
    return cell;
}

// ---------------------------------------------------------------- 行配置

- (void)configureDiagnosticsCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    UIListContentConfiguration *content = ER1ValueRow(@"导出日志", nil);
    content.textProperties.color = [UIColor systemBlueColor];
    cell.contentConfiguration = content;
    ER1SetTrailingDisclosure(cell);
    cell.accessibilityLabel = @"导出日志";
    cell.accessibilityTraits |= UIAccessibilityTraitButton;
    cell.accessibilityHint = @"分享 er1bridge.log";
    (void)row;
}

- (void)configureAboutCell:(UICollectionViewListCell *)cell row:(NSInteger)row {
    if (row == AboutRowVersion) {
        NSString *version = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"?";
        NSString *build = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleVersion"];
        NSString *value = build.length > 0 ? [NSString stringWithFormat:@"%@ (%@)", version, build] : version;
        UIListContentConfiguration *content = ER1ValueRow(@"版本", value);
        content.secondaryTextProperties.font = ER1ScaledFont(13, UIFontWeightRegular);
        cell.contentConfiguration = content;
        cell.accessibilityLabel = @"版本";
        cell.accessibilityValue = value;
        return;
    }
    /* 构建时间：只有 Info.plist 里有 ER1BuildTime 才显示（没有就不编造） */
    NSString *buildTime = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"ER1BuildTime"];
    if (buildTime.length == 0) {
        UIListContentConfiguration *content = ER1ValueRow(@"构建时间", @"—");
        content.secondaryTextProperties.font = ER1ScaledFont(13, UIFontWeightRegular);
        cell.contentConfiguration = content;
        cell.accessibilityLabel = @"构建时间";
        cell.accessibilityValue = @"—";
        return;
    }
    UIListContentConfiguration *content = ER1ValueRow(@"构建时间", buildTime);
    content.secondaryTextProperties.font = ER1ScaledFont(13, UIFontWeightRegular);
    cell.contentConfiguration = content;
    cell.accessibilityLabel = @"构建时间";
    cell.accessibilityValue = buildTime;
}

// ---------------------------------------------------------------- 交互

- (BOOL)collectionView:(UICollectionView *)collectionView shouldHighlightItemAtIndexPath:(NSIndexPath *)indexPath {
    return indexPath.section == SettingsSectionDiagnostics;
}

- (void)collectionView:(UICollectionView *)collectionView didSelectItemAtIndexPath:(NSIndexPath *)indexPath {
    [collectionView deselectItemAtIndexPath:indexPath animated:YES];
    if (indexPath.section == SettingsSectionDiagnostics && indexPath.item == DiagnosticsRowExportLog) {
        [self exportLog];
    }
}

- (void)doneTapped {
    [self dismissViewControllerAnimated:YES completion:nil];
}

// ---------------------------------------------------------------- 动作（沿用原有导出实现）

- (void)exportLog {
    NSString *doc = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *logPath = [doc stringByAppendingPathComponent:@"er1bridge.log"];
    if (![[NSFileManager defaultManager] fileExistsAtPath:logPath]) {
        [self showAlert:@"没有日志" message:@"还没有生成日志文件"];
        return;
    }
    [Log info:@"设置：导出日志"];
    UIActivityViewController *activity =
        [[UIActivityViewController alloc] initWithActivityItems:@[ [NSURL fileURLWithPath:logPath] ]
                                          applicationActivities:nil];
    activity.popoverPresentationController.sourceView = self.view;
    activity.popoverPresentationController.sourceRect = CGRectMake(self.view.bounds.size.width / 2,
                                                                   self.view.bounds.size.height / 2, 1, 1);
    [self presentViewController:activity animated:YES completion:nil];
}

- (void)showAlert:(NSString *)title message:(NSString *)message {
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:title
                                                                  message:message
                                                           preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"好" style:UIAlertActionStyleCancel handler:nil]];
    [self presentViewController:alert animated:YES completion:nil];
}

@end
