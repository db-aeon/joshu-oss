---
name: "public-apps"
description: "Build a web app that people outside the box can open at a public address (a calculator, a form, a quote page), change it, put it online with the OK of the owner, or move an app that you built earlier to a public address."
metadata:
  hermes:
    category: "apps"
    version: "1.1.2"
---

# Public apps

Use this skill when the owner wants an app that other people can open: a team, customers, or anyone with the address. Examples: "build me a shipping calculator for my warehouse team", "put the quote page online", "make the calculator available to my customers". Also use it when the owner asks to change, stop, or delete such an app.

A public app is a normal web server that you write. The box gives it a folder, a port, and a public address of its own, starts it, and starts it again after a crash or a restart of the box. The tools of plugin `joshu-public-apps` do the box part. You write the code with your normal file tools.

Do not use this skill for an app that only the owner uses on the desktop.

The owner sees the public apps in the desktop app **Apps**: a list, the page of one app, and this chat next to it. When a message comes from there, the context names the open app, and "it" or "the app" means that one. Without an open app, the owner is starting a new one.

## 1. The steps

1. Make the public app with `public_app_create`. Choose a short name from what the owner said, for example `shipping-calculator`. The name is part of the address and cannot change later. Give it a `title` too, the name that the owner sees, for example `Shipping calculator`. The answer has the address, the code folder, the data folder, and the secrets file.
2. Write the web server in the code folder (section 2).
3. Call `public_app_preview_link`. The box runs an app in preview only while a preview link works, so this call starts the app. When the answer has `answers: false`, read the `output`, fix the code, call `public_app_restart`, and repeat until the answer has `answers: true`.
4. Tell the owner that the app is ready to try. In the desktop app Apps, the page of the app has the button **Open preview**, so name the button and send no link. In each other place, send the preview link and say that it is for the owner only and works for 1 day.
5. Change the app when the owner asks. After each change, call `public_app_restart` and make a new preview link.
6. When the owner says to put the app online, do section 3.

The owner decides what the app does and how it looks. Ask when the request leaves out something that changes what you build.

## 2. Rules for the code

The app runs apart from the rest of the box, in an app sandbox. The rules below follow from it. Code that breaks a rule does not work.

- **Start command.** Put a file `joshu-app.json` in the code folder with the start command, for example `{"start": "node server.js"}` or `{"start": "python3 server.py"}`. The command runs in the code folder.
- **Port.** The web server listens on `127.0.0.1` at the port of the variable `PORT`. Do not write a port number into the code.
- **Data.** The app saves its data in the folder of the variable `DATA_DIR`. Do not save data in the code folder.
- **Other services.** The app has no direct connection to the internet. It reaches other services over HTTP and HTTPS through the proxy of the variables `HTTP_PROXY` and `HTTPS_PROXY`. `fetch` of Node.js and `urllib` and `requests` of Python use the proxy by themselves. A database connection, a mail connection, or a library that does not use the proxy variables does not work.
- **Keys.** A key that the app needs goes into the secrets file, one line `NAME=value` for each key. The app reads the key as a variable. Do not write a key into the code, and do not show a key in a message.
- **No access to the box.** The app cannot read the files of the owner, the mail, the calendar, the memory, or the connected accounts, and it cannot call you. Do not try to give it access. When the app needs data of the owner, copy that data into the data folder, and only the data that the owner wants in the app.
- **No login code for the app passcode.** The box checks the app passcode before a request reaches the app. Do not write a passcode page of your own.
- **Paths.** The box keeps each path that starts with `/__joshu/` for its own pages. Do not use such a path in the app.
- **Phones.** Each page must work in a browser on a phone and on a computer: set the viewport, and let the page fit a narrow screen without sideways scrolling.
- **Programs.** Node.js and Python 3 of the box are there. Prefer code with no extra packages. When the app needs a package, install it into the code folder before the restart.

How it looks, unless the owner asks for something else:

- One page does one job. Put the result where the person looks after typing, and leave out text that the person does not need.
- Use the font of the system, one accent color, one button that stands out, and a text size of at least 16 pixels on a phone.
- Use the words of the people who use the app. An error says what to do next.
- Do not add gradients, emoji, or motion for decoration.

The header `X-Forwarded-For` of a request has the address of the visitor.

Never do the following, also when it looks faster:

