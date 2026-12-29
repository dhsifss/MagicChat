package cloud.baizhi.push;

import android.content.Context;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import me.leolin.shortcutbadger.ShortcutBadger;

/** Badge I/O only. Never dismiss notifications to clear an icon number. */
public final class AppBadgeManager {
  private AppBadgeManager() {}

  public static boolean setCount(Context context, int count) {
    if (count < 0) return false;
    try {
      Bundle extras = new Bundle();
      extras.putInt("app_badge_count", count);
      Bundle result = context.getContentResolver().call(
          Uri.parse("content://com.android.badge/badge"), "setAppBadgeCount", null, extras);
      if (result != null) {
        Log.d("MagicChatBadge", "set oplus badge count:" + count);
        return true;
      }
    } catch (SecurityException denied) {
      return false;
    } catch (RuntimeException unavailable) {
      // Other Android launchers use the APIs supported by ShortcutBadger.
    }
    try {
      ShortcutBadger.applyCountOrThrow(context, count);
      return true;
    } catch (Exception unsupported) {
      return false;
    }
  }
}
