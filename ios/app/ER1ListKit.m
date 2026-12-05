/* ER1ListKit.m —— 系统 grouped list 骨架实现（见 .h 说明）。
 *
 * v24 关键点（用户要求「用系统自带」）：
 *   * section 背景 = UICollectionLayoutListConfiguration(.insetGrouped) 自带；
 *     没有 decoration item、没有 viewWithTag、没有自绘 cell 容器；
 *   * header/footer = 系统 supplementary（UICollectionViewListCell + groupedHeader/Footer）；
 *   * 行高 / 分组 / 分隔线 / Dynamic Type 自 sizing 全部由系统 list 布局负责。
 *
 * 曾经存在的 26pt 手绘卡片（ER1CardDecorationView）与自绘 chip（ER1ChipLabel）
 * 在 v24 全部删除：它们正是用户说的「手搓」。
 */

#import "ER1ListKit.h"

const CGFloat ER1ListSideInset = 20.0;

UIFont *ER1ScaledFont(CGFloat size, UIFontWeight weight) {
    UIFont *base = [UIFont systemFontOfSize:size weight:weight];
    return [[UIFontMetrics defaultMetrics] scaledFontForFont:base];
}

UIFont *ER1ScaledMonospacedFont(CGFloat size, UIFontWeight weight) {
    UIFont *base = [UIFont monospacedDigitSystemFontOfSize:size weight:weight];
    return [[UIFontMetrics defaultMetrics] scaledFontForFont:base];
}

UIFont *ER1ScaledMonospacedFontCapped(CGFloat size, UIFontWeight weight, CGFloat maxPointSize) {
    UIFont *base = [UIFont monospacedDigitSystemFontOfSize:size weight:weight];
    return [[UIFontMetrics defaultMetrics] scaledFontForFont:base maximumPointSize:maxPointSize];
}

#pragma mark - section header / footer（系统 list cell）

void ER1ApplyGroupedHeader(UICollectionViewListCell *cell, NSString *text) {
    if (cell == nil) return;
    UIListContentConfiguration *content = [UIListContentConfiguration groupedHeaderConfiguration];
    content.text = text.length > 0 ? text : nil;
    cell.contentConfiguration = content;
    cell.isAccessibilityElement = NO;
}

void ER1ApplyGroupedFooter(UICollectionViewListCell *cell, NSString *text) {
    if (cell == nil) return;
    UIListContentConfiguration *content = [UIListContentConfiguration groupedFooterConfiguration];
    content.text = text.length > 0 ? text : nil;
    content.textProperties.numberOfLines = 0;
    cell.contentConfiguration = content;
    cell.isAccessibilityElement = NO;
}

#pragma mark - 布局参数

@implementation ER1ListSectionSpec

+ (instancetype)sectionWithHeader:(NSString *)header footer:(NSString *)footer {
    ER1ListSectionSpec *spec = [[ER1ListSectionSpec alloc] init];
    spec.headerText = header;
    spec.footerText = footer;
    return spec;
}

+ (instancetype)section {
    return [[ER1ListSectionSpec alloc] init];
}

@end

#pragma mark - 布局工厂

@implementation ER1ListLayoutBuilder

+ (CGFloat)sectionWidthForContainerWidth:(CGFloat)containerWidth {
    return MAX(0, containerWidth - ER1ListSideInset * 2);
}

- (UICollectionViewCompositionalLayout *)buildLayout {
    /* 布局持有 builder（block 强引用 self）：builder 只弱引用页面，不会成环。
       纵向间距不再指定 —— 交给系统 grouped 列表的默认值。 */
    return [[UICollectionViewCompositionalLayout alloc] initWithSectionProvider:^NSCollectionLayoutSection *_Nullable(
        NSInteger section, id<NSCollectionLayoutEnvironment> environment) {
        return [self sectionForIndex:section environment:environment];
    }];
}

