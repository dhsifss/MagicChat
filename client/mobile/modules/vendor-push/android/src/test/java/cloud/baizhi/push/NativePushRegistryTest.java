package cloud.baizhi.push;

import java.lang.reflect.Field;
import java.util.Collection;
import java.util.Map;
import java.util.List;
import org.junit.Before;
import org.junit.Test;

import static org.junit.Assert.*;

public class NativePushRegistryTest {
  @Before public void reset() throws Exception {
    NativePushRegistry.listener = null;
    for (String name : new String[]{"tokens", "pending", "unsupported", "registrationAttempts"}) {
      Field field = NativePushRegistry.class.getDeclaredField(name);
      field.setAccessible(true);
      Object value = field.get(null);
      if (value instanceof Map) ((Map<?, ?>) value).clear();
      else ((Collection<?>) value).clear();
    }
  }

  @Test public void supportRejectionCompletesLookupAndRemovesStaleToken() {
    NativePushRegistry.token("honor_push", "old-token");
    NativePushRegistry.pending("honor_push");
    NativePushRegistry.unsupported("honor_push");
    assertFalse(NativePushRegistry.isPending());
    assertEquals(List.of("honor_push"), NativePushRegistry.unsupportedProviders());
    assertTrue(NativePushRegistry.snapshot().isEmpty());
  }

  @Test public void temporaryFailureKeepsTokenAndDoesNotClaimUnsupported() {
    NativePushRegistry.token("honor_push", "working-token");
    NativePushRegistry.pending("honor_push");
    NativePushRegistry.complete("honor_push");
    assertFalse(NativePushRegistry.isPending());
    assertTrue(NativePushRegistry.unsupportedProviders().isEmpty());
    assertEquals("working-token", NativePushRegistry.snapshot().get(0).get("token"));
  }

  @Test public void supportIsReevaluatedAndLaterRegistrationCanRecover() {
    NativePushRegistry.unsupported("honor_push");
    NativePushRegistry.pending("honor_push");
    assertTrue(NativePushRegistry.unsupportedProviders().isEmpty());
    assertTrue(NativePushRegistry.isPending());
    NativePushRegistry.token("honor_push", "recovered-token");
    assertFalse(NativePushRegistry.isPending());
    assertTrue(NativePushRegistry.unsupportedProviders().isEmpty());
    assertEquals("recovered-token", NativePushRegistry.snapshot().get(0).get("token"));
  }

  @Test public void stableTokenReadsNeverRegisterAgainAndOnlyChangesNotify() {
    int[] changes={0};
    NativePushRegistry.listener=()->changes[0]++;
    assertTrue(NativePushRegistry.beginRegistration("oppo_push",1_000L));
    assertFalse(NativePushRegistry.beginRegistration("oppo_push",2_000L));
    NativePushRegistry.token("oppo_push","first-id");
    assertEquals(1,changes[0]);
    assertFalse(NativePushRegistry.beginRegistration("oppo_push",120_000L));
    NativePushRegistry.token("oppo_push","first-id");
    assertEquals(1,changes[0]);
    NativePushRegistry.token("oppo_push","rotated-id");
    assertEquals(2,changes[0]);
    assertEquals("rotated-id",NativePushRegistry.snapshot().get(0).get("token"));
  }

  @Test public void missingTokensRetryIndependentlyAndRecoverAfterStuckCallback() {
    assertTrue(NativePushRegistry.beginRegistration("oppo_push",1_000L));
    assertTrue(NativePushRegistry.beginRegistration("huawei_hms",1_100L));
    assertFalse(NativePushRegistry.beginRegistration("oppo_push",60_999L));
    assertTrue(NativePushRegistry.beginRegistration("oppo_push",61_000L));
    NativePushRegistry.token("oppo_push","working-id");
    NativePushRegistry.complete("huawei_hms");
    assertTrue(NativePushRegistry.beginRegistration("huawei_hms",62_000L));
    assertFalse(NativePushRegistry.beginRegistration("oppo_push",62_000L));
  }

  @Test public void losingSupportNotifiesOnceAndClearsCachedToken() {
    NativePushRegistry.token("honor_push","old-token");
    int[] changes={0};
    NativePushRegistry.listener=()->changes[0]++;
    NativePushRegistry.unsupported("honor_push");
    NativePushRegistry.unsupported("honor_push");
    assertEquals(1,changes[0]);
    assertTrue(NativePushRegistry.snapshot().isEmpty());
  }
}
