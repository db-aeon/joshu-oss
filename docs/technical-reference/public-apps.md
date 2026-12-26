# Public apps

## Purpose

A public app is a web server that the companion builds for the owner and that the box serves to visitors at its own public app address. A visitor is a person who is not signed in to the box. This document tells how the box runs a public app apart from the data of the owner, how a request of a visitor reaches it, how a public app calls another service, and how only the owner puts a public app online.

## Motivation

Before public apps, the companion could build a web server on the box, but only the owner could open it. To let other people in, a companion opened a temporary tunnel with a shell command. The address of a temporary tunnel is random and changes at each start. The web server checked its passcode with its own code, and it ran as root with the rights of the whole box.

These constraints shaped the design:

- **A box trusts loopback.** All services of a box listen on `127.0.0.1`, and several of them trust each request that comes over loopback. Checks on a fleet box showed that a process of the low-privilege user `nobody` could open a connection to the Joshu API, the Hermes gateway, the connectors MCP server, the control port of the shared browser, ArozOS, and the Hindsight database. The same process could list the Owner Desktop. So a Linux user alone does not keep a public app away from the data of the owner.
- **The host gives few tools.** A fleet box runs in single-container mode on a host with a gVisor kernel. The host has no firewall tool, no control groups that a process of the box can write, and no capability to change the network of the box. The image has `unshare`, `setpriv`, `prlimit`, and `useradd`, and it has no `iptables`, no `nft`, and no `bwrap`.
- **Namespaces work.** On the same host, a process can make a user namespace with a network, mount, and process namespace. In that network namespace, the process sees one loopback interface of its own and cannot connect to a port of the box.
- **The owner is not technical.** The owner sets up no domain name and no account at another service, and each public app must cost nothing extra.

## Architecture

![Architecture diagram: a visitor opens a public app address. The request goes through the tunnel of the box to Caddy, and Caddy sends it by its hostname to the public app gate of the public app service. The gate checks the state, the preview link, the app passcode, and the request limit, and passes the request through the Unix socket in.sock to the bridge in the app sandbox, which hands it to the web server of the public app. A call of the public app to another service goes from the bridge through the Unix socket out.sock to the outbound proxy of the public app service, which refuses each address of the box and of a private network. The supervisor of the public app service starts each app sandbox with the app sandbox script. The companion uses the eight tools of plugin joshu-public-apps, which call the routes of the Joshu API. The Joshu API is the only writer of the public app registry, opens the owner prompt that puts a public app online, serves the desktop app Apps, and asks the control plane for the hostname. The public app service reads the registry and writes a status file that the Joshu API reads.](diagrams/public-apps.svg)

Source of the diagram: [`diagrams/public-apps.json`](diagrams/public-apps.json).

The parts:

- **Folder of a public app** (`<data root>/public-apps/<app name>/`): the part `app/` holds the code and the file `joshu-app.json` with the start command, the part `data/` holds what the public app saves, the part `run/` holds the two Unix sockets, and the file `secrets.env` holds the keys of the public app. The folder is outside the Owner Desktop.
- **App sandbox script** (`deploy/scripts/public-app-sandbox.sh`): starts one public app in its app sandbox, and stops when a step of the build fails.
- **Bridge** (`deploy/scripts/public-app-bridge.py`): a small process inside the app sandbox that copies bytes between the public app and the two Unix sockets. It holds no secret.
- **Public app service** (`packages/public-app-service/`): one Node process with no dependency. It holds the supervisor, the public app gate, and the outbound proxy. It reads the public app registry and never changes the state of a public app.
- **Public app gate** (`packages/public-app-service/src/gate.ts`): the HTTP server on `127.0.0.1:8799` that answers each request to a public app address before the public app sees it.
- **Outbound proxy** (`packages/public-app-service/src/outboundProxy.ts`): one proxy for each running public app, on the Unix socket `out.sock` of that public app.
- **Public app registry** (`src/publicApps/registry.ts`): the file `<joshu state>/public-apps/apps.json`, behind one async lock. Only the Joshu API writes it. It holds the name in the address, the name for the owner, the icon, the hostname, the user number, the state, who gets in, and hashes of the app passcode and of the preview links. It never holds an app passcode or the token of a preview link.
- **Routes of the Joshu API** (`src/publicApps/routes.ts`): the routes of the companion tools under `/api/public-apps`, and the routes of the desktop app Apps under `/api/public-apps-owner`.
- **Plugin `joshu-public-apps`** (`.hermes/plugins/joshu-public-apps/`) and **skill `public-apps`** (`integrations/hermes/skills/apps/public-apps/`): the eight tools of the companion, and the rules that the tools cannot enforce by themselves.
- **Desktop app Apps** (`apps/public-apps/`): the list of the public apps, the page of one public app, and the chat of jChat (`packages/jchat`) at the right.

