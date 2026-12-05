/* ER1ListKit.h —— 系统 grouped list 骨架（#40 / UX v24）
 *
 * 三个页面（记录 / 实时 / 设置）统一使用：
 *   UICollectionViewCompositionalLayout + UICollectionLayoutListConfiguration(.insetGrouped)
 *   + UICollectionViewListCell + UIListContentConfiguration
 *
 * **v24 起没有任何自绘卡片/装饰**（用户原话：「系统本身有替代…改啊」）：
 *   * section 背景 = 系统 `.insetGrouped` 的分组背景（系统 10pt 圆角、systemGroupedBackground），
 *     不再用 NSCollectionLayoutDecorationItem 手绘 26pt 卡片；
 *   * section header / footer = 系统 supplementary + UICollectionViewListCell +
 *     UIListContentConfiguration.groupedHeader()/groupedFooter()，不再用自绘 ER1SectionTextView；
 *   * 记录行状态 = 系统 UICellAccessoryLabel（iOS 16+），不再用自绘 ER1ChipLabel。
 *
 * 布局只保留页面边距：section 左右 20pt（与系统 grouped 列表一致），纵向间距用系统默认。
 */

#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

FOUNDATION_EXPORT const CGFloat ER1ListSideInset; /* 20 */

/** 一节的分组参数：只有标题/脚注（背景/圆角/分隔线全由系统 list 提供）。 */
@interface ER1ListSectionSpec : NSObject
@property (nonatomic, copy, nullable) NSString *headerText;
@property (nonatomic, copy, nullable) NSString *footerText;

/** 有标题（或脚注）的分组 */
+ (instancetype)sectionWithHeader:(nullable NSString *)header footer:(nullable NSString *)footer;
/** 无标题的分组（设置页「测试连接 / 清除凭据」这类单行动作组） */
+ (instancetype)section;
@end

/**
 * 布局工厂：按 section 动态给出 spec / 行数，生成 compositional layout。
 * 每次数据变化只 reloadData（布局本身缓存，宽度变化由系统重新询问）。
 */
@interface ER1ListLayoutBuilder : NSObject
@property (nonatomic, copy) ER1ListSectionSpec *_Nullable (^specForSection)(NSInteger section);
@property (nonatomic, copy) NSInteger (^itemCountForSection)(NSInteger section);

- (UICollectionViewCompositionalLayout *)buildLayout;
/** 一节的可用宽度（已扣掉左右 20pt 边距） */
+ (CGFloat)sectionWidthForContainerWidth:(CGFloat)containerWidth;
@end

/** tab bar 遮住列表的像素数（iOS 26 的悬浮 tab bar 不占 safe area：
 *  直接用 tabBar 与 view 的窗口坐标求重叠，比 `tabBar.frame.height` 稳）。
 *  调用方把它加到 collectionView.contentInset.bottom（+16 余量），保证最后一行可见。 */
FOUNDATION_EXPORT CGFloat ER1ListBottomOverlap(UIViewController *vc);

#pragma mark - section header / footer（系统 list cell）

/** 系统 grouped header 样式（secondary 小标题），传 nil/空串则清空。 */
FOUNDATION_EXPORT void ER1ApplyGroupedHeader(UICollectionViewListCell *cell, NSString *_Nullable text);
/** 系统 grouped footer 样式（13pt secondary 说明文字）。 */
FOUNDATION_EXPORT void ER1ApplyGroupedFooter(UICollectionViewListCell *cell, NSString *_Nullable text);

#pragma mark - 行 helper

/** 系统缩放字体（Dynamic Type 全档，不设 cap） */
FOUNDATION_EXPORT UIFont *ER1ScaledFont(CGFloat size, UIFontWeight weight);
/** 等宽数字字体 */
FOUNDATION_EXPORT UIFont *ER1ScaledMonospacedFont(CGFloat size, UIFontWeight weight);
/** 等宽数字 + Dynamic Type，但限制最大字号（RID 等必须单行的标识用）。 */
FOUNDATION_EXPORT UIFont *ER1ScaledMonospacedFontCapped(CGFloat size, UIFontWeight weight, CGFloat maxPointSize);