- (NSCollectionLayoutSection *)sectionForIndex:(NSInteger)index
                                   environment:(id<NSCollectionLayoutEnvironment>)environment {
    ER1ListSectionSpec *spec = self.specForSection ? self.specForSection(index) : nil;
    BOOL hasHeader = spec.headerText.length > 0;
    BOOL hasFooter = spec.footerText.length > 0;

    UICollectionLayoutListConfiguration *listConfig = [[UICollectionLayoutListConfiguration alloc]
        initWithAppearance:UICollectionLayoutListAppearanceInsetGrouped];
    /* 系统 grouped 列表的 header/footer：走 supplementary + UICollectionViewListCell，
       高度/边距/字号全部由系统决定（不再手工量文本高度）。 */
    listConfig.headerMode = hasHeader ? UICollectionLayoutListHeaderModeSupplementary
                                      : UICollectionLayoutListHeaderModeNone;
    listConfig.footerMode = hasFooter ? UICollectionLayoutListFooterModeSupplementary
                                      : UICollectionLayoutListFooterModeNone;
    listConfig.showsSeparators = YES;
    /* 不设 backgroundColor：让系统给分组背景（10pt 圆角、systemGroupedBackground），
       也不设 separatorConfiguration：行内分隔线用系统默认缩进。 */
    NSCollectionLayoutSection *section = [NSCollectionLayoutSection sectionWithListConfiguration:listConfig
                                                                               layoutEnvironment:environment];
    /* 页面边距：左右 20pt（系统 grouped 列表的一致值）。 */
    section.contentInsets = NSDirectionalEdgeInsetsMake(0, ER1ListSideInset, 0, ER1ListSideInset);
    return section;
}

@end

#pragma mark - 行 helper
UIListContentConfiguration *ER1ValueRow(NSString *text, NSString *value) {
    UIListContentConfiguration *content = [UIListContentConfiguration valueCellConfiguration];
    content.text = text;
    content.textProperties.numberOfLines = 0;
    content.secondaryTextProperties.numberOfLines = 0;
    content.secondaryText = value;
    return content;
}

UIListContentConfiguration *ER1SubtitleRow(NSString *text, NSString *secondary) {
    UIListContentConfiguration *content = [UIListContentConfiguration subtitleCellConfiguration];
    content.text = text;
    content.textProperties.numberOfLines = 0;
    content.secondaryTextProperties.numberOfLines = 0;
    content.secondaryText = secondary;
    content.secondaryTextProperties.color = [UIColor secondaryLabelColor];
    return content;
}

const NSInteger ER1HostedViewTag = 9301;

CGFloat ER1ListBottomOverlap(UIViewController *vc) {
    UIView *view = vc.view;
    UITabBar *tabBar = vc.tabBarController.tabBar;
    if (view == nil || tabBar == nil || tabBar.isHidden || tabBar.alpha < 0.01) return 0.0;
    /* 窗口坐标求重叠：悬浮 tab bar 不占 safe area，frame.height 也未必等于遮挡高度 */
    CGRect viewRect = [view convertRect:view.bounds toView:nil];
    CGRect tabRect = [tabBar convertRect:tabBar.bounds toView:nil];
    CGFloat overlap = CGRectGetMaxY(viewRect) - CGRectGetMinY(tabRect);
    return MAX(0.0, overlap);
}


void ER1PrepareListCell(UICollectionViewListCell *cell) {
    /* 背景由系统 grouped 列表提供：这里只清内容/附件/寄宿控件，不碰 backgroundConfiguration。 */
    NSMutableArray<UIView *> *hosted = [NSMutableArray array];
    for (UIView *subview in cell.contentView.subviews) {
        if (subview.tag == ER1HostedViewTag) [hosted addObject:subview];
    }
    for (UIView *subview in hosted) [subview removeFromSuperview];
    cell.contentConfiguration = nil;
    cell.accessories = @[];
    cell.accessibilityLabel = nil;
    cell.accessibilityValue = nil;
    cell.accessibilityHint = nil;
    cell.accessibilityTraits = UIAccessibilityTraitNone;
    cell.isAccessibilityElement = YES;
}

void ER1HostViewInCellInsets(UICollectionViewListCell *cell, UIView *view, NSDirectionalEdgeInsets insets) {
    if (view == nil) return;
    view.tag = ER1HostedViewTag;
    view.translatesAutoresizingMaskIntoConstraints = NO;
    [cell.contentView addSubview:view];
    [NSLayoutConstraint activateConstraints:@[
        [view.leadingAnchor constraintEqualToAnchor:cell.contentView.leadingAnchor constant:insets.leading],
        [view.trailingAnchor constraintEqualToAnchor:cell.contentView.trailingAnchor constant:-insets.trailing],
        [view.topAnchor constraintEqualToAnchor:cell.contentView.topAnchor constant:insets.top],
        [view.bottomAnchor constraintEqualToAnchor:cell.contentView.bottomAnchor constant:-insets.bottom],
    ]];
}

