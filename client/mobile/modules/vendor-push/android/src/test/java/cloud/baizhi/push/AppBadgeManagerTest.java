package cloud.baizhi.push;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 28)
public class AppBadgeManagerTest {
  public static class BadgeProvider extends ContentProvider {
    int count = -1;
    boolean denied;
    @Override public boolean onCreate() { return true; }
    @Override public Bundle call(String method, String arg, Bundle extras) {
      if (denied) throw new SecurityException("not allowed");
      assertEquals("setAppBadgeCount", method);
      count = extras.getInt("app_badge_count");
      return new Bundle();
    }
    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
    @Override public String getType(Uri u) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
  }
  @Test public void clearingBadgePreservesNotificationsAndPermissions() {
    Context context = RuntimeEnvironment.getApplication();
    BadgeProvider provider = new BadgeProvider();
    ShadowContentResolver.registerProviderInternal("com.android.badge", provider);
    NotificationManager notifications = context.getSystemService(NotificationManager.class);
    notifications.createNotificationChannel(new NotificationChannel("test", "test", NotificationManager.IMPORTANCE_DEFAULT));
    notifications.notify(7, new Notification.Builder(context, "test").setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("message").build());
    assertTrue(AppBadgeManager.setCount(context, 12));
    assertEquals(12, provider.count);
    assertTrue(AppBadgeManager.setCount(context, 0));
    assertEquals(0, provider.count);
    assertEquals(1, notifications.getActiveNotifications().length);
    provider.denied = true;
    assertFalse(AppBadgeManager.setCount(context, 4));
    assertFalse(AppBadgeManager.setCount(context, -1));
    assertEquals(1, notifications.getActiveNotifications().length);
  }
}
