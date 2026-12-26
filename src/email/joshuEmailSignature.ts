/**
 * The signature helpers of the box. `@joshu/email-signature` builds the HTML, and the control plane
 * uses that package too, so the rule for a self-hosted box is here.
 */
import { buildJoshuSignedEmailHtml as buildSignedHtml, type JoshuEmailSignatureInput } from "@joshu/email-signature";
import { isStandaloneSelfHost } from "../boxSecrets/resolve.js";

export { formatJoshuSignatureRoleLine, plainTextToSimpleEmailHtml, type JoshuEmailSignatureInput } from "@joshu/email-signature";

/** A signed outbound email of this box. The signature of a self-hosted box has no signup link. */
export function buildJoshuSignedEmailHtml(body: string, signature: JoshuEmailSignatureInput): string {
  return buildSignedHtml(body, { ...signature, hideSignupCta: signature.hideSignupCta || isStandaloneSelfHost() });
}
