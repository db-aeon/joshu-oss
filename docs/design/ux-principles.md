# UX principles

Joshu follows the rules below for each change to what the owner sees, hears, or has to do. The rules cover the desktop apps, and also text messages, phone calls, email, and chat, because most owners meet the companion through messages more often than through the desktop. The visual rules (colors, fonts, surfaces) are in [`README.md`](README.md).

## Remove before you add

Before you add an element, a message, an animation, a setting, or a step, check whether the owner is better off with it. The change that does the job with the fewest parts is the best change. For example, if a status line and a toast tell the owner the same thing, keep one of them. Moreover, when you fix a problem, first look for something to remove, and add a new part only when removing does not fix the problem.

The questions to ask for each new part are:

1. Does the owner need the part to finish the task, or to know something they can act on?
2. Does an existing part already do the same job?
3. What does the owner lose if the part is not there?

If the answer to the third question is "nothing", don't add the part.

## The more often the owner meets something, the less it should do

A part that the owner uses many times a day must be fast and quiet, because each extra moment adds up. For example, a menu that opens 200 times a day with a 300 ms animation costs the owner one minute each day, and more than six hours a year. A part that the owner sees once, such as the first welcome screen, can take more time and show more.

For the desktop, the rules are:

- Menus, the start menu, the taskbar, and window chrome open at once, with no animation.
- A close animation is fine if it is short (150 ms or less) and the owner can act during it.
- List items and buttons change on hover with no transition.
- Don't animate a part only to make it look alive.

For messages, the same rule means that a message the owner gets every day, such as a daily summary, must be the shortest message that does the job.

## Messages to the owner

Send a message only when the owner needs to know something or needs to act. Don't send a progress update unless the owner asked for one, or the wait is long enough that the owner could think the request was lost. When you send a progress update, say when the next message will come.

The general rules for each message are:

- One matter for each message, and one message for each matter. Merge two messages about the same matter into one.
- The first sentence tells the owner what they must do, or what happened.
- Ask at most one question, and make the question easy to answer with yes, no, or a short reply.
- Reply on the channel that the owner used, unless the owner asked for a different channel.

Each channel has extra rules:

- Text message (SMS)
  - Use plain text, with no Markdown and no lists.
  - Keep a text under 320 characters (two SMS segments) when you can, and put at most one link in it.
  - Never put a password, a code, or a secret in a text.
- Phone call
  - Don't fill a silence with filler such as "still looking". Say what the companion will do and how it will report back, and then report on that channel.
  - Read out only what the owner needs to hear. Send long details by text or email.
- Email
  - The subject names the matter, for example "Dentist on Tuesday: pick a time".
  - Put the decision or the answer in the first sentence, and the details after it.
- Chat
  - Answer first, and then give the details.
  - When the work takes more than a short time, say so and do the work in the background.

Before (SMS): Hi! Just a quick update: I'm still working on your request about the dentist. I've checked a few options and I'll keep you posted as I make progress!

After (SMS): The dentist has Tuesday 10:00 or Thursday 15:00. Which one should I book?

## Questions and confirmations

Ask the owner a question only when the companion cannot find the answer and cannot pick a safe default. Don't ask the owner something that the companion can read from the calendar, the mail, the files, or the memory of the box.

Ask for a confirmation only when an action affects another person or cannot be undone. Don't ask the owner to confirm a request that they just made in clear words. When a question waits for an answer, say what happens if the owner does not answer, for example "If I don't hear back by 17:00, I'll leave the meeting as it is."

Ask one question at a time. If the companion needs three answers, ask the most important question first, and ask the next question only if it is still needed.

## Steps

Count the steps that the owner takes to get the benefit of a feature, and keep the count as small as you can. A change must not add a step to an existing task unless the step prevents harm. A major feature has a step budget: the number of steps on its happy path, which is the shortest path from "the owner has not used the feature" to the first benefit. The build must not make the owner take more steps than the step budget.

Prefer a good default to a setting. Add a setting only when most owners need a different value from each other, and the default is wrong for many of them.

## Screens

Each screen tells the owner what they can do next. For example:

- An empty state says why the screen is empty and what the owner can do to fill it.
- An error says what happened and what the owner can do, in plain words. It never shows a stack trace or an error code alone.
- A screen that waits shows something within one second, and says what it waits for when the wait is longer than a few seconds.

Text on a screen follows the same plain writing rules as the documents: simple words, complete sentences, and no jargon. Use the terms that the owner sees elsewhere on the desktop, for example the app names on the desktop.

## Review checklist

A reviewer checks each change to what the owner sees, hears, or has to do with these questions:

1. Can the change do its job with fewer parts, messages, or steps?
2. Does a part that the owner meets many times a day animate, wait, or say more than it must?
3. Does each new message have one matter, a clear first sentence, and at most one question?
4. Does the change ask the owner something that the companion could find out, or confirm something that the owner just asked for?
5. Does the change add a step or a setting, and if so, is the reason in the change?
6. Do empty states, errors, and waits tell the owner what to do next?
