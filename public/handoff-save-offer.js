/**
 * The save offer of the browser handoff page (change saved-logins, spec saved-logins,
 * requirement "The browser handoff page offers to save a login").
 *
 * After the owner fills a username and a sign-in password and taps **Fill and continue**, the
 * answer of the fill names the website and the username, and this strip asks whether to save the
 * login. The strip is between the picture and the fields, so it does not cover **I'm done**. The
 * page never gets the password back: the server kept it from the fill, and **Save** only says yes.
 *
 * The module takes its elements and its calls as arguments, so the test runs it with no browser.
 *
 * @param {object} deps
 * @param {HTMLElement} deps.boxEl      The strip. Hidden when there is no question and no result.
 * @param {HTMLElement} deps.textEl     The question, and then the result.
 * @param {HTMLElement} deps.actionsEl  The parent of the two buttons.
 * @param {HTMLButtonElement} deps.saveBtn
 * @param {HTMLButtonElement} deps.notNowBtn
 * @param {() => Promise<{website?: string, replaced?: boolean}>} deps.save   Tells the server to save the kept login.
 * @param {() => Promise<unknown>} deps.decline   Tells the server to drop the kept login.
 */
export function createSaveOffer({ boxEl, textEl, actionsEl, saveBtn, notNowBtn, save, decline }) {
  /** The offer on the page: { website, username, replaces }, or null. */
  let offer = null;
  let busy = false;

  const question = (current) =>
    current.replaces
      ? `A login of ${current.username} for ${current.website} is already saved. Save replaces it with the password that you typed.`
      : `Save the login of ${current.username} for ${current.website}? Your companion can then sign in to this website by itself.`;

  const render = () => {
    boxEl.hidden = !offer && !textEl.textContent;
    actionsEl.hidden = !offer;
    saveBtn.disabled = busy;
    notNowBtn.disabled = busy;
  };

  /** Shows the question for the offer of a fill. No offer leaves the strip as it is. */
  const show = (next) => {
    if (!next || typeof next.website !== "string" || typeof next.username !== "string") return;
    offer = { website: next.website, username: next.username, replaces: next.replaces === true };
    textEl.textContent = question(offer);
    render();
  };

  const finish = (text) => {
    offer = null;
    busy = false;
    textEl.textContent = text;
    render();
  };

  saveBtn.addEventListener("click", async () => {
    if (!offer || busy) return;
    const current = offer;
    busy = true;
    render();
    try {
      const result = await save();
      finish(
        result?.replaced
          ? `Saved. Your companion now signs in to ${current.website} with the new password.`
          : `Saved. Your companion can now sign in to ${current.website} by itself.`,
      );
    } catch {
      // The server kept the login for one try. The owner can add it in jWeb later.
      finish("The login was not saved. You can add it later in Logins in jWeb.");
    }
  });

  notNowBtn.addEventListener("click", async () => {
    if (!offer || busy) return;
    finish("");
    try {
      await decline();
    } catch {
      /* The server drops the login by itself at the end of the handoff, or after 10 minutes. */
    }
  });

  render();
  return { show, pending: () => offer !== null };
}
