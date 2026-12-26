# Safety and approvals

Your companion can read for you freely, but it asks you before it does something that other people will see. The chapter explains how to set up these approvals on your own box, how they work, and how you can change them.

## Set up approvals first

On a self-hosted box, approvals are on when you install the box. Approvals come by text message, so they work only when both of these are true:

1. Your Twilio number is connected to your box for text messages (see the [Twilio guide](../vps-sandbox/twilio-self-host.md)).
2. Your mobile number is in the **Telephone** app.

Until then, your companion has no way to ask you. It does not send email to people outside, send calendar invites, or post in Slack. Instead, it tells you that the action did not run and why. It still sends email that goes only to your own work email.

If you don't want approvals, switch them off in the **Safety** app. Then your companion does these things without asking you, and the copy to your work email is the only way that you see what it sent. You can also set `JOSHU_ACTION_GUARD_ENABLED=false` or `true` in `/etc/joshu/instance.env`, and that setting wins over the **Safety** app.

The status bar of the **Safety** app shows whether approvals work: "On, by SMS", "On, but no way to ask you", or "Off". Click **Test approval** to check that the texts reach you.

## Approvals by text message

When approvals work, before your companion sends an email to somebody outside, sends a calendar invite, or posts in Slack, it texts your mobile and describes what it wants to do. Each request has a number. Reply **YES** and the number to allow it, for example **YES 5**, or **NO 5** to deny it. When only one request is open, **Y**, **N**, "yes", "ok", "no", and "deny" also work. When more than one request is open, your box texts you the list with the numbers and changes nothing. A longer sentence that starts with "Ok…" counts as normal chat, not as an approval.

If you say no, or if you do not answer within 30 minutes, nothing is sent. You can change the waiting time in the **Safety** app (5, 15, 30, or 60 minutes).

If you answer after the time ran out, or answer a request a second time, your box tells you that the request already ended, and nothing changes.

