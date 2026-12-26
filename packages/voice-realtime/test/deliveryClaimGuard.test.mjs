import assert from "node:assert/strict";
import test from "node:test";
import { claimCorrection, detectDeliveryClaim } from "../dist/deliveryClaimGuard.js";

test("delivery claims: detected in speech, corrected unless a send backs them", () => {
  assert.equal(detectDeliveryClaim("I've texted you the link."), "texted");
  assert.equal(detectDeliveryClaim("The link has been texted to you."), "texted");
  assert.equal(detectDeliveryClaim("I just sent it over."), "sent");
  assert.equal(detectDeliveryClaim("You'll get a text with the details shortly."), "text");
  assert.equal(detectDeliveryClaim("Let me check your calendar."), undefined);
  assert.equal(detectDeliveryClaim("I'll text you the link once it's ready."), undefined, "a promise is not a claim");
  assert.match(claimCorrection(["texted"], "Dentist at 3:15 PM."), /nothing was sent/);
  assert.equal(claimCorrection(["emailed"], "I emailed you the itinerary."), undefined, "the answer reports its own send");
  assert.equal(claimCorrection([], "x"), undefined);
});
