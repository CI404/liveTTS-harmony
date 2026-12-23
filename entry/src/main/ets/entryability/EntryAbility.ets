/**
 * EntryAbility.ets —— 应用唯一入口（Stage 模型 UIAbility）。
 *
 * 职责很薄：创建窗口 → 加载 pages/Index。
 * 网络权限（INTERNET / GET_NETWORK_INFO）在 module.json5 里声明，
 * 两者都是 system_grant（安装即授予），所以这里不需要 requestPermissionsFromUser。
 *
 * 日志过滤：HiLog 里搜 tag = VitsStudio。
 */
import UIAbility from '@ohos.app.ability.UIAbility';
import AbilityConstant from '@ohos.app.ability.AbilityConstant';
import Want from '@ohos.app.ability.Want';
import window from '@ohos.window';
import hilog from '@ohos.hilog';
import { BusinessError } from '@ohos.base';
import { resyncRemindersOnBoot } from '../pages/ReminderEdit';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';
import { PrivacyConsent } from '../services/PrivacyConsent';

const DOMAIN: number = 0x0001;
const TAG: string = 'VitsStudio';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'Ability onCreate, launchReason=%{public}d', launchParam.launchReason);
    // 运行期包名唯一真源：所有 Download/<bundleName> 路径、提醒 wantAgent 都依赖它。
    // 必须在页面加载前初始化；取不到时 AppPaths 会回落到构建期生成的 BuildProfile.BUNDLE_NAME。
    AppPaths.init(this.context);
    hilog.info(DOMAIN, TAG, 'bundle=%{public}s (want=%{public}s)',
      AppPaths.bundleName(), want.bundleName ?? '');

    // 补注册系统代理提醒：重装 / 清数据后系统侧的 reminderId 会失效，
    // 这里按 filesDir/reminders.json 把 enabled 的提醒重新登记一遍。
    // 失败不影响启动（开放能力未开通时这里只会得到一句 201 Permission denied），所以不 await、不抛异常。
    //
    // ★ 隐私闸门（2026-12-17 恢复，1.0 商店版做法）：**未同意隐私政策前不碰任何权限**。
    //   代理提醒走的是系统能力（PUBLISH_AGENT_REMINDER），首次启动时用户还没看到隐私弹窗，
    //   这一步必须让开。已同意（含升级用户，需当前 POLICY_VERSION 匹配）照旧对账；
    //   未同意时跳过，系统侧原有提醒不会因此失效，下次同意后的启动会照常对账。
    if (!PrivacyConsent.isAgreed(this.context.filesDir)) {
      hilog.info(DOMAIN, TAG, 'privacy: 未同意隐私政策，跳过代理提醒重注册');
      return;
    }
    resyncRemindersOnBoot(this.context)
      .then((msg: string) => {
        if (msg.length > 0) {
          hilog.info(DOMAIN, TAG, 'reminder resync: %{public}s', msg);
        }
      })
      .catch((e: Error) => {
        hilog.error(DOMAIN, TAG, 'reminder resync failed: %{public}s', e.message);
      });
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, 'Ability onDestroy');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    // 沉浸式第一步：系统栏（状态栏 + 底部导航条）透明、图标白色。
    // 刻意**不调用** setWindowLayoutFullScreen(true)：那会让整个窗口的布局都不再避让
    // 系统栏，Cards / PersonaEdit 这些没做 expandSafeArea 的页面会被状态栏压住。
    // Live2D 铺满整屏是靠 pages/Index.ets 里 Web 组件的 expandSafeArea 做的。
    this.applyImmersiveSystemBar(windowStage);

    // 第二个参数是页面路径，必须是 resources/base/profile/main_pages.json 里登记过的页面
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code !== 0) {
        hilog.error(DOMAIN, TAG, 'loadContent failed: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, TAG, 'loadContent succeeded');
      // 沉浸式第二步：窗口背景色。
      // 必须在 loadContent 生效之后调（接口约束：「需在 loadContent 生效后使用」）。
      // 之前这里是系统按浅色主题给的浅色窗口背景，页面只铺在安全区里，
      // 于是状态栏 / 导航条那两条区域就露出白条 —— 也就是用户说的「上下白条」。
      try {
        // 窗口底色和页面底色必须同源（theme/AppTheme.ets），否则系统栏边缘会露出另一层颜色
        windowStage.getMainWindowSync().setWindowBackgroundColor(AppColors.bg);
      } catch (e) {
        const err2 = e as BusinessError;
        hilog.error(DOMAIN, TAG, 'setWindowBackgroundColor failed: %{public}s', err2.message);
      }
    });
  }

  /**
   * 系统栏配色：状态栏 / 导航条背景透明，状态栏图标与导航条文字用白色。
   *
   * 为什么需要：App 全局是深色底（#0E1016），但系统在浅色主题下会给状态栏配
   * 深色图标 + 浅色垫底，于是 Live2D 没铺到的地方（状态栏、底部导航条）
   * 就出现上下两条白条。改成「透明 + 白图标」后：
   *   - Live2D 铺到状态栏下面时，时钟/电量图标直接叠在画面上，没有色块；
   *   - 万一某处没被页面覆盖，露出来的是深色窗口背景，也不是白条。
   */
  private applyImmersiveSystemBar(windowStage: window.WindowStage): void {
    try {
      const win: window.Window = windowStage.getMainWindowSync();
      win.setWindowSystemBarProperties({
        statusBarColor: AppColors.systemBarBg,
        statusBarContentColor: AppColors.systemBarContent,
        navigationBarColor: AppColors.systemBarBg,
        navigationBarContentColor: AppColors.systemBarContent
      }).then(() => {
        hilog.info(DOMAIN, TAG, 'system bar: transparent bg + light content');
      }).catch((e: BusinessError) => {
        hilog.error(DOMAIN, TAG, 'setWindowSystemBarProperties failed: %{public}s', JSON.stringify(e));
      });
    } catch (e) {
      const err = e as BusinessError;
      hilog.error(DOMAIN, TAG, 'applyImmersiveSystemBar failed: %{public}s', err.message);
    }
  }

  onWindowStageDestroy(): void {
    hilog.info(DOMAIN, TAG, 'Ability onWindowStageDestroy');
  }

  onForeground(): void {
    hilog.info(DOMAIN, TAG, 'Ability onForeground');
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, 'Ability onBackground');
  }
}
