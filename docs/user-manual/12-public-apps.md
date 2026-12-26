# Public apps

Your companion can build a small app for you and put it online for other people. For example, your warehouse team can use a shipping calculator, or your customers can use a price quote page. The people who use the app don't need a Joshu, and they never see your desktop.

## Build an app

Open **Apps** on your desktop and click **New app**. Tell your companion in the chat panel what the app should do, in your own words. Your companion builds the app, and it shows in your list with the button **Open preview**. You can also ask in jChat, and your companion sends you a preview link.

> **You:** Build me a shipping calculator. My team types in the number of boxes and the zip code, and it shows how many pallets we need.
>
> **Mina:** The shipping calculator is ready. Open the preview, try it, and tell me what to change.

Open the preview and try the app. Ask for changes until you like the app, for example "add a field for the weight" or "make the result bigger". The chat panel knows which app you have open, so you can just say "make this blue".

The preview link is for you, so don't send it to other people. A preview link stops working after one day. If you need another one, ask your companion.

If your companion built an app for you earlier, you don't need to start again. Say "put the shipping calculator online", and your companion moves the app.

## Put the app online

When you like the app, click **Put online** and choose who gets in. **Apps** then shows the address, and the passcode when you chose a passcode. Click **Copy** and send both to the people who use the app.

You can also tell your companion to put it online:

> **You:** Put it online with a passcode.
>
> **Mina:** Put "Shipping calculator" online? People with the passcode can use it.
>
> *(You click **Put online**.)*

> **Mina:** The shipping calculator is online at `https://shipping-calculator.<your apps domain>`. The passcode is `harbor-lamp-42`. Send both to your team.

You choose who gets in:

- **Anyone with the address.** The app opens for each person who has the address.
- **Only people with the passcode.** The app asks for the passcode first. Your box makes the passcode and shows it one time. Click **Choose your own** if you want another one.

If you don't say who gets in, your companion asks you.

When you ask your companion to put an app online, it always asks you first, also when you switched approvals off in the **Safety** app. The question comes in jChat when you asked in jChat. When you asked by text message, the question comes by text message.

The address stays the same. It does not change when your companion changes the app, and it does not change when your box restarts. After a restart, your box starts the app again by itself.

## Change an app that is online

Ask your companion for the change. When the change is ready, the people who use the app get the new version at the same address.

## Name and manage your apps

**Apps** lists each app with its name, whether it is online, and how many people opened it today. Click an app to see its address and who gets in.

- **Name.** Click the name, type a new one, and press Enter. The address stays the same, so the links that you sent still work.
- **Icon.** Click the icon next to the name and pick another one. Only you see it, in **Apps** and on your desktop.
- **Add to desktop** puts an icon for the app on your desktop, next to your other apps. Double-click it to open the app. If the window stays empty, right-click the icon and choose **Open in New Tab**. **Remove from desktop** takes the icon away again, and the app stays online. You can do this while the app is online.
- **Who gets in.** Change it at any time, also while the app is online.
- **Take offline** stops the app within one minute. People who open the address see the page "This app is not available". The icon on your desktop goes away too, and it comes back when you put the app online again.
- **Put online** brings the app back at the same address.
- **New passcode** replaces the passcode. Type your own, with at least 6 characters, or let your box make one. Capital letters make no difference. The old passcode stops working, so use **New passcode** when somebody should not get in any more.
- **Delete** removes the app and what people typed into it. **Apps** asks you one time first. The address then stops working for good.

You can ask your companion for each of these too, except for a new passcode, the icon, and the desktop.

## What an app can reach

An app runs apart from the rest of your Joshu. It has its own folder, and it cannot read your files, your mail, your calendar, your companion's memory, or the accounts that you connected. The people who use the app cannot talk to your companion through it.

Sometimes an app needs another service of yours, for example your inventory system. Get a key from that service and give the key to your companion for the app. The app keeps the key for itself, and the people who use the app never see it.

The app can reach another service only over the web, the way a browser does. It cannot connect to a database directly.

The app saves what people type in its own folder. Your companion can read that folder for you, for example when you ask "which quotes did customers ask for this week?".

## Limits

The address and the passcode:

- An app has one passcode, and it is the same for everybody. An app has no separate account for each person. After 10 wrong passcodes, a person waits 10 minutes before the next try.
- If you show an app with a passcode inside a page of another website, some browsers ask for the passcode at each visit.

An app runs on your box:

- While your box restarts or gets an update, the app does not open for a few minutes.
- You can have 5 apps online at the same time. Take one offline before you put a sixth one online.
- A very busy app is slowed down, so that your companion keeps working. Each person can send about 120 requests each minute, and an app that uses more than its share of memory starts again.

On a box that you run yourself, each app needs a web address that points to your box. Set up one apps domain for your box before you put the first app online. The [self-host guide](../self-host.md) explains how.

Your server must also let the box run each app apart from your data. If it does not, your companion tells you that public apps are not available, and the self-host guide explains what to change.

Next: [Help and common questions](13-help.md).