The shared module `packages/public-app-service/src/shared/` holds the form of the public app registry, the paths, the request limiter, and the form of the status file. The Joshu API imports it, so the two processes cannot disagree about the registry.

## Theory of operation

### The states of a public app

A public app is in one of three states. The public app service runs a public app that is online, and a public app in preview while a preview link still opens it.

| State | Who gets in | How a public app gets there |
| --- | --- | --- |
| preview | A person with a preview link that is not older than one day. | The companion makes the public app, or makes a preview link for a public app that is offline. |
| online | Each visitor, or each visitor with the app passcode. | The owner approves the owner prompt, or clicks **Put online** in the desktop app Apps. |
| offline | Nobody. Each request gets the page "This app is not available". | The companion or the owner takes the public app offline. |

A box keeps at most 5 public apps online. A public app name has 3 to 30 characters, starts with a letter, and holds only lowercase letters, digits, and single hyphens.

### The app sandbox

The public app service runs the app sandbox script as root for each public app. The script works in four steps:

1. `setpriv` changes to the Linux user of the public app and sets "no new privileges". The script also sets `nice 10` and `prlimit` values for open files and processes.
2. `unshare` makes a user, network, mount, and process namespace.
3. The script brings the loopback interface up and builds the file view: read-only binds of the system folders of the image, the parts `app`, `data`, and `run` of the folder of the public app, a `tmpfs` at `/tmp`, and a `proc` of the process namespace. It then changes the root to the file view and checks that the old root is gone.
4. The script starts the bridge, drops each capability of the user namespace, and runs the start command.

The script stops at the first step that fails, and it does not run the start command then. Exit code 70 means that the app sandbox could not be built. The rule exists because a host can allow the namespaces and still refuse a later step. For example, a host that refuses the `proc` mount leaves the old root in the file view, and a script that went on would show the whole box to the public app.

The public app gets a small environment: the values of its `secrets.env`, the variables that a program needs to run, and `PORT`, `HTTP_PROXY`, and `HTTPS_PROXY`. It gets no variable of the box. The public app service replaces each value of `secrets.env` in the output of a public app before it keeps the output.

Each public app has a fixed user number from 20000 up, kept in the public app registry and never used for a second public app. The public app service makes the Linux users at each start, because `/etc/passwd` of the image does not stay after a recreate of the container.

### A request of a visitor

1. The visitor opens `https://<public app address>/`. The tunnel of the box, or the reverse proxy of a self-hosted box, sends the request to Caddy on port 8080.
2. Caddy matches the hostname against the form of a public app address. `deploy/scripts/render-caddyfile.sh` writes the matcher from `CUSTOMER_DOMAIN` (the box slug and the domain suffix) on a box with a control plane, and from `JOSHU_PUBLIC_APPS_DOMAIN` on a self-hosted box. A match goes to the public app gate. A request for the desktop hostname never reaches the gate, and a request for a public app address never reaches ArozOS or the Joshu API.
3. The gate finds the public app by the hostname and decides in this order: state, preview link, app passcode, request limit.
4. The gate removes its own cookies from the request and passes the request on to `in.sock` of the public app, also for a WebSocket connection. The bridge hands it to `127.0.0.1:$PORT` in the app sandbox.

