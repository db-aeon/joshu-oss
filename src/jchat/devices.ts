/**
 * The device of each owner message in jChat (change mobile-view, design D9).
 *
 * jChat adds `surface: "phone"` to a `send` operation when it runs inside the phone home screen
 * (mobile.html of the desktop). The relay appends one line for each owner message to
 * `<Joshu state>/jchat/devices.jsonl`: the time, the jChat session id, and the device. The line
 * holds no message text. Skill owner-engagement-audit counts the lines of a report period.
 */
import fs from "node:fs";
import path from "node:path";

export type JChatDevice = "phone" | "other";

export interface JChatDeviceLine {
  at: string;
  sessionId: string;
  device: JChatDevice;
}

/** The device that a `send` frame of jChat names; anything but `phone` is `other`. */
export function deviceOfFrame(frame: Record<string, unknown>): JChatDevice {
  return frame.surface === "phone" ? "phone" : "other";
}

export class JChatDeviceLog {
  readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "jchat", "devices.jsonl");
  }

  append(input: { sessionId: string; device: JChatDevice; at?: Date }): void {
    const line: JChatDeviceLine = {
      at: (input.at ?? new Date()).toISOString(),
      sessionId: input.sessionId,
      device: input.device,
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(line)}\n`, "utf8");
  }
}
