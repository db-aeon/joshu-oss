import "@joshu/design-system/typography.css";
import "@joshu/design-system/tokens.css";
import "@joshu/design-system/base.css";
import "./styles.css";

import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const API = "/joshu/api/telephone";

type Channel = "sms" | "email" | "call" | "slack" | "telegram";

const CHANNELS: readonly Channel[] = ["sms", "email", "call", "slack", "telegram"];

const CHANNEL_LABELS: Record<Channel, string> = {
  sms: "Text message",
  email: "Email",
  call: "Phone call",
  slack: "Slack",
  telegram: "Telegram",
};

function sameOrder(a: readonly Channel[], b: readonly Channel[]): boolean {
  return a.length === b.length && a.every((c, i) => c === b[i]);
}

type TelephoneStatus = {
  phoneNumber: string;
  phoneNumberDisplay: string;
  thinkPasswordConfigured: boolean;
  ownerCaller: string;
  ownerCallerDisplay: string;
  ownerCallerConfigured: boolean;
  pstnEnabled: boolean;
  pinConfigured: boolean;
  pinLength: number;
  trustVerifiedCallerId: boolean;
  /** Channel choice: the first of sms and email in the channel order. */
  ownerChannelChoice: "sms" | "email";
  /** Channel order: the channels that Joshu tries, first one first. */
  ownerChannelOrder: Channel[];
  /** For each channel, whether it is set up on the box. */
  channelSetup?: Record<Channel, boolean>;
  sources: {
    phoneNumber: "settings-file" | "env" | "unset";
    thinkPassword: "settings-file" | "env" | "unset";
    ownerCaller: "settings-file" | "env" | "unset";
  };
};