The gate keeps the path prefix `/__joshu/` of each public app address for its own pages: the passcode page, the page "This app is not available", the wait page, and the page for too many requests. A public app that is offline or unknown gets status 404. A public app that runs but does not answer yet gets the wait page with status 503, and the page loads again after 4 seconds.

The checks of the gate:

- **Preview link.** The link has the form `https://<public app address>/?__joshu_preview=<token>`. The gate compares the hash of the token with the registry, sets a preview cookie, and removes the token from the address. In jChat, a link to a public app of the box opens without the question "Open external link?" (`packages/jchat/src/publicAppLinks.ts`).
- **App passcode.** The box makes the app passcode from two words and a number, or the owner types one of 6 to 60 characters in the desktop app Apps. The gate does not tell capital from small letters, and it reads spaces, underscores, and hyphens as one hyphen. The registry keeps a scrypt hash with a salt. The passcode cookie is signed with a key of the public app service, lasts 30 days, and holds the version of the app passcode, so **New passcode** ends the old cookies. The cookie has `Secure`, `HttpOnly`, `SameSite=None`, and `Partitioned`, so a browser that supports partitioned cookies keeps it when the public app shows in a frame of another website.
- **Wrong tries.** After 10 wrong app passcodes within 10 minutes, the gate refuses each try of that visitor for 10 minutes. The gate counts a try before it checks the passcode, because the check takes time and tries can come at the same moment.
- **Request limit.** The gate passes on at most 120 requests of one visitor to one public app in each minute, and answers the rest with status 429.

The gate knows a visitor by the address in the header that the tunnel sets. For an IPv6 address, one visitor is the whole /64 network. One internet connection usually gets a whole /64 network, so with the full address a visitor could take a new address for each try and pass each limit. The public app still gets the full address in `X-Forwarded-For`. Caddy removes that header from each request that does not come over loopback, so a visitor cannot set it.

The gate counts the visitors of each public app and day. It keeps a set of salted hashes of these visitors in memory, with a salt that is random for each run of the service. The file holds only the count, for 30 days.

### A call of a public app to another service

The network namespace of an app sandbox has no route to the box or to the internet. The public app reaches another service like this:

1. The public app sends the call to the proxy of its variables `HTTP_PROXY` and `HTTPS_PROXY`, which is `127.0.0.1:3128` inside the app sandbox.
2. The bridge passes each connection on to the Unix socket `out.sock` in the run folder.
3. The outbound proxy of the public app service listens on `out.sock`. It handles HTTP requests and `CONNECT`, so the public app reaches other services over HTTP and HTTPS only.
4. The proxy resolves the hostname on the box and connects to the address that it checked. It refuses loopback, private, and link-local addresses, the hostnames of the box, and the mail ports 25, 465, 587, and 2525.

So a public app cannot reach a service of the box or of the network of the host through the proxy, and a program that ignores the proxy variables gets no connection at all.

### The companion makes a public app

The companion writes the code with its normal file tools, as root, into `app/` of the folder. Hermes refuses `write_file` and `patch` outside its write safe root (`HERMES_WRITE_SAFE_ROOT`), so the default list holds the folder of the public apps next to the Owner Desktop and the scratch folders (`src/joshuFilesPaths.ts`). The public app service gives the files to the Linux user of the public app at each start. The eight tools of plugin `joshu-public-apps` each call one route of the Joshu API over loopback, with the internal service key:

| Tool | What the route does |
| --- | --- |
| `public_app_create` | Checks the name, gets the hostname, makes the folder and the registry entry in state preview. |
| `public_app_rename` | Changes the name for the owner. The hostname stays. |
| `public_app_restart` | Asks the public app service for a restart, waits up to 30 seconds, and returns whether the public app answers, with the last lines of its output. |
| `public_app_preview_link` | Makes a preview link for one day. For a public app that is offline, it sets the state back to preview. |
| `public_app_publish` | Opens the owner prompt and waits for the answer. |
| `public_app_status` | Returns the state, who gets in, the mark failing, the memory, and the visitors of today. |
| `public_app_offline` | Sets the state offline. |
| `public_app_delete` | Removes the registry entry, gives the hostname back, and moves the folder to `<data root>/public-apps-deleted/` for 7 days. |