Approvals of sends come only by text message, so you need your mobile number in the **Telephone** app (see [Getting started](01-getting-started.md#the-four-setup-steps)).

Your companion does not ask before:

- reading mail, calendars, and files;
- sending mail only to your own work email;
- anything that you do yourself, for example mail that you write in jMail.

When your companion emails people outside, it copies (CC) your work email, so you always see what it sent.

## Steps on your computer that need your OK

Your companion does routine work on your computer without asking, for example reading, sorting, and converting files, or making a spreadsheet. It asks you before it:

- deletes or empties your files, or moves them out of your folders;
- sends your files or data from your computer to a website;
- changes a protected setting of your computer.

The question says in plain words what will happen, for example "Delete the folder Consulting?", and names the files. Your companion asks you where you talk to it:

- In jChat, a card shows the question. Click **Yes, delete** or **No**. The yes button names what will happen, so it can also say **Yes, send** or **Yes, go ahead**. The card goes away when you answer, and one line in the chat shows what you said.
- In Slack and Telegram, your companion writes the request in the same chat. Reply **YES** or **NO** with its number there.
- In a text conversation, and for a task that runs in the background, the request comes by text message. Reply **YES** or **NO** with its number.
- In an email, your companion does not run the step. It tells you in its reply email what it wants to do. A YES by email does not count, so ask it again in jChat, in Slack or Telegram, or by text message.

You have 5 minutes to answer. If you do not answer in time, the step does not run, and your companion does not try another way to do it. Each yes counts for one step only.

Some steps never run, and you get no question about them, for example a step that shows passwords or damages your computer. Your companion then tells you what it could not do.

## The Safety app

The **Safety** app has:

- an on and off switch for approvals;
- the waiting time;
- **Test approval**, which sends you a test text so that you can check that approvals reach you;
- a status bar that shows whether approvals work.
- **Changes in Office**: whether your companion asks you before it changes an open Word, Excel, or PowerPoint file. See [Office](09-desktop-apps.md#office).

## When your companion needs you in the browser

Some steps on websites are for you only: two-factor codes, payments, final confirmations, and signing in until you save the login (see "Saved logins" below). When your companion reaches such a step, it sends you a link with its answer, for example by text when you asked by text or by phone. The link opens a page on your own desktop address. Open the link on your phone and sign in with your desktop username and password. You must sign in each time, also when you are already signed in on your desktop.

The page shows what your companion needs, a live picture of the website, and normal text fields below the picture. Type into the fields, not into the picture, then tap **Fill and continue**. When you are finished, tap **I'm done**, or just reply to your companion's text. About 20 seconds later, your companion tells you what happened next.

- Use two fingers on the picture to scroll or zoom.
- If a drop-down list does not open in the picture, choose the value in the fields below.
- **More Options** helps with unusual pages.
- The link works for 45 minutes, longer while you use it, and at most 3 hours.

## Saved logins

> **Coming soon:** saved logins come with a later update of your box.

Your companion can sign in to a website for you after you save your login for that website. A saved login is your username and your password for one website. Your companion never sees the password. The password stays on your box, and your box puts it only into the sign-in page of the website that you saved it for.

Save a login for a website where you are fine with your companion working alone, for example a supplier, a booking site, or a news site. If you want to see each visit to a website yourself, for example your bank, do not save its login, and your companion keeps sending you a link.

**Save a login when you sign in.** When your companion reaches a sign-in page, it sends you a link, as before. Type your username and your password into the fields below the picture and tap **Fill and continue**. The page then asks whether to save the login. Tap **Save**, and then **I'm done**.

> **You:** What did my last order from Harbor Supply cost?
>
> **Mina:** I need you to sign in to Harbor Supply once. Here is the link. If you save the login on that page, I can sign in myself next time.
>
> *(You open the link, sign in, tap **Save**, and tap **I'm done**.)*
>
> **Mina:** Thanks. Your last order was $182.40, on March 3.
>
> **You** (a week later): Did Harbor Supply ship the new order?
>
> **Mina:** Yes, it shipped yesterday. I signed in with your saved login.

**Add a login on your desktop.** Open jWeb, open **Logins**, and choose **Add**. Type the address of the website, your username, and your password, and choose **Save**. Use this way when you are at your desktop. A password that you type into the picture of the website in jWeb is not saved.

**Bring your logins from Chrome.** In Chrome on your computer, open the Google Password Manager, open its settings, and choose **Export passwords**. Chrome saves a file. In jWeb, open **Logins**, choose **Import from Chrome**, and pick that file. jWeb shows the websites of the file. Tick the websites that your companion may use, and choose **Import**. Your box saves the logins of the ticked websites and throws the file away. Then delete the file from your computer, because it holds all your passwords in plain text.

**See and remove your saved logins.** **Logins** in jWeb lists each saved login with its website and username. It never shows a password. To stop your companion from signing in to a website, choose **Remove** next to its login. Your companion then sends you a link the next time that website asks for a sign-in.

**What still comes to you.** Your companion sends you a link, as before, when a website asks for a two-factor code, a passkey, a check that you are a person, a payment, or a final confirmation. A saved login does not change that.

Keep these limits in mind:

- A saved login works only on the address where you saved it. A login for `www.harborsupply.com` is not used on another address of the same company, for example a shop in another country. Save a second login for that address.
- When you change your password on a website, the saved login stops working. Your companion sends you a link, and the page offers to replace the saved login when you sign in.
- The import brings usernames and passwords. It does not bring passkeys, and it does not sign you in on the websites, so the first visit to a website can still ask you for a code.
- A password that you type into the picture in jWeb is not saved. Use the link page or **Logins**.

## Multiplayer safety

Teams in Multiplayer have extra protections. See [Safety in Multiplayer](08-multiplayer.md#safety).

Next: [How to use Multiplayer](08-multiplayer.md).