/** 左标题 + 右值（UIListContentConfiguration.valueCellConfiguration） */
FOUNDATION_EXPORT UIListContentConfiguration *ER1ValueRow(NSString *text, NSString *_Nullable value);
/** 左标题 + 下方副标题（subtitleCellConfiguration） */
FOUNDATION_EXPORT UIListContentConfiguration *ER1SubtitleRow(NSString *text, NSString *_Nullable secondary);

/** 每次配置前复位：清空附件 + 移除上一行寄宿的控件（cell 背景保持系统 list 的默认分组背景）。 */
FOUNDATION_EXPORT void ER1PrepareListCell(UICollectionViewListCell *cell);

/** 寄宿控件（按钮 / 进度条 / 开关）统一打的 tag：复用 cell 时由 ER1PrepareListCell 清掉 */
FOUNDATION_EXPORT const NSInteger ER1HostedViewTag;

/** 把系统控件贴进 cell 内容区（整块铺满，具体约束由调用方给） */
FOUNDATION_EXPORT void ER1HostViewInCell(UICollectionViewListCell *cell, UIView *view);
/** 同上，但按 inset 内缩（按钮行左右 16pt） */
FOUNDATION_EXPORT void ER1HostViewInCellInsets(UICollectionViewListCell *cell,
                                               UIView *view,
                                               NSDirectionalEdgeInsets insets);

/** 纯动作行：清掉分组卡片背景（v27）。
 *
 *  用户原话：「设置面板里面的两个按钮为什么外面好像还套了个什么东西…能不能去掉」。
 *  原因：动作按钮是当成 list cell 的内容宿主，按钮外面那圈圆角灰底其实是**分组卡片的 cell 背景**，
 *  于是「填充按钮套在卡片里」看起来像套了两层。动作行应该只有按钮本身：
 *  `UIBackgroundConfiguration.clearConfiguration` + 清空 contentConfiguration，卡片消失，
 *  剩下的就是按钮自己的 UIButton.Configuration 背景。
 *  只对「一整行只有一个按钮」的 cell 用；普通信息行照旧用系统分组背景。 */
FOUNDATION_EXPORT void ER1PlainActionCell(UICollectionViewListCell *cell);

/** 尾部自定义视图（开关 / 去设置标签）：按视图自身 intrinsic 尺寸排布 */
FOUNDATION_EXPORT void ER1SetTrailingCustomView(UICollectionViewListCell *cell, UIView *view);
/** 尾部 disclosure（可点击行） */
FOUNDATION_EXPORT void ER1SetTrailingDisclosure(UICollectionViewListCell *cell);

/** 尾部状态标签：系统 UICellAccessoryLabel（部署目标已 iOS 16，直接可用）。
 *  返回 NO 只表示没传文本；调用方仍可按 AX 排版需要把状态并进 secondaryText。 */
FOUNDATION_EXPORT BOOL ER1SetTrailingLabelAccessory(UICollectionViewListCell *cell, NSString *_Nullable text);

/** 语义色的 High-Contrast 变体（状态文字在浅色下也要 ≥3:1）。
 *  返回动态色：按当前 trait 的 style + accessibilityContrast 自动解析。纯语义色运算，
 *  不引入任何 hex（H4 门禁）。 */
FOUNDATION_EXPORT UIColor *ER1HighContrastColor(UIColor *base);

/** 整行宽的系统按钮（UIButton.Configuration filled/gray，高 46pt、cornerStyle .medium）。
 *  样式由调用方在 configuration 里给定；这里只统一高度/圆角/无障碍/按压反馈。 */
FOUNDATION_EXPORT UIButton *ER1PillButton(NSString *title,
                                          UIButtonConfiguration *configuration,
                                          id target,
                                          SEL action);

NS_ASSUME_NONNULL_END
