/**
 * Who can use the AI keys of Welcome, and the status, the snapshots, and the soft factory apply of
 * the Box State page (spec box-setup-access).
 * Caddy sends each /joshu/* request from the internet to the Joshu API, so these routes need the
 * desktop session of the owner or a direct localhost request.
 */
import type { Request, RequestHandler } from "express";
import { verifyArozosDesktopSession } from "./httpLocalhost.js";

export function boxStateGate(allow: (req: Request) => Promise<boolean> = verifyArozosDesktopSession): RequestHandler {
  return (req, res, next) => {
    allow(req).then(
      (ok) => (ok ? next() : void res.status(403).json({ error: "Sign in to your desktop, and try again." })),
      next,
    );
  };
}