At each restart, the public app service gives the files of the folder to the Linux user of the public app. The tools that take a public app offline and that delete it need no owner prompt, because they lower the exposure.

### The request to put a public app online

No route of the companion tools sets the state online. The state online has two ways in, and both end at the owner.

The first way starts at the tool `public_app_publish`:

1. The route opens an owner prompt of kind `public_app_publish` in the owner prompt store. The owner prompt names the public app and who gets in.
2. The owner sees the question on the channel of the request, as for a Hermes approval prompt: a card in jChat, or a text message. The owner has 5 minutes to answer. The owner prompt opens also when the action guard is off.
3. The route waits up to 25 seconds, and the route `GET /api/public-apps/<name>/publish/<number>/wait` waits again, so the tool waits in steps.
4. A listener on the owner prompt store sets the state online when an owner prompt of this kind ends as approved, also when no tool call waits any more.
5. The tool result holds the public app address and, when the owner chose a passcode, the app passcode. The app passcode is in one tool result only. When no tool call took it, the Joshu API keeps it in memory for 30 minutes and gives it to the next publish call for that public app.

The owner prompt gets no resolve token, so no route answers it for the owner. Only a reply on the owner text channel or a click on the card ends it. The jChat relay takes a click only from a connection with the desktop session of the owner, so a shell command of the companion cannot click its own card over localhost. See [`owner-prompts.md`](owner-prompts.md) for the store and its states.

The second way is the desktop app Apps. Each of its routes but the list needs the signed-in owner, also on localhost. So a shell command of the companion cannot put a public app online through these routes.

### The desktop app Apps

The window reads the list of the public apps every 15 seconds, and every 3 seconds while the companion works. A public app in preview without the file `joshu-app.json` shows as "Building". The button **Open preview** is a link to `GET /api/public-apps-owner/<name>/preview`, which makes a preview link and sends the browser there.

Each public app has its own chat. The session index of jChat (`src/jchat/sessionIndex.ts`) keeps the last chat of each file of a desktop app, and for Apps the key is the public app name. A chat that starts under **New app** has the key "new app":

1. The owner writes in the panel, and jChat makes a chat with the key "new app".
2. The companion calls `public_app_create`, and the plugin sends the id of the chat.
3. The route makes the public app and moves the chat to the key of the new public app.
4. The window gets the new public app with the next list, asks the relay for the chat of each public app, and goes to the public app that has the open chat. The chat stays as it is.

A message from the panel carries the state of the window: the open public app with its state, its address, and who gets in, or the view "new app" (`src/agUiAppContext.ts`).

### The shortcut on the desktop

**Add to desktop** on the page of an online public app writes a file `public-app-<name>.shortcut` to the Owner Desktop (`src/publicApps/desktopShortcut.ts`). The file has the format of an ArozOS shortcut to a web address: the name, the public app address, and the picture of the icon. See [`arozos-desktop-shortcuts.md`](../arozos-desktop-shortcuts.md).

The Joshu API reads the shortcuts on the Owner Desktop for each list and each change, and finds the shortcut of a public app by the address in it. It then follows the public app:

| Change of the public app | What happens to its shortcut |
|---|---|
| New name or new icon | That one line changes. The file name stays, because the desktop keeps the place of an icon by the file name |
| Offline | The file is removed, and the registry field `shortcutWhenOnline` says that there was one |
| Online, by a click or by an owner prompt | With the field set, the file is made again, and the field is cleared |
| Delete | The file is removed |

A fault with a shortcut goes to the log and does not stop the change of the public app. The window calls the function `refresh` of the desktop page when a shortcut in its list changed, so the desktop shows the change at once.

### The wall between a page of a public app and the desktop