void ER1HostViewInCell(UICollectionViewListCell *cell, UIView *view) {
    ER1HostViewInCellInsets(cell, view, NSDirectionalEdgeInsetsZero);
}

void ER1PlainActionCell(UICollectionViewListCell *cell) {
    /* v27：动作按钮不套卡片 —— 用户看到按钮外面那圈圆角灰底就是 list cell 的 grouped 背景。
       clearConfiguration 后整行透明，只剩按钮自己的 UIButton.Configuration 背景。 */
    cell.contentConfiguration = nil;
    cell.backgroundConfiguration = [UIBackgroundConfiguration clearConfiguration];
}

void ER1SetTrailingCustomView(UICollectionViewListCell *cell, UIView *view) {
    if (view == nil) return;
    /* UICellAccessoryCustomView 契约：自定义视图必须保留 autoresizing mask 约束 */
    view.translatesAutoresizingMaskIntoConstraints = YES;
    UICellAccessoryCustomView *accessory =
        [[UICellAccessoryCustomView alloc] initWithCustomView:view placement:UICellAccessoryPlacementTrailing];
    NSMutableArray<UICellAccessory *> *list = [cell.accessories mutableCopy] ?: [NSMutableArray array];
    [list addObject:accessory];
    cell.accessories = list;
}

void ER1SetTrailingDisclosure(UICollectionViewListCell *cell) {
    UICellAccessoryDisclosureIndicator *accessory = [UICellAccessoryDisclosureIndicator new];
    NSMutableArray<UICellAccessory *> *list = [cell.accessories mutableCopy] ?: [NSMutableArray array];
    [list addObject:accessory];
    cell.accessories = list;
}

BOOL ER1SetTrailingLabelAccessory(UICollectionViewListCell *cell, NSString *text) {
    if (cell == nil || text.length == 0) return NO;
    /* 部署目标已抬到 iOS 16（v24 起），UICellAccessoryLabel 一定可用 —— 不再写 @available 退化。
       调用方仍然保留「AX 大字号并进 meta」的分支：那是排版权衡（accessory 会挤内容列），不是系统可用性。 */
    UICellAccessoryLabel *label = [[UICellAccessoryLabel alloc] initWithText:text];
    label.font = [[UIFontMetrics metricsForTextStyle:UIFontTextStyleFootnote]
        scaledFontForFont:[UIFont systemFontOfSize:15.0 weight:UIFontWeightSemibold]];
    label.adjustsFontForContentSizeCategory = YES;
    NSMutableArray<UICellAccessory *> *list = [cell.accessories mutableCopy] ?: [NSMutableArray array];
    [list addObject:label];
    cell.accessories = list;
    return YES;
}

UIColor *ER1HighContrastColor(UIColor *base) {
    if (base == nil) return [UIColor secondaryLabelColor];
    /* 返回**动态色**：任意 trait collection 上取「同风格 + High Contrast」的解析值。
     * 这样深浅色都不用重算，也不需要把 trait 传进来。 */
    return [UIColor colorWithDynamicProvider:^UIColor *_Nonnull(UITraitCollection *_Nonnull tc) {
        UITraitCollection *hcTC = tc;
        if (tc.accessibilityContrast != UIAccessibilityContrastHigh) {
            hcTC = [UITraitCollection
                traitCollectionWithTraitsFromCollections:
                    @[ tc, [UITraitCollection traitCollectionWithAccessibilityContrast:UIAccessibilityContrastHigh] ]];
        }
        return [base resolvedColorWithTraitCollection:hcTC];
    }];
}

UIButton *ER1PillButton(NSString *title,
                        UIButtonConfiguration *configuration,
                        id target,
                        SEL action) {
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    UIButtonConfiguration *config = [configuration copy] ?: [UIButtonConfiguration filledButtonConfiguration];
    config.title = title;
    /* v24（B）：系统按钮形状 —— .medium 圆角（≈6pt）而不是 Capsule 大胶囊；高度 46pt。
       filled 的按压 dim 由系统 UIButton.Configuration 负责，不需要任何自绘。 */
    config.cornerStyle = UIButtonConfigurationCornerStyleMedium;
    button.configuration = config;
    button.accessibilityLabel = title;
    button.accessibilityTraits = UIAccessibilityTraitButton;
    if (target && action) [button addTarget:target action:action forControlEvents:UIControlEventTouchUpInside];
    [button.heightAnchor constraintGreaterThanOrEqualToConstant:46.0].active = YES;
    button.translatesAutoresizingMaskIntoConstraints = NO;
    return button;
}
