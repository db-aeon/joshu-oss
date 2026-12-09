# Your desktop apps

Your desktop has apps for the things that you do with your companion. You can do almost everything by just talking to your companion, so think of the apps as a place to look and to fine-tune.

| App | What it is for |
|---|---|
| **jChat** | Chat with your companion on your desktop. |
| **jMail** | Read your companion's inbox and your connected Gmail inboxes, one tab for each. Under **Setup**, create your companion's mailbox with your Nylas account. |
| **jWeb** | A web browser that you and your companion share. You can watch your companion use it. |
| **Connectors** | Connect Gmail, Google Calendar, Slack, and other accounts through your Composio account. Under **AI providers**, paste your own fal.ai key for pictures and video. See [Getting started](01-getting-started.md#connect-your-accounts). |
| **Safety** | Choose when your companion must ask you first. See [Safety and approvals](07-safety-and-approvals.md). |
| **Telephone** | Your companion's phone number from your Twilio account, your mobile number, and your phone passphrase or PIN. |
| **Schedules** | The jobs that your companion does on a timetable, for example your daily briefs. |
| **Memory** | What your companion remembers. See [Files, search, and memory](05-files-search-and-memory.md#what-your-companion-remembers). |
| **File Brain** | Search everything on your desktop. |
| **jNotes** | Write and edit notes. Your companion can help you edit. |
| **jWhiteboard** | A shared whiteboard for planning with your companion. |
| **Research** | Your [Research reports](10-research-reports.md#the-research-app) and the topics that your companion follows for you. Start a new report here, or pause and change a regular update. |
| **Multiplayer** | See your [Multiplayer](08-multiplayer.md#see-your-teams-in-the-multiplayer-app) teams: a group chat where each companion posts, and a board of all the team's work. |
| **Welcome** | Your AI keys, and your profile: work email, time zone, working hours, and priorities. |
| **Files**, **Settings**, **Trash** | The file manager, the settings of your box, and the trash. |

## Your desktop on your phone

> **Coming soon:** the phone home screen that this section describes comes with the next release of Joshu.

You can use your desktop on your phone. Open your desktop address in your phone's browser and sign in with your desktop username and password, the same as on your computer.

Your desktop address is the domain that you set as `CUSTOMER_DOMAIN`.

On a phone, your desktop shows a home screen made for a phone. Four apps are at the bottom: **jChat**, **jMail**, **Research**, and **Files**. Tap an app, and it opens full screen. These four apps fit your phone, so you can read and tap everything without zooming. Tap **Back** at the top to go back to the home screen. Your open apps stay open: a tab for each open app is at the top, and a tap on an open app in the bottom row brings it back as you left it. To close an app, tap the x on its tab. The first time that you sign in, **Welcome** opens by itself, on your phone too.

Swipe up on the home screen for the list of all your apps. The Joshu apps come first, and you can tap **Edit** to change the order. The other apps open full screen too, but most of them are made for a computer screen, so you may have to zoom or scroll sideways. For example, jWeb, jWhiteboard, and the board of Multiplayer are easier to use on a computer.

The phone shows one app at a time. You cannot see two apps side by side on a phone.

> **You (in jChat on your phone):** What's on my calendar this afternoon?
>
> **Mina:** You have two meetings this afternoon. Sam's design review is at 2, and the call with the printer is at 4:30. Do you want me to move the printer call to tomorrow morning?
>
> [Yes, move it] [No, keep it]

To keep your desktop on your phone like an app, add it to your home screen. On an iPhone, tap the share button in Safari and then **Add to Home Screen**. The icon on an iPhone keeps its own sign-in, apart from Safari, so you may have to sign in once more the first time that you open it. On Android, open the menu of Chrome and tap **Install**. Some versions of Chrome show **Add to Home screen** instead, so tap it and then tap **Install**. The icon has the Joshu logo, and it opens your desktop without the address bar of the browser.

To put other apps in the four places at the bottom, tap the button with four dots at the top of the home screen, tap **Settings**, then **Desktop** and **Mobile UX**, and choose the apps.

On an iPad or another tablet, you get the same desktop as on your computer, because a tablet screen is big enough for it.

Your phone does not show a notification when your companion answers in jChat, so open jChat to see the answer. When your companion needs you, it texts you, emails you, or calls you, as before. Approvals still come by text message (see [Safety and approvals](07-safety-and-approvals.md)).

## jWeb

jWeb shows the browser that your companion uses. Type an address in the address bar to go to a page. To paste, copy the text on your computer, click the field in the page, and click **Paste**. To copy, select the text in the page and click **Copy**. Cmd+C (or Ctrl+C) in the page does not copy to your computer, so use **Copy**. The first time, your browser may ask whether jWeb can use the clipboard, so click **Allow**. If your browser says no, jWeb shows a small box, and you paste the text there with your usual keys. The dot next to the buttons shows the state of the browser: "Live" when you can use it, "View only" while your companion works in it, and "Reconnecting" when the connection dropped, in which case jWeb comes back by itself. When your companion uses the web for a task or a scheduled job, it works in a browser of its own, so it does not move the page that you are on. jWeb then shows a short list at the top with one entry for each such browser: the name of the task, the site, and "Waits for you" when your companion needs you to finish a step. Click an entry to look at that browser, and click **Shared browser** to go back. You can only look while your companion works there, and you can click and type when the entry says "Waits for you". The list goes away when the work ends. If the browser hangs, open **Settings** and click **Restart browser**. A restart closes the open pages, so a form that you did not send is lost, and your saved sign-ins stay. When nobody uses jWeb for about 5 minutes, it goes to sleep, and it wakes up again when you open it. A blank jWeb is usually asleep, not broken.

**Logins** in jWeb lists the websites where your companion can sign in for you. See "Saved logins" in [Safety and approvals](07-safety-and-approvals.md).

## jWhiteboard

Click **New Board**, then **Start Session**, and ask your companion to add or change sticky notes. To change one sticky note, select it and then say what you want. Each change shows a small note under the sticky note, and the board saves by itself.

A whiteboard can also hold pictures, videos, voiceovers, and music that your companion makes for you, for example the plan and the clips of a video ad. See [Pictures, video, and sound](11-pictures-video-and-sound.md).

## Schedules

Schedules lists the jobs that your companion runs on a timetable. You can pause, resume, run, or delete a job, and you can make a new one. The easiest way to make a new job is to ask your companion, for example "Every Friday at 4 pm, send me a summary of open client work."

## The Kanban dashboard

On a box that you run yourself, you can still open the Kanban dashboard. It shows your companion's to-do lists as boards of cards. Open it with the **Hermes Admin** icon on your desktop. The dashboard is at your desktop domain followed by `/joshu/hermes-admin/`, for example `https://mybox.example.com/joshu/hermes-admin/`. The [VPS quickstart](../vps-sandbox/hetzner-quickstart.md#hermes-admin) tells how to turn it on.

The dashboard asks for its own username and password, which are not your desktop login. The username is `admin`, and the password was made when you installed the box. You find the password as `JOSHU_HERMES_DASHBOARD_PASSWORD` in the instance config on your server, which is `/srv/joshu/secrets/instance.env` if you followed the self-host guide.

In the **Kanban** tab, a list at the top lets you switch between boards:

- `ea-mail-ingress`: emails that your companion is filing.
- `ea-scheduling`: meetings that your companion is arranging.
- `ea-owner-reply`: requests that you emailed to your companion.
- `project-…`: one board for each project, with the tasks of the project and the emails that wait for somebody's answer.
- `ea-onboarding`: setup steps that are still open.
- `team-…`: your promises to a [Multiplayer](08-multiplayer.md) team.

You never have to use the dashboard. It is there when you want to see everything that your companion is working on.

## Snapshots and reset

In **Settings**, under **Joshu**, the **Box State** page lets you save and restore your box:

- **Create snapshot** saves your files and your companion's memory, with a name that you choose.
- **Restore** brings back a snapshot. Your box may need a restart afterwards.
- **Soft apply** puts back missing default folders and files, and deletes nothing.
- **Hard reset** deletes all your files, mail copies, connected accounts, and memories, and starts the box fresh. Make a snapshot first if you might want anything back.

On a self-hosted box, a hard reset also deletes the settings that you made in the apps: the keys that you pasted in Welcome, the link to your companion's mailbox, and your mobile number, passphrase, and PIN in Telephone. Welcome then asks for your keys again. Everything in `/etc/joshu/instance.env` stays, for example your companion's name, picture, and voice, and the keys that you put in that file. Your companion's personality goes back to the default. See [Box state](../box-state.md) for the command line and the details.

## jTerm

jTerm is a command line for experts. It can change anything on your box, and it has no safety checks. If you are not sure what it does, do not use it.

Next: [Research reports](10-research-reports.md).