On a box that Joshu runs, a public app address and the desktop hostname are one site for a browser, because `box.joshu.me` is not on the Public Suffix List. So the browser of the owner sends the desktop cookie with a request from a page of a public app. The browser marks such a request with `Sec-Fetch-Site: same-site`, and a page cannot change this header. Caddy answers a marked request for the desktop hostname with status 403 before ArozOS, the Joshu API, or the office editor gets it. Only the opening of a whole page passes (`GET` or `HEAD`, mode `navigate`, destination `document`), so a link to the desktop works. A browser does not mark a WebSocket in this way, but it always sends `Origin`, so Caddy also refuses a WebSocket whose `Origin` is another hostname. This matters most for jTerm, which gives a shell over a WebSocket and does not check `Origin`. A WebSocket without `Origin`, as the phone calls send it, passes. The routes of the desktop app Apps check the header again.

### The public app address

- On a box with a control plane, the Joshu API asks the control plane for the hostname `<box slug>-<app name>.<domain suffix>`, with the token of the instance agent. The control plane answers after the hostname points at the tunnel of the box. The Joshu API waits 30 seconds. A name that another box or another public app holds is refused, and the tool asks the companion for another name. At a delete, the Joshu API gives the hostname back, and it keeps the name in the registry as an open delete until the control plane confirms.
- On a self-hosted box, the owner sets `JOSHU_PUBLIC_APPS_DOMAIN`, and the hostname is `<app name>.<apps domain>`. The owner points a wildcard name at the box and ends TLS at their own reverse proxy. See [`self-host.md`](../self-host.md#public-apps).
- A box with neither makes no public app.

The public app address stays the same while the public app exists. It does not change with a restart of the box or with a new release.

### The supervisor

The public app service reads the public app registry once each second and brings the running public apps in line with it. The gate does not wait for that second: it looks at the registry file at each request (`registryReader.ts`), because the click on **Open preview** brings a new preview link to the gate a few milliseconds after the Joshu API wrote it.

- A public app that exits starts again after a wait that grows from 1 second to 60 seconds. After 5 ends within 10 minutes, the supervisor sets the mark failing and waits for a restart request.
- The supervisor reads the memory of the processes of each app sandbox from `/proc` every 10 seconds. It restarts a public app that is over its memory share for 30 seconds. The default memory share is 512 megabytes (`JOSHU_PUBLIC_APP_MEMORY_MB`).
- The service writes its status every 15 seconds and after each change to `<joshu state>/public-apps/status.json`: the result of the host test, and for each public app whether it runs, whether it answers, the mark failing, the last stop, the memory, the restarts of the last day, and the visitors of today. The Joshu API treats a file older than 60 seconds as "the service does not run".

The start script `deploy/scripts/vps-start.sh` starts the public app service in a restart loop, like the voice service and the instance agent, with an environment of a few variables only. The service holds no token of a model provider and no token of the mailbox.

### The host test

At its start, the public app service runs the app sandbox script with `--self-test`. The test builds a whole app sandbox for a test user, with the `proc` mount and the unmount of the old root, and checks it from the inside. When the test fails, the service starts no public app, the Joshu API refuses to make one, and the health component `capabilities` gets the entry `public_apps` with the reason. Query `public_apps` of box diagnostics returns the same status for each public app.

## Design decisions

- **2026-12-20: a public app is a standalone web server.** The companion already writes normal web servers, so the box defines no app format beyond a start command in `joshu-app.json`. The folder is under the data root and outside the Owner Desktop, so the file index and the memory of the companion do not read text that visitors typed. The alternative was a public kind of app with views in a sandboxed frame and declared actions that run scripts. It forces a rewrite of each web server that a companion already built, and it needs a bridge for visitors and an action format.
- **2026-12-20: each public app runs in an app sandbox built from namespaces.** The network namespace keeps the public app away from the loopback services of the box, and the file view keeps it away from the files. A Linux user alone gives neither on a box of today. The first alternative was a firewall rule for each user, which is not possible, because the host has no firewall tool and no capability for one. The second alternative was an authentication check on each loopback service. It changes each service of the box, and some services, for example the control port of the shared browser, have no such check. The third alternative was a second host for the public apps of a box, which adds a cost for each box and needs a key of the host vendor on the box.
- **2026-12-20: traffic crosses the app sandbox through two Unix sockets.** A network namespace has no route to the box, but a Unix socket that a process binds in the namespace is visible in the file system of the box. So the gate reaches the public app through `in.sock`, and the public app reaches the outbound proxy through `out.sock`. The alternative for outbound traffic was a user-space network stack in the app sandbox, which allows each protocol. It needs a new binary and a tunnel device, and no check shows that the gVisor kernel allows the device.
- **2026-12-20: one process of its own holds the gate, the proxy, and the supervisor.** A restart of the Joshu API or of the Hermes gateway does not stop a public app. Requests of strangers are parsed in a process that holds no secret of the owner. The alternative was the gate inside the Joshu API. Each restart of the Joshu API would take the public apps down, and the traffic of strangers would run in the process with the secrets of the owner.
- **2026-12-20: the gate checks the passcode, and the public app does not.** A fault in the login code of a public app cannot open the public app, and the owner has one place to stop each public app. The alternative was a passcode check in the code of each public app, which the companion writes new for each public app.
- **2026-12-20: only the Joshu API writes the public app registry, and only the owner sets the state online.** The owner prompt opens also when the action guard is off, because a public address is a lasting exposure and the owner must have chosen it. The owner prompt has no resolve token, and the routes of the desktop app Apps need the signed-in owner also on localhost, so the companion has no path to the state online. These routes have the prefix `/api/public-apps-owner/` and not `/api/safety-settings`, because those routes skip the owner check when `JOSHU_OFFICE_TRUST_LOCALHOST` is set.
- **2026-12-20: the companion gets tools for what needs the Joshu API, and one skill.** The tools do what needs the Joshu API. The skill tells the rules that the tools cannot enforce: listen on `$PORT`, call other services through the proxy variables, keep data in `data/`, put keys in `secrets.env`, and never open a temporary tunnel. Since 2026-12-21 the skill also has a few short rules for the look, because strangers judge the owner by the app. The rest of the look and the logic are the judgment of the companion.
- **2026-12-20: each public app has a hostname of its own.** A hostname for each public app keeps the public apps apart in the browser, because cookies and storage belong to a hostname, and it lets a web server sit at the root of its address. A name with one label under the domain suffix needs no new certificate. The alternative was one apps hostname for a box with a path for each public app. Each public app could then read the cookies of the others, and each web server would need to know its path prefix.
- **2026-12-20: memory share, priority, and restarts without control groups.** The host gives the box no control groups, so the supervisor measures the memory itself and restarts a public app that is over its share. The low priority keeps the companion ahead of a busy public app. A hard limit on the processor time is not possible on such a host.
- **2026-12-20: the box refuses public apps on a host without namespaces.** The host test builds a whole app sandbox, because a partial app sandbox is worse than none. The default options of Docker block the app sandbox, so a self-hosted box needs the options `--security-opt seccomp=unconfined` and `--security-opt systempaths=unconfined`. The first alternative was `--cap-add SYS_ADMIN` in place of `seccomp=unconfined`. It gives each process of the box that runs as root a capability that can change the server. The second alternative was a seccomp profile of Joshu that allows only the system calls of the app sandbox, which needs one more file on the server of the owner. The third alternative was an app sandbox without a `proc` mount. The old root cannot be unmounted then with the tools of the image, and Node.js and other runtimes read `/proc`.
- **2026-12-21: the owner manages the public apps in a desktop app of their own.** The first build had a card in the Safety app. An owner who wants to make or rename an app does not look in the settings for approvals, and the card had no chat. The window uses the chat of `packages/jchat` and has no chat code of its own.
- **2026-12-21: the name for the owner is apart from the name in the address.** The owner can rename a public app without breaking the links that other people have. The field is optional, and the box makes a name from the public app name when it is missing, so the registry needed no migration.
- **2026-12-21: the create tool sends the id of the chat.** The window then knows which new public app belongs to the open chat. The alternative was to take the newest public app of the list, which is wrong when the companion makes two public apps at the same time.
- **2026-12-21: Caddy refuses requests from a page of a public app.** Two rules in Caddy, one for requests and one for WebSockets, cover ArozOS, the Joshu API, and the office editor. A check in each route of the Joshu API leaves the routes of ArozOS open, and those can change files. Another registered domain for the public apps is a clean wall, but it needs new certificates and changes the address of each public app that exists. The entry of `box.joshu.me` on the Public Suffix List is not open to us now: the list takes only services with at least 2000 to 3000 users, and browsers take months to get a new list. A registered domain only for the public apps is the lasting fix.
- **2026-12-21: the owner can type the app passcode, and only in the desktop app Apps.** A team often knows a passcode already. The companion gets no field for it, because the passcode would then be in the chat, in the traces, and in the memory. The box asks for at least 6 characters and nothing else. The wait after wrong tries counts for each visitor, so a passcode of 4 digits would fall to a few visitors who try together. The box refuses a bad passcode and makes none in its place, because the owner would then send the wrong one. Going online still makes a passcode at once, so the short way has no new step.
- **2026-12-22: the owner picks the icon from a list of 48 Tango icons.** The list is in `packages/public-app-service/src/shared/appIcons.ts`, and the Joshu API refuses each other text. The window shows them from the shared icon set of the box ([`design/README.md`](../design/README.md#tango-icon-pipeline)). Most of the 230 icons of the library are arrows and signs that say nothing about an app. Visitors do not see the icon.
- **2026-12-22: the file on the desktop is the truth about a shortcut.** A shortcut that the owner deleted on the desktop is gone, and one that somebody made by hand counts, so the box never adds a second one. A field in the registry for each shortcut would be wrong after each change by hand.
- **2026-12-22: offline removes the shortcut and online brings it back.** A shortcut to an offline public app opens only the page "This app is not available". For the same reason, a public app in preview gets no shortcut: its preview link works for one day.
- **2026-12-22: the box writes only its own shortcuts.** The file name comes from the public app name and starts with `public-app-`, so a public app with the name "Office" cannot replace the shortcut of the Office app. The box never replaces a file that exists, never follows a symbolic link, and changes only a shortcut that holds the address of the public app. ArozOS puts the name into the page of the desktop as HTML, so the box takes out tags and character codes.
- **2026-12-22: the companion gets no tool for the shortcut.** The routes need the signed-in owner, as the other routes of the window. A click is shorter than a sentence, and the desktop belongs to the owner.

## Limits and failure modes

- **No hard limit on processor time.** A public app can use all processor time that the companion does not use. The low priority, the request limit of the gate, and the count of restarts in box diagnostics are the mitigations.
- **No limit on disk space.** A public app can fill the disk of the box with the data that it saves, for example when strangers send many forms. The box does not measure the folder. The request limit of the gate slows this down for one visitor, but does not stop it.
- **Only HTTP and HTTPS outbound.** A public app cannot open a direct connection to a database or to a mail server. The restart tool returns the output of the public app, so the companion sees such a failure.
- **The two options of `docker run` on a self-hosted box.** They make the wall between the container and the server of the owner weaker. An owner who does not want public apps leaves them out, and the box then reports that public apps are not available.
- **AppArmor.** The app sandbox is not yet checked on a Linux server where AppArmor limits user namespaces, for example Ubuntu 24.04. The host test refuses public apps where the app sandbox cannot be built.
- **Cookies in a frame.** A browser that blocks cookies of other websites and does not support partitioned cookies asks for the app passcode at each visit when the public app shows in a frame of another website.
- **A public app that forbids frames.** The gate adds no header against frames, but the code of a public app can. A double-click on its shortcut then opens an empty window. "Open in New Tab" in the right-click menu of the icon works.
- **A rename while the window is closed.** The open desktop shows the new name of a shortcut only after its next load, because ArozOS compares only file names.
- **Cookies of the parent domain.** On a box that Joshu runs, a page of a public app can set a cookie for `box.joshu.me`, and the browser sends it to the desktop. The page can disturb the desktop session with it, for example sign the owner out, but it cannot read the desktop cookie. A registered domain only for the public apps would stop it.
- **Text of strangers.** The companion can read `data/` of a public app, and the text there can try to instruct the companion, as an email of a stranger can. The folder is outside the Owner Desktop, so the companion reads it only when the owner asks, and the action guard still asks the owner before each send.
- **Temporary tunnels.** A companion can still open a temporary tunnel with a shell command. Nothing blocks it. The skill tells the companion to use a public app, and box diagnostics reports each temporary tunnel.
- **One address for all visitors behind a reverse proxy of the owner.** Caddy in the box does not trust the forwarded address of another proxy, so behind a reverse proxy of the owner the gate sees the address of that proxy for each visitor. The request limit and the wait after wrong app passcodes then count for all visitors of one public app together. Behind a Cloudflare Tunnel, the gate sees the address of each visitor.
- **A restart of the box.** While the box restarts or gets a new release, a public app does not open. After the start, the public app service starts each public app again by itself.
- **The public app service stops.** The start script starts it again. While it is down, Caddy answers a public app address with status 502, and the Joshu API reports that the service does not run.
- **The control plane does not answer.** The Joshu API makes no public app then and tells the companion to try later. A public app that exists keeps its address.

## Code map

| Area | Path |
| --- | --- |
| App sandbox script and bridge | `deploy/scripts/public-app-sandbox.sh`, `deploy/scripts/public-app-bridge.py` |
| Public app service: entry point and settings | `packages/public-app-service/src/index.ts`, `config.ts` |
| Supervisor, host test, environment of a public app | `packages/public-app-service/src/supervisor.ts`, `hostTest.ts`, `appEnv.ts`, `outputLog.ts` |
| Public app gate, its cookies and pages, visitor counts | `packages/public-app-service/src/gate.ts`, `cookies.ts`, `pages.ts`, `visitors.ts` |
| Outbound proxy | `packages/public-app-service/src/outboundProxy.ts` |
| Shared module: form of the registry, paths, request limiter, status file | `packages/public-app-service/src/shared/` |
| Public app registry | `src/publicApps/registry.ts` |
| Routes of the companion tools and of the desktop app Apps | `src/publicApps/routes.ts` |
| Owner prompt that puts a public app online | `src/publicApps/publish.ts` |
| Hostname from the control plane or from the apps domain | `src/publicApps/addresses.ts` |
| Entry `public_apps` of health component `capabilities` | `src/publicApps/health.ts` |
| Plugin of the companion tools | `.hermes/plugins/joshu-public-apps/` |
| Skill | `integrations/hermes/skills/apps/public-apps/SKILL.md` |
| Plugin and toolset in the Hermes configuration, section "Public apps" of the context file | `src/hermesApi.ts`, `src/hermesContextFile.ts` |
| Desktop app Apps | `apps/public-apps/src/` (`App.tsx`, `AppPage.tsx`, `ChatPanel.tsx`, words and buttons in `appsView.ts`), `arozos/subservice/public-apps/` |
| Chat of each public app | `src/jchat/sessionIndex.ts`, `src/agUiAppContext.ts` |
| Caddy route, refusal of requests from a page of a public app | `deploy/scripts/render-caddyfile.sh` (`public_app_routes`) |
| Start of the service | `deploy/scripts/vps-start.sh` (`single_container_public_apps`) |
| Query `public_apps` of box diagnostics | `packages/instance-agent/src/diagnostics.ts`, `diagnosticsProbe.ts` |

Settings: `JOSHU_PUBLIC_APPS_DOMAIN` (the apps domain of a self-hosted box), `JOSHU_PUBLIC_APP_GATE_PORT` (default 8799), `JOSHU_PUBLIC_APP_MEMORY_MB` (default 512), and `JOSHU_PUBLIC_APPS_ROOT` (the folder of the public apps, by default `<data root>/public-apps`).

Tests: `npm run test:public-apps` (registry, routes, publish, addresses), `npm run test:public-app-service` (gate, outbound proxy, supervisor, shared module, environment), `npm run test:public-apps-plugin`, `npm run test:public-apps-hermes`, `npm run test:public-apps-window` (the desktop app Apps in Google Chrome with the real routes, without a model), and the route checks in `scripts/test-single-container.mjs`. `npm run test:public-app-isolation` runs on a box and not in CI: a test public app tries each path to the data of the owner and expects a refusal for each.
