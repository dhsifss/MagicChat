package cloud.baizhi.digitinput

import android.app.Activity
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.widget.EditText
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE)
class PasswordMaskTest {
  private lateinit var input: EditText
  private val passwordType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD

  @Before fun setUp() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    input = EditText(activity)
    activity.setContentView(input)
    input.inputType = passwordType
    input.setText("secret")
    input.setSelection(2, 4)
  }

  @Test fun visibilityChangeBeforeNativePropsIsAppliedBeforeDrawing() {
    syncPasswordMask(input)
    // JS effect can reach the UI thread before React Native commits secureTextEntry=false.
    syncPasswordMask(input)
    input.inputType = InputType.TYPE_CLASS_TEXT
    input.setSelection(2, 4)
    // Android only clears its singleton mask when changing inputType, leaving our subclass.
    assertTrue(input.transformationMethod is PasswordTransformationMethod)
    input.viewTreeObserver.dispatchOnPreDraw()

    assertFalse(input.transformationMethod is PasswordTransformationMethod)
    assertEquals("secret", input.transformationMethod.getTransformation(input.text, input).toString())
    assertEquals("secret", input.text.toString())
    assertEquals(2, input.selectionStart)
    assertEquals(4, input.selectionEnd)
  }

  @Test fun hidingBeforeNativePropsRestoresImmediateMaskWithoutChangingTextOrSelection() {
    input.inputType = InputType.TYPE_CLASS_TEXT
    syncPasswordMask(input)
    input.inputType = passwordType
    input.setSelection(2, 4)
    input.viewTreeObserver.dispatchOnPreDraw()

    assertTrue(input.transformationMethod is PasswordTransformationMethod)
    assertNotSame(PasswordTransformationMethod.getInstance(), input.transformationMethod)
    assertEquals("secret", input.text.toString())
    assertEquals(2, input.selectionStart)
    assertEquals(4, input.selectionEnd)
    input.append("x")
    assertEquals("•".repeat(7), input.transformationMethod.getTransformation(input.text, input).toString())
  }

  @Test fun rapidTogglesUseLatestNativeVisibility() {
    syncPasswordMask(input)
    input.inputType = InputType.TYPE_CLASS_TEXT
    syncPasswordMask(input)
    input.inputType = passwordType
    input.viewTreeObserver.dispatchOnPreDraw()
    assertTrue(input.transformationMethod is PasswordTransformationMethod)

    syncPasswordMask(input)
    input.inputType = InputType.TYPE_CLASS_TEXT
    input.viewTreeObserver.dispatchOnPreDraw()
    assertFalse(input.transformationMethod is PasswordTransformationMethod)
    assertEquals("secret", input.text.toString())
  }
}