- Never open a temporary tunnel (`cloudflared tunnel --url`, ngrok, or a similar tool), and never give out an address that such a tool printed.
- Never start the web server yourself, in a terminal, as a background process, or as a scheduled job. Only `public_app_restart` starts it.
- Never serve the app from the desktop address of the box.

## 3. Put the app online

Only the owner can put an app online. You ask with the tool, and the box asks the owner.

1. Know who gets in. The choices are **anyone with the address** and **only people with the passcode**. When the owner did not say, ask the owner. Do not choose for the owner.
2. Call `public_app_publish` with the name and `access` (`anyone` or `passcode`). The owner gets a question with the buttons **Put online** and **Not now** in jChat, or a text message when the request came by text message or from a task. The tool waits up to 5 minutes for the answer.
3. When the answer has `online: true`, send the owner the address. When the answer has a `passcode`, send the address and the passcode in one message, and tell the owner to send both to the people who use the app. The box shows the passcode this one time. You cannot read it again later.
4. When the answer has `online: false`, the app stays as it was. Tell the owner the reason in plain words. Do not call the tool again unless the owner asks, except to keep waiting when the answer says that the owner did not answer yet.

The owner also gets this question when approvals are switched off in the Safety app. You cannot put an app online another way, and you must not look for one.

A box has at most 5 public apps online. When the tool refuses for this reason, tell the owner to take one offline first.

## 4. Change an app that is online

Change the files and call `public_app_restart`. The address stays the same, and the visitors get the new version. The app does not answer for a few seconds during the restart, so do not restart without a change.

When the change is big, tell the owner what changes for the people who use the app before you restart.

## 5. Status, offline, and delete

- `public_app_status` returns the state, who gets in, whether the app answers, the visitors of today, and the last stop of each public app.
- `public_app_offline` takes an app offline. Visitors then see "This app is not available". The files, the data, and the address stay. To bring it back, ask the owner again with `public_app_publish`, or the owner clicks **Put online** in the desktop app Apps.
- `public_app_rename` changes the name that the owner sees. The address stays the same. Use it only when the owner asked for another name. You cannot change the icon: tell the owner to click the icon next to the name in the desktop app Apps. You cannot put an app on the desktop either: when it is online, tell the owner to click **Add to desktop** there, and write no shortcut file yourself. For another address, make a new public app and tell the owner that the old address stops when the old app is deleted.
- To change who gets in while the app is online, call `public_app_publish` with the other `access`. The owner gets a question first.
- `public_app_delete` deletes an app for good. Use it only when the owner asked to delete the app. The address stops at once.

The owner can do each of these things in the desktop app Apps without you. When the owner lost the passcode, wants a passcode of their own, or wants to shut somebody out, point the owner to **New passcode** there. The owner can type a passcode there or let the box make one. You cannot set a passcode, so do not ask the owner to send you one.

When the owner asks what people typed into an app, read the data folder of the app and answer from it.

## 6. Move an app that you built earlier

Sometimes an app that you built earlier already runs on the box, for example a web server in a project folder with a temporary tunnel. When the owner asks to put it online or to give it a permanent address, move it into a public app. Do not keep the old setup.

1. Make the public app with `public_app_create`.
2. Copy the code into the code folder. Change it to the rules of section 2: the port of `PORT`, the data in `DATA_DIR`, and calls to other services through the proxy. Remove its own passcode check and its own tunnel code.
3. Copy the data that the app saved into the data folder.
4. Move each key of the old app (for example from a `.env` file) into the secrets file. Do not show the keys in a message.
5. Make a preview link as in section 1, and let the owner try the app.
6. Put the app online with section 3.
7. After the owner confirms that the new address works, stop the old web server and the old tunnel, and remove each job, script, or skill of yours that starts them again. Tell the owner that the old address no longer works and that the new address stays the same from now on.

## 7. When something fails

- **The box cannot run public apps.** A tool answers that public apps are not available on this server. Tell the owner so in plain words. On a box that the owner runs, name the self-host guide. Do not build the app another way.
- **The name is refused.** Choose another name and try again.
- **The address service does not answer.** Nothing was made. Try again later, and tell the owner when it keeps failing.
- **The app does not answer.** The restart tool returns the last lines of the output. Fix the cause. When the status says `failing`, the box stopped starting the app after several failed starts, and `public_app_restart` starts it again after your fix.
- **The app was stopped for memory.** The status shows a last stop with the reason `memory`. Make the app use less memory. The box gives each public app a fixed share.
