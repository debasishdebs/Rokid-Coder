package com.anezium.rokidbus.plugin.agents.onboarding

import com.anezium.rokidbus.plugin.agents.MemoryPrefs
import org.junit.Assert.assertEquals
import org.junit.Test

class OnboardingStepAfterTest {
    private val store = OnboardingStore(MemoryPrefs())

    @Test
    fun a_fresh_run_goes_step_by_step() {
        assertEquals(OnboardingStep.PERMISSIONS, store.stepAfter(OnboardingStep.WELCOME))
        assertEquals(OnboardingStep.GLASSES, store.stepAfter(OnboardingStep.PERMISSIONS))
        assertEquals(OnboardingStep.COMPUTER_CHECKLIST, store.stepAfter(OnboardingStep.GLASSES))
        assertEquals(OnboardingStep.TEST_ALERT, store.stepAfter(OnboardingStep.PAIRING))
        assertEquals(OnboardingStep.SOUNDS, store.stepAfter(OnboardingStep.TEST_ALERT))
        assertEquals(OnboardingStep.DONE, store.stepAfter(OnboardingStep.SOUNDS))
    }

    @Test
    fun finishing_the_glasses_after_skipping_them_does_not_send_the_wearer_back_through_pairing() {
        // Everything but the glasses was done on the first run.
        store.complete(*OnboardingStore.STEPS.filter { it != OnboardingStep.GLASSES }.toTypedArray())
        assertEquals(OnboardingStep.GLASSES, store.firstIncomplete())

        store.complete(OnboardingStep.GLASSES)
        assertEquals(OnboardingStep.DONE, store.stepAfter(OnboardingStep.GLASSES))
    }

    @Test
    fun a_step_finished_earlier_in_the_middle_is_skipped_but_later_ones_are_still_asked() {
        store.complete(OnboardingStep.COMPUTER_CHECKLIST, OnboardingStep.FINISH_ON_COMPUTER)
        assertEquals(OnboardingStep.PAIRING, store.stepAfter(OnboardingStep.GLASSES))
    }
}