function App() {
  const [status, setStatus] = useState<TelephoneStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<"passphrase" | "owner" | "pin" | "trust" | "channel" | null>(null);
  const [draftPin, setDraftPin] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  /** The passphrase while Show is on; the status never holds it. */
  const [shownPassphrase, setShownPassphrase] = useState<string | null>(null);
  const [draftPassphrase, setDraftPassphrase] = useState("");
  const [draftOwnerCaller, setDraftOwnerCaller] = useState("");
  /** The channel order as the owner edits it, before Save order. */
  const [draftOrder, setDraftOrder] = useState<Channel[]>([]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(API, { cache: "no-store" });
      if (!res.ok) throw new Error(await res.text());
      const json = (await res.json()) as { telephone: TelephoneStatus };
      setStatus(json.telephone);
      // Never prefill the edit box with the live passphrase — Show/Hide covers that.
      setDraftPassphrase("");
      setShownPassphrase(null);
      setDraftOwnerCaller(json.telephone.ownerCaller || "");
      setDraftOrder(json.telephone.ownerChannelOrder ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const putTelephone = async (body: Record<string, string | boolean | Channel[]>) => {
    const res = await fetch(API, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { error?: string; telephone?: TelephoneStatus; note?: string };
    if (!res.ok) throw new Error(json.error || res.statusText);
    if (json.telephone) {
      setStatus(json.telephone);
      setDraftOwnerCaller(json.telephone.ownerCaller || "");
      setDraftOrder(json.telephone.ownerChannelOrder ?? []);
    }
    setMessage(json.note || "Saved.");
  };

  const togglePassphrase = async () => {
    if (shownPassphrase !== null) {
      setShownPassphrase(null);
      return;
    }
    setError("");
    try {
      const res = await fetch(`${API}/passphrase`, { method: "POST", cache: "no-store" });
      const json = (await res.json()) as { error?: string; thinkPassword?: string };
      if (!res.ok) throw new Error(json.error || res.statusText);
      setShownPassphrase(json.thinkPassword ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const savePassphrase = async () => {
    setSaving("passphrase");
    setError("");
    setMessage("");
    try {
      await putTelephone({ thinkPassword: draftPassphrase });
      setDraftPassphrase("");
      setShownPassphrase(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  const saveOwnerCaller = async () => {
    setSaving("owner");
    setError("");
    setMessage("");
    try {
      await putTelephone({ ownerCaller: draftOwnerCaller.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  const savePin = async (pin: string) => {
    setSaving("pin");
    setError("");
    setMessage("");
    try {
      await putTelephone({ pin });
      setDraftPin("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  const saveTrust = async (trustVerifiedCallerId: boolean) => {
    setSaving("trust");
    setError("");
    setMessage("");
    try {
      await putTelephone({ trustVerifiedCallerId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  /** Move the channel at `index` one place up (-1) or down (+1) in the draft order. */
  const moveChannel = (index: number, step: -1 | 1) => {
    setDraftOrder((order) => {
      const target = index + step;
      if (target < 0 || target >= order.length) return order;
      const next = [...order];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const removeChannel = (channel: Channel) => {
    setDraftOrder((order) => (order.length > 1 ? order.filter((c) => c !== channel) : order));
  };

  const addChannel = (channel: Channel) => {
    setDraftOrder((order) => (order.includes(channel) ? order : [...order, channel]));
  };

  const saveChannelOrder = async () => {
    setSaving("channel");
    setError("");
    setMessage("");
    try {
      await putTelephone({ ownerChannelOrder: draftOrder });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  const savedOrder = status?.ownerChannelOrder ?? [];
  const orderChanged = !sameOrder(draftOrder, savedOrder);
  const removedChannels = CHANNELS.filter((c) => !draftOrder.includes(c));

  const copyNumber = async () => {
    if (!status?.phoneNumber) return;
    try {
      await navigator.clipboard.writeText(status.phoneNumber);
      setMessage("Phone number copied.");
    } catch {
      setError("Could not copy to clipboard.");
    }
  };

  return (
    <div className="app">
      <header>
        <p className="eyebrow">Joshu</p>
        <h1>Telephone</h1>
        <p className="sub">
          Box number, your mobile (SMS approvals), and the spoken unlock passphrase for inbound calls.
        </p>
      </header>

      {error ? <div className="banner error">{error}</div> : null}
      {message ? <div className="banner ok">{message}</div> : null}

      <section className="card">
        <h2>
          Phone number
          {status ? (
            <span className={`status-pill ${status.pstnEnabled ? "on" : "off"}`}>
              {status.pstnEnabled ? "PSTN on" : "PSTN off"}
            </span>
          ) : null}
        </h2>
        {loading && !status ? (
          <p className="muted">Loading…</p>
        ) : status?.phoneNumber ? (
          <>
            <p className="phone-display">{status.phoneNumberDisplay || status.phoneNumber}</p>
            <p className="muted">E.164: {status.phoneNumber}</p>
            <div className="actions">
              <button type="button" onClick={() => void copyNumber()}>
                Copy number
              </button>
              <button type="button" onClick={() => void refresh()} disabled={loading}>
                Refresh
              </button>
            </div>
          </>
        ) : (
          <p className="muted">
            No phone number is assigned yet. Fleet boxes get a number when Twilio provisioning
            finishes; self-host can set <code>TWILIO_PHONE_NUMBER</code> in the environment.
          </p>
        )}
      </section>

      <section className="card">
        <h2>Your mobile</h2>
        <p className="hint muted" style={{ marginTop: 0 }}>
          Joshu texts this number for write approvals (reply Y/N) and uses it to recognize you on
          inbound calls. This is <em>your</em> cell, not the box number above.
        </p>
        {status?.ownerCallerConfigured ? (
          <p className="muted" style={{ marginBottom: "0.85rem" }}>
            Current: {status.ownerCallerDisplay || status.ownerCaller}
            {status.sources.ownerCaller === "env" ? " (from box env)" : ""}
          </p>
        ) : (
          <p className="muted">No owner mobile yet — SMS approvals stay off until one is saved.</p>
        )}
        <div className="field">
          <label htmlFor="owner-caller">Mobile number</label>
          <input
            id="owner-caller"
            type="tel"
            autoComplete="tel"
            inputMode="tel"
            value={draftOwnerCaller}
            onChange={(e) => setDraftOwnerCaller(e.target.value)}
            placeholder="+1 555 123 4567"
          />
          <p className="hint">Saved on this box. Takes effect immediately — no restart.</p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={saving !== null}
            onClick={() => void saveOwnerCaller()}
          >
            {saving === "owner" ? "Saving…" : "Save mobile"}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>How should Joshu reach you?</h2>
        <p className="hint muted" style={{ marginTop: 0 }}>
          When your companion has a result or a question for you, it tries these channels in this order.
          If a channel does not work, it tries the next one. A request that you made on a call gets a call
          back first. Approval requests always come by text message. You can also tell your companion, for
          example "Email me first, then text".
        </p>
        <ol className="channel-order" aria-label="Channel order">
          {draftOrder.map((channel, index) => {
            const setUp = status?.channelSetup ? status.channelSetup[channel] : true;
            const label = CHANNEL_LABELS[channel];
            return (
              <li key={channel} className="channel-row">
                <span className="channel-name">
                  {index + 1}. {label}
                  {!setUp ? (
                    <span className="status-pill off" title="Your companion skips this channel until it is set up.">
                      Not set up
                    </span>
                  ) : null}
                </span>
                <span className="channel-buttons">
                  <button
                    type="button"
                    aria-label={`Move ${label} up`}
                    disabled={saving !== null || index === 0}
                    onClick={() => moveChannel(index, -1)}
                  >
                    Up
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${label} down`}
                    disabled={saving !== null || index === draftOrder.length - 1}
                    onClick={() => moveChannel(index, 1)}
                  >
                    Down
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    disabled={saving !== null || draftOrder.length <= 1}
                    onClick={() => removeChannel(channel)}
                  >
                    Remove
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
        {removedChannels.length ? (
          <div className="channel-removed">
            <p className="muted">Not in your order:</p>
            <div className="actions">
              {removedChannels.map((channel) => (
                <button
                  key={channel}
                  type="button"
                  aria-label={`Add ${CHANNEL_LABELS[channel]} back`}
                  disabled={saving !== null || !status}
                  onClick={() => addChannel(channel)}
                >
                  Add {CHANNEL_LABELS[channel]}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <p className="hint muted">
          A channel marked Not set up stays in your order, and your companion skips it until it is set up.
        </p>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={saving !== null || !status || !orderChanged || draftOrder.length === 0}
            onClick={() => void saveChannelOrder()}
          >
            {saving === "channel" ? "Saving…" : "Save order"}
          </button>
          {orderChanged ? (
            <button type="button" disabled={saving !== null} onClick={() => setDraftOrder(savedOrder)}>
              Undo changes
            </button>
          ) : null}
        </div>
      </section>

      <section className="card">
        <h2>Think passphrase</h2>
        <p className="hint muted" style={{ marginTop: 0 }}>
          Callers must say this phrase at the start of every call (three wrong tries hang up). Use two
          distinct words of two or more syllables that are easy to hear on a noisy line (for example{" "}
          <em>harbor lantern</em>) — short or rhyming words get misheard.
        </p>
        {status?.thinkPasswordConfigured ? (
          <div className="passphrase-row" style={{ marginBottom: "0.85rem" }}>
            <code>{shownPassphrase ?? "•••• ••••"}</code>
            <button type="button" onClick={() => void togglePassphrase()}>
              {shownPassphrase !== null ? "Hide" : "Show"}
            </button>
          </div>
        ) : (
          <p className="muted">No passphrase set — inbound phone stays disabled until one is saved.</p>
        )}
        <div className="field">
          <label htmlFor="passphrase">New passphrase</label>
          <input
            id="passphrase"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={draftPassphrase}
            onChange={(e) => setDraftPassphrase(e.target.value)}
            placeholder="two short words"
          />
          <p className="hint">Saved on this box. Takes effect on the next inbound call.</p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={saving !== null || !draftPassphrase.trim()}
            onClick={() => void savePassphrase()}
          >
            {saving === "passphrase" ? "Saving…" : "Save passphrase"}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Keypad PIN</h2>
        <p className="hint muted" style={{ marginTop: 0 }}>
          Instead of saying the passphrase, you can key in a PIN — handy on a noisy line. Use 6 digits
          that are not a pattern. Only a scrambled copy is stored on this box.
        </p>
        <p className="muted" style={{ marginBottom: "0.85rem" }}>
          {status?.pinConfigured ? `PIN set (${status.pinLength} digits).` : "No PIN — callers say the passphrase."}
        </p>
        <div className="field">
          <label htmlFor="pin">New PIN</label>
          <input
            id="pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={8}
            value={draftPin}
            onChange={(e) => setDraftPin(e.target.value.replace(/\D/g, ""))}
            placeholder="4–8 digits"
          />
        </div>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={saving !== null || draftPin.length < 4}
            onClick={() => void savePin(draftPin)}
          >
            {saving === "pin" ? "Saving…" : "Save PIN"}
          </button>
          {status?.pinConfigured ? (
            <button type="button" disabled={saving !== null} onClick={() => void savePin("")}>
              Remove PIN
            </button>
          ) : null}
        </div>
      </section>

      <section className="card">
        <h2>Skip the passphrase from my phone</h2>
        <p className="hint muted" style={{ marginTop: 0 }}>
          When you call from your mobile above and your carrier fully verifies the caller ID, Joshu
          answers without asking for the passphrase. Anyone who can use your unlocked phone gets in
          too, so leave this off if that worries you. Callbacks from Joshu always ask.
        </p>
        <label className="toggle-row">
          <input
            type="checkbox"
            checked={Boolean(status?.trustVerifiedCallerId)}
            disabled={saving !== null || !status?.ownerCallerConfigured}
            onChange={(e) => void saveTrust(e.target.checked)}
          />
          <span>
            {status?.ownerCallerConfigured
              ? "Skip the passphrase for verified calls from my mobile"
              : "Save your mobile number first"}
          </span>
        </label>
      </section>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
