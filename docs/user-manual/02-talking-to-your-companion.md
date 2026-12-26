# Talking to your companion

You can reach your companion in six ways. It is the same companion each time, with the same knowledge of you, so use whatever is easiest at the moment.

jChat works on every box. Each of the other channels needs a service that you set up yourself (see [Optional services](01-getting-started.md#optional-services)). Text messages and phone calls need your own Twilio number, email needs your own Nylas account, and Slack and Telegram need a one-time setup in the **Safety** app.

| Channel | Best for |
|---|---|
| Text message (SMS) | Quick requests on the go, and answering your companion's questions |
| Phone call | Talking things through while you drive or walk |
| jChat on your desktop | Longer work, setup, and anything with files |
| Email | Requests that come with attachments, and meetings to schedule |
| Slack | Asking from where your team already works |
| Telegram | Quick requests, if you prefer Telegram to text messages |

## Text messages

Text your companion's phone number, which you find in the **Telephone** app. Your companion answers only texts from the mobile number in your profile, so add your mobile first (see [Getting started](01-getting-started.md#the-four-setup-steps)).

Texts work only after you connect the SMS side of your Twilio number to your box, as the [Twilio guide](../vps-sandbox/twilio-self-host.md) describes. For US mobile numbers, the number also needs an approved A2P 10DLC registration on your Twilio account.

- Replies are short and plain. A long answer can come as up to four texts.
- If your companion needs more than a few seconds, it texts that it is on it and that you don't need to wait. The result comes as a text when the work is done.
- If you send a second text while your companion still writes a reply, the second text waits until that reply is done, and then it gets its own answer.
- After about 30 minutes of quiet, the next text starts a new conversation.
- **STOP** turns off all texts from your companion, and **START** turns them on again. **HELP** sends a short help message. Note that **CANCEL** on its own also turns off texts. To cancel a request, say "cancel that" or "never mind" instead.

## Phone calls

Call your companion's number. Calls work after you connect your Twilio number to your box and add a Gemini API key, as the [Twilio guide](../vps-sandbox/twilio-self-host.md) describes. Before your companion talks to you, it asks for your passphrase or your keypad PIN (see [Your phone passphrase](01-getting-started.md#your-phone-passphrase)). You hear "Unlocked", and then your companion greets you and tells you about any news that you have not heard yet.

- On a call, your companion takes notes while you talk. When you ask for something that takes a while, it says that it started on it, and the call goes on. You can ask for the next thing at once, or talk about something else. You never wait in silence while your companion works.
- When the call ends, your companion goes over your notes once more. Each thing that you asked for becomes a task in a project, also when you only mentioned it in passing.
- Your companion never reads links aloud. It texts them to you.
- Say "No, that's it" to end the call.

When a request on a call takes long, your companion tells you that it will call you back when the work is done or when it needs you, and that you can say "text me" instead. You can also stay on the line and hear the result there. See [How your companion reaches you](#how-your-companion-reaches-you).

A callback comes during your working hours, or between 07:00 and 22:00 soon after you last talked. At other times your companion uses the next channel in your order. A callback asks for your passphrase. If you miss it, your companion leaves a short voicemail and sends you the details in writing. Say "Call me back" on any channel to get a call now.

## jChat

> **Coming soon:** the jChat that this section describes comes with the next release of Joshu.

Open **jChat** from its icon on your desktop. jChat opens in a large window. Your past chats are in a list on the left, and a new chat is on the right.

Type your request and press Enter. While your companion works, one line shows what it does at the moment, for example "Searching the web". When it is done, the line says what it did, for example "Searched the web, read 3 pages", with a check mark if no step failed. Click the line to see each step, and click a step to see what your companion looked for and what it found. The answer comes below the line.

> **You:** Find a dentist near Sam's office who is open on Saturdays.
>
> *Searched the web: dentist open Saturday near 5th Street*
>
> *Read a page: smileworks.example.com/hours*
>
> **Mina:** Smile Works on 5th Street is open on Saturdays from 9 to 2, and it is a four-minute walk from Sam's office. Do you want me to put a reminder on your calendar to call them on Monday?
>
> [Yes, Monday morning] [No thanks]

When your companion asks a question with choices, like the one above, click a choice to answer. You can also type your answer.

- **Stop:** click **Stop** while your companion works, and it stops working on that request. A step that already finished stays done. For example, an email that your companion already sent is not called back.
- **Copy:** click the copy button below an answer to copy the whole answer. The newest answer always shows the button. For an older answer, or for a message that you sent, hover over it first. On a phone, tap it first.
- **Edit:** hover over a message that you sent and click the pencil below it. On a phone, tap the message first. Change the text and send it again, and your companion answers the new text. Everything after that message in the chat is replaced by the new answer.
- **Files:** drag a photo, a PDF, or a document into the chat, paste it, or click the paper clip. Your companion reads the file with your message. One message can have up to 10 files, and each file can be up to 25 MB. jChat tells you when a file is too big. The files stay with your message, also when you open the chat again later. Each file shows with its name, and a photo shows as a picture. Click a file to open it. When you edit a message, its files go with it again.
- **Files and folders in an answer:** when your companion names a file or a folder that is on your desktop, the name is a link. Click a folder to open it in **Files**, or click a file to open it in its app.
- **Long answers:** a long piece of writing or code opens in a panel next to the chat. Click **Copy** to copy it, or close the panel to go back to the chat.
- **Past chats:** the chat with the newest message is first in the list. Click a chat to open it. A long chat opens at its newest messages, and the older messages load as you scroll up. Type in the search box above the list to find a chat by its title. Click the three dots next to a chat to rename it or delete it. jChat asks you to confirm a delete, because a deleted chat cannot be brought back.
- **If something does not load:** jChat says what did not load, for example "This chat did not load.", and shows **Try again**. If jChat says "The connection to your box dropped. Connecting again.", wait a moment. Your messages stay on the screen, and the line goes away when the connection is back.
- **Talk:** click the microphone to talk instead of typing. Say "wait until I finish" if you want to dictate a longer message.
- **Apps:** say "open mail" or "open browser" to open an app. Your companion can also open files and apps on your screen for you.
- **Dark mode:** jChat uses dark colors when your computer is set to dark mode.
- Closing jChat does not stop the work on a task. The result of a request from jChat waits for you in jChat.
- When you talk to your companion by voice in jChat, it works as on a phone call. It takes notes, keeps talking with you while the work runs, and makes each thing that you asked for into a task when you stop talking. The result comes in jChat.

The avatar in the taskbar opens a smaller chat panel on the right that keeps its conversation. In the panel, the list of past chats and the panel for long answers open on top of the chat.

A message appears when an answer arrives while jChat is hidden. If an answer comes back as an error, type **continue**.

Chats from before this version of jChat are in the list too. They show your messages and the answers, but not the steps.

The list has only your chats in jChat. Your texts, calls, emails, and Slack messages with your companion are not in it.

Approvals still come by text message, not as buttons in jChat (see [Safety and approvals](07-safety-and-approvals.md)). If your companion needs your OK to run a command on your box during a jChat request, jChat cannot ask you yet. The request waits up to 5 minutes and then goes on without the command.

The chat panels inside **jMail**, **jNotes**, and **jWhiteboard** keep their older look for now.

## Email

> **Coming soon:** email to your companion as this section describes comes with the next release of Joshu.

Your companion can have its own email address on a domain that you own, for example `mina@example.com`. You create the address with your Nylas account in the Welcome app or in **jMail**, under **Setup** (see the [agent mailbox guide](../nylas-agent-mailbox.md)). Your companion checks its mail about every 10 minutes.

**Email your companion the same way you text it.** When you write to your companion and nobody else is on the email, your companion reads your email the same way as a text message. It knows your projects and tasks, so you can ask for something new, answer its question, add a detail, or close a task. Your companion answers every such email in the same thread, usually within about 10 minutes, also when you only ask it to save something or to change how it works for you. A reply of only "Thanks" or "OK" needs no answer, so your companion does not reply to it.

> **You** (email to Mina, subject "Save for later"): Blog posts for March. Follow up with Sam about the price list. Ideas for the spring offsite.
>
> **Mina:** I saved three to-dos for you: the blog posts in your Marketing project, Sam's price list in Harbor client, and the offsite ideas in Team events. I won't start any of them until you tell me to.

When a request takes longer, your companion tells you that it is on it, and the result comes back to you as a reply in the same thread. Files come attached when that helps, for example a PDF or a slide deck.

**Forward an email.** Forward an email to your companion with your request, for example "Can you set this up?" Your companion works on it like any request. When the email asks for a meeting, your companion arranges it the usual way: it offers times to the other person and asks for your approval by text before it sends (see [Schedule a meeting](03-mail-calendar-and-meetings.md#schedule-a-meeting)).

**Email with other people on it.** When anybody else is on your email, in To or in CC, your companion treats the email as a conversation with that person, not as a private request to your companion. It files the email, and it schedules a meeting when you asked it to. For any other request on such an email, your companion does not act from the email, and it replies only to you to say so. To get that request done, write to your companion alone, forward the email, or text or chat your companion.

**Copy it on emails.** When you add your companion in To or CC, or when you write "copying my assistant" in an email, your companion can act on that thread, for example to schedule a meeting. If you do not include it, your companion only files the email into the right project.

See [Mail, calendar, and meetings](03-mail-calendar-and-meetings.md) for more.

## Slack and Telegram

In Slack, send your companion a direct message. To talk with your companion in a channel, invite it first with `/invite @<companion>`, and then mention it. In a group direct message with your companion and other people, start your message with the name of your companion, for example "Mina, please book a call with Sam on Tuesday", or mention it. Your companion reads the recent messages of the group so it knows what "this meeting" means, and it does not answer messages that you and the other people send to each other. In Telegram, send it a direct message.

In a Slack channel, your companion answers only a message that mentions it. When you mention it, it first reads the earlier messages of the channel, so it knows what "this" or "the plan above" means. It reads at most the last 20 messages, and none older than 24 hours. For something older, paste the message or a link to it.

To connect Slack, you need a Slack workspace where you can add apps. In most small workspaces, the person who made the workspace can add apps.

1. On your desktop, open the **Safety** app.
2. Under "Slack chat with <companion>", click **Connect Slack**. The **jWeb** browser opens a Slack page.
3. Sign in to Slack in jWeb, as you do in any browser. If Slack asks for a code from your authentication app, enter the code in jWeb. If the code page opens in a new tab, click that tab at the top of jWeb. The Safety app shows what your box sees and tells you when it needs you. When you are signed in, for example when Slack shows "Launching <your workspace>", your box goes on by itself. You don't need to click **Open Slack**.
4. Wait while your box makes your companion's Slack app. The Safety app shows each step.
5. When Slack asks you to allow the app, click **Allow**.
6. Wait for your companion's direct message in Slack. It usually comes within a minute. If your companion is in the middle of a task, the Safety app tells you so, and the message comes when the task ends, at most about 10 minutes later.
7. Open Slack and answer your companion. Your companion answers in the direct message itself, not in a thread, and the whole direct message is one conversation.

Here is what you see in Slack:

> **Mina:** Hi Maya, it's Mina. You can message me here anytime, like a coworker. Ask me about your day, your email, or anything you want done.
>
> **You:** What's on my calendar today?
>
> **Mina:** You have three things today: the studio call at 10, lunch with Sam at 1, and the price list review at 4.

Sometimes the box needs your help on the way:

- If Slack asks which workspace to use, pick your workspace and click **Generate**. Slack asks when you are signed in to more than one workspace.
- If the Safety app shows the name of a button, click that button in jWeb. Slack changes its pages from time to time, and your box then cannot find the button by itself.
- If you are signed in and the Safety app still asks you to sign in, click **I'm signed in**.
- If Slack asks you to prove that you are a person, do that in jWeb.
- If Slack shows "Request to install" instead of **Allow**, your workspace needs an admin to approve new apps, and **Connect Slack** cannot finish. Use **Set up by hand** instead: create the app, request the install, and after your admin approves it, install the app and copy the two codes into the Safety app.
- If your companion is using the browser to wait for you on another task, the Safety app asks you to finish that task first.
- A connection stops after 30 minutes, and it also stops when your box restarts. If the Safety app says that the connection stopped, or shows **Connect Slack** again, click **Connect Slack** again.
- Your companion has no picture in Slack at first. To add one, open the link "Portrait of <companion>" in the Safety app and save the picture. Then open the link "Slack app settings" and upload the picture as the app icon.

If **Connect Slack** does not work, click **Set up by hand** in the Safety app and follow the steps there. You copy two codes from Slack into the Safety app. If your companion then answers your first Slack message with a pairing code, enter the code in the Safety app under **Pairing code**.

Approvals always come by text message, not in Slack (see [Safety and approvals](07-safety-and-approvals.md)).

Telegram needs a one-time setup in the **Safety** app, with a Telegram bot that you make yourself. You can also put the bot settings `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USERS` in `/etc/joshu/instance.env`. Approvals do not come in Telegram either.

- Each channel has its own conversation, and a conversation starts fresh after 30 minutes of quiet. Your projects and tasks stay the same when a conversation starts fresh. In Slack, type `!new` to start fresh at once. In Telegram, type `/new`.
- Your companion answers one message at a time. If you send a second message while your companion still writes a reply, the second message waits until that reply is done, and then it gets its own answer. Long work does not run in the chat, so the wait is short.

## Your projects and tasks

> **Coming soon:** projects and tasks as this section describes come with the next release of Joshu.

Your companion keeps your work in projects, for example "Chicago trip" or "Harbor client". A project holds the tasks that your companion does for you, the questions that it has for you, and what it waits for from other people. Your projects are the same on every channel, so you can start something by text, talk it through on a call, and finish it by email.

**Talk about a project anywhere.** Bring up a project on any channel, in your own words, and your companion picks up where you left off. You don't have to say where you talked about it before.

> **You** (by text): Find me a nonstop flight to Chicago next Tuesday morning.
>
> **Mina:** I'm on it, in your Chicago trip project. I'll text you the options, so you don't need to wait.
>
> **You** (on a call, an hour later): Anything on Chicago yet?
>
> **Mina:** Yes. I found three nonstop flights on Tuesday morning. The earliest leaves at 7:10 and costs $214. Do you want me to hold one?

If your companion cannot tell which project you mean, it asks you before it does anything.

**Where projects come from.** Your companion makes a project when you start something new, and it gives the project a short name that it tells you. It also files your important email into projects, as before, and work for your [Multiplayer](08-multiplayer.md) teams is in a project of the team. A request that fits no project goes into the project "other". To change a name or put two projects together, tell your companion, for example "Call the Chicago project 'Board meeting trip'" or "Put the hotel project into the Chicago trip".

**Ask, then go on with your day.** When your companion can answer at once, for example "When is my next meeting?", it answers at once. When a request takes longer, your companion tells you that it is on it, and on a text, a call, jChat, Slack, or Telegram it also tells you that you don't need to wait. You can keep talking, hang up, or close jChat, and the work goes on. Your companion works until the task is done or until it needs something from you. Then your companion sends you the result or one question (see [How your companion reaches you](#how-your-companion-reaches-you)).

If your companion cannot finish a task, it tells you why, and you can say "try again" or drop the task.

**Add details or change your mind.** Tell your companion at any time, for example "nonstop only" or "make it Wednesday". Your companion passes your words to the work on that task. The same holds for a correction, for example "the email address is wrong, it is sam@example.com": the task sends the corrected email, so the answer comes back to the task.

**Answer on any channel.** When your companion needs a choice from you, it asks one question. Answer in your own words, on the channel that you like, and your answer goes to the task that the question is about. Your companion does not ask the same question again. If more than one question is open and your companion cannot tell which one you answered, it asks you which one.

**Answers from other people.** When your companion emails somebody for one of your tasks and they reply, your companion takes the reply back to that task. You get the answer, or the next question, the same way (see [How your companion reaches you](#how-your-companion-reaches-you)).

**Ask what is open.** Ask "What's open?" on any channel. Your companion tells you its open tasks, project by project, and for each task whether it is working on it, it waits on you, or it waits on somebody else. You can also ask about one project, for example "Where are we on Chicago?"

> **You:** What's open?
>
> **Mina:** In Chicago trip, I'm holding the 7:10 flight and looking for a hotel. In Harbor client, one thing waits on you: Alex offered Tuesday at 3 or Wednesday at 10 for the review. Which one do you want? Also in Harbor client, Sam has not sent the price list yet.

**Close a task, drop it, or let it wait.** Tell your companion in your own words.

| You say, for example | What happens |
|---|---|
| "The invoice is done." | Your companion closes the task and sends you no more questions or reminders about it. |
| "Forget the hotel, I don't want it." | Your companion stops the work, takes the task off your list, and sends you nothing more about it. |
| "The price list can wait." | The task stays on your list. Your companion stops asking and reminding you about it until you bring it up again. |
| "Save the blog posts for later." | Your companion keeps a to-do in your project. It does nothing with the to-do until you tell it to start. |

When a task can wait and you want it back on a certain day, ask for a reminder, for example "Remind me on Monday about the price list."

**Keep something for later.** Tell your companion on any channel to save something for later, for example "Save for later: call the bank about the card," or send it a list by email. Your companion saves each item as a to-do in the project that fits, and tells you where it put each one. A to-do waits for you. Your companion does not work on it, ask you about it, or remind you about it. When you want it, say so, for example "Go ahead with the blog posts," and the to-do becomes a task that your companion works on. If you want a nudge on a certain day, ask for a reminder, for example "Remind me on Monday about the offsite ideas."

When you ask "What's open?", your companion lists your to-dos too, project by project, apart from the tasks that it works on.

**Your list is in the conversation.** To see your tasks, ask your companion, or open the project folders on your desktop (see [Where your companion keeps its work](05-files-search-and-memory.md#where-your-companion-keeps-its-work)). Your desktop has no app for the list of tasks yet. As the person who runs the box, you can also open the Kanban dashboard (see [The Kanban dashboard](09-desktop-apps.md#the-kanban-dashboard)).

If a task needs you on a website, for example to pay, your companion sends you a link (see [When your companion needs you in the browser](07-safety-and-approvals.md#when-your-companion-needs-you-in-the-browser)). When your companion needs your approval before it sends something for you, the approval comes by text message (see [Safety and approvals](07-safety-and-approvals.md)).

Next: [Mail, calendar, and meetings](03-mail-calendar-and-meetings.md).

## How your companion reaches you

> **Coming soon:** the routing that this section describes comes with the next release of Joshu.

When your companion finishes a task, or needs a choice from you, it comes to you. It uses a call, a text message, an email, or a direct message in Slack or Telegram, so your phone or your inbox tells you. jChat does not alert you, so your companion uses jChat only for a request that you made in jChat.

Your companion picks the channel in this order:

1. **The channel you named.** Say "text me when it's done", "email me the options", or "call me back" with a request, and the result and the questions of that request come there.
2. **The call you are on.** If you are on a call with your companion when the answer is ready, you hear it on the call.
3. **The channel you asked on.** Ask on a call and hang up, and your companion calls you back. Ask by text, and the answer comes by text. Ask in a Slack direct message, and it comes there. Ask in jChat, and it comes in jChat.
4. **Your order.** For anything else, your companion uses your order of channels. The order starts as text, then email, then Slack or Telegram. Change it in the **Telephone** app, or tell your companion, for example "Email me first, then text."

If a channel doesn't work, your companion goes to the next one in your order. A text that doesn't arrive, a callback that you miss, or an email that bounces all move the message on to the next channel.

> **You:** (on a call) Can you order me a travel extension cord on Amazon? White, with a flat plug.
>
> **Mina:** I'm on it. I'll call you back when it's ready to buy, or say "text me" if you'd rather.
>
> **You:** Calling back is fine. Bye.
>
> *(Two minutes later, Mina calls.)*
>
> **Mina:** I found a white flat-plug cord for $14.99, $16.53 with tax, arriving tomorrow. Should I place the order?
>
> **You:** Yes, place it.

If you don't pick up, Mina texts you the same question, and you can answer "Place it" by text.

Your companion doesn't ask before it calls you back about a request you made on a call. If you don't want a call, say "text me" or "don't call me" with the request, or put calls lower in your order.

When you start a task in a Slack channel or in a group message, the result comes to you directly, in your order, not in the group.

Calls come only during your working hours, or between 07:00 and 22:00 soon after you last talked. At other times your companion uses the next channel in your order. A callback asks for your passphrase. Approvals for risky steps, for example sending an email to somebody new, still come by text message, whatever your order is (see [Safety and approvals](07-safety-and-approvals.md)).
