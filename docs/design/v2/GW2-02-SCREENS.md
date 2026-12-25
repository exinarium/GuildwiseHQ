---
title: "GW2-02-SCREENS"
kind: file
status: approved
version: 1
document_id: 595116ae-8ca0-419d-9536-25e851df8f76
approved_at: 2026-12-16T08:06:30.291Z
tags: ["gw2"]
---
# Guildwise 2.0 screens: what every screen says

Generated 2026-12-15 from the prototype (GW2-prototype.html). One entry per board: the route, what state it shows, the exact words on screen and the actions offered. Use the words as written; they follow the product vocabulary in the spec, section 4.

Pictures of the same boards are in the GW2-boards PDFs and in GW2-boards-png.zip (file name = board name).

Sample data: a new organization "Pawsome Studio", owner Sam Okafor, computer "Sam’s PC" (Windows 11), first project "Pawsome Booking" (key PAW). The busy organization is "Northwind Labs".

## First run

Pictures: GW2-boards-1-first-run.pdf

### fr-01-welcome: Sign up

- Route: `/welcome` (computer, 1360 px wide)
- Data: new organization
- Actions: Continue with GitHub · Continue with a passkey · Open a sample organization

On screen:

```text
Guildwise
Run a team of AI agents like a company.
You say what you want built. A chief of staff, analysts, builders, reviewers and testers do the work on your own computer, with your own AI plan. They come to you only when a decision is yours.
Your name
Name your organization
Continue with GitHub
Continue with a passkey
Signing up with GitHub also saves a step later. Free. No card. Your code and your AI account never leave your computer.
Runs on your computer
Guildwise hosts the screens. The work happens on your machine.
Your accounts stay yours
Sign-ins are stored on your computer, not with us.
Decide from anywhere
Approve from your computer, phone or watch.
Want to look around first? Open a sample organization
```

### fr-02-hub: Setup hub: four steps

- Route: `/start` (computer, 1360 px wide)
- Data: new organization

On screen:

```text
Guildwise
Four steps to a working team
About seven minutes. You can stop anywhere and carry on later. Nothing here needs a terminal.
1
Connect this computer
Install one app. It checks and fixes everything it needs.
Start
2
Sign in to your AI
Use the Claude, ChatGPT or Gemini plan you already pay for.
1 min
3
Connect your code
Sign in to GitHub once. No keys to make, no settings to find.
1 min
4
Start your first project
Say what you want. Ada picks the stack, the team and the tools.
3 min
Add your phone and watch
Optional. Approve from your wrist while the team keeps going.
1 min
What gets installed, and what stays with you
On your computer
The Guildwise app, a private space the agents work in, and only the tools your projects need.
Stays on your computer
Your code, your AI sign-in, your GitHub access, your passwords and keys.
With Guildwise
These screens, your board and cards, and messages to your phone. No AI runs on our side.
```

### fr-03-computer: Connect this computer: download

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Download and open · Windows · macOS · Linux · All fine · Virtualization off · No admin rights

On screen:

```text
Guildwise
Save and close
Connect this computer
Your agents work here, in a private space they cannot leave. One app sets it all up and keeps it updated.
Guildwise for Windows
We think this computer runs Windows. 84 MB, signed by Guildwise.
Download and open
Not this computer’s system?
Windows
macOS
Linux
It already knows you
The download is tied to this sign-in. No code to copy.
It fixes what is missing
Each check has a Fix button. You never open a terminal.
It picks up where it stopped
If Windows needs a restart, setup carries on by itself afterwards.
My agents should work on another machine
Prototype: try a problem case
All fine
Virtualization off
No admin rights
```

### fr-04-computer-uac: Connect this computer: Windows asks once

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Yes · No

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Do you want to allow this app to make changes to your device?
Guildwise Setup
Verified publisher: Guildwise
Asked once. Used to turn on one Windows feature and nothing else.
Yes
No
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-05-computer-restart: Connect this computer: one restart

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Restart now · Later

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
Windows needs one restart to finish this.
Save your work first. Setup carries on by itself when you sign back in.
Restart now
Later
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-06-computer-safety: Connect this computer: one safety choice

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · See the 12 settings behind this choice · Continue

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Balanced Most people choose this
Agents may install tools from a trusted list and run tests in containers. Anything that reaches outside the private space asks you first.
Strict
Every tool install and every network destination asks you first. Slower, with more approvals.
See the 12 settings behind this choice
Continue
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-07-computer-passkey: Connect this computer: approval passkey

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Create with Windows Hello

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
Balanced
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Create with Windows Hello
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-08-computer-done: Connect this computer: connected

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Next: sign in to your AI

On screen:

```text
Guildwise
Save and close
Sam’s PC is connected
Six checks passed. The app sits in your system tray and keeps itself up to date.
Sam’s PC
Windows · agents’ private space ready · careful by default
Online
Next: sign in to your AI
```

### fr-09-computer-virt: Problem: virtualization is off

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · I switched it on, check again

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
A setting inside this PC is switched off.
It is called virtualization and only you can switch it on, in the screen that appears before Windows starts. We found your model: Dell XPS 15.
Show me how on a Dell XPS 15
4 steps with pictures, about 3 minutes. Sent to your phone too, because this PC will be restarting.
Use an always-on server instead
Skip this PC. Agents work on a server you rent.
I switched it on, check again
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-10-computer-noadmin: Problem: no administrator rights

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Try again as administrator

On screen:

```text
Guildwise
Save and close
Setting up Sam’s PC
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this PC
Windows 11, 16 GB memory, 212 GB free
This PC is managed by someone else.
Setup needs an administrator once, to turn on one Windows feature. After that, nothing runs as administrator.
Ask my IT person
A ready-made note saying exactly what gets switched on, and why.
Use another computer or a server
Agents work there. You still run everything from this PC.
Start with office work only
Agents that write, research and answer, with no access to files or tools on this PC. Needs an AI key instead of a plan.
Try again as administrator
Turn on the Windows feature that keeps agents separate
Agents work in their own Linux space. They cannot see your documents or your Windows files.
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Create your approval passkey
Windows Hello signs your approvals. Replaces pairing codes and fingerprints.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-11-computer-mac: Connect this computer: macOS

- Route: `/start/computer` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close

On screen:

```text
Guildwise
Save and close
Setting up Sam’s MacBook
This is the Guildwise app on your computer. This page follows along; you can close it.
Guildwise setup
Check this computer
16 GB memory, 212 GB free
Create a separate account for the agents
Agents cannot see your documents or your own account.
Build the agents’ private space
A locked room on this computer for code and tools.
Choose how careful to be
One choice now. You can change the details later.
Create your approval passkey
Touch ID signs your approvals.
Connect to Pawsome Studio
Signed, outgoing connection. No ports opened on this computer.
Today this takes a terminal, an administrator password, a typed sentence, twelve questions, a pairing code and up to three restarts.
```

### fr-12-ai: Sign in to your AI: found on this computer

- Route: `/start/ai` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Use this · Claude Pro or Max plan Sign in · ChatGPT Plus or Pro plan, runs Codex Sign in · Gemini Google AI plan Sign in · An API key Pay per use, from any provider Paste key · See what each plan allows

On screen:

```text
Guildwise
Save and close
Sign in to your AI
Agents think with the AI plan you already have. Guildwise adds no AI charge of its own.
Found on this computer: Claude Code, signed in
sam@pawsome.studio · Max plan
Use this
The agents get their own copy of this sign-in inside their private space. Your own Claude Code keeps working as before.
OR SIGN IN TO SOMETHING ELSE
Claude
Pro or Max plan
Sign in
ChatGPT
Plus or Pro plan, runs Codex
Sign in
Gemini
Google AI plan
Sign in
An API key
Pay per use, from any provider
Paste key
Each AI company has its own rules about using a personal plan for automated work. See what each plan allows.
```

### fr-13-ai-browser: Sign in to your AI: provider window

- Route: `/start/ai` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Authorize

On screen:

```text
Guildwise
Save and close
Finish in the ChatGPT window
We opened ChatGPT’s own sign-in page. Approve there and come back; this page moves on by itself.
auth.openai.com/authorize
Guildwise on Sam’s PC would like to use your ChatGPT plan
Signed in as sam@pawsome.studio
Authorize
Waiting for ChatGPT…
```

### fr-14-ai-done: Sign in to your AI: capacity

- Route: `/start/ai` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Next: connect your code · Add another AI

On screen:

```text
Guildwise
Save and close
Claude is signed in
Your sign-in is stored on Sam’s PC and nowhere else. Guildwise never sees it.
Claude
sam@pawsome.studio · on Sam’s PC
Signed in
Room for about 3 agents at once
Based on your plan’s limits. When the plan runs out for the day, agents wait and you get a note; nothing is charged.
Next: connect your code
Add another AI
```

### fr-15-code: Connect your code

- Route: `/start/github` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Connect GitHub · GitLab Sign in with GitLab · Bitbucket Sign in with Bitbucket · Azure DevOps Sign in with Microsoft

On screen:

```text
Guildwise
Save and close
Connect your code
Your projects live in repositories. Sign in once and Guildwise creates them, copies them to Sam’s PC and sends changes back.
GitHub
Approve in your browser. Takes about 20 seconds.
Connect GitHub
Make an SSH key
Paste it into GitHub settings
Install the GitHub tool
Create a token
None of this any more.
GitLab
Sign in with GitLab
Bitbucket
Sign in with Bitbucket
Azure DevOps
Sign in with Microsoft
I don’t have an account anywhere yet
Keep the code on Sam’s PC for now. Connect GitHub later and it moves across with its history.
My company requires SSH keys or its own git server
```

### fr-16-code-device: Connect your code: approve on GitHub

- Route: `/start/github` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Authorize github

On screen:

```text
Guildwise
Save and close
Approve on GitHub
GitHub opened in a new window with this code already filled in. Check that it matches, then choose Authorize. GitHub names its own sign-in tool, “GitHub CLI”, which Guildwise installed for you.
YOUR CODE
7K2M-Q9XD
Waiting for GitHub…
The code goes from GitHub straight to Sam’s PC. It does not pass through Guildwise.
Authorize GitHub CLI
Device code
7K2M-Q9XD
GitHub CLI by GitHub wants access to your account: repositories · organizations (read)
Authorize github
```

### fr-17-code-scope: Connect your code: where the team may work

- Route: `/start/github` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Repositories I choose Pick from your 14 repositories next. · All my repositories Includes ones you create later. · Finish

On screen:

```text
Guildwise
Save and close
Where may the team work?
Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team touch. You can change it any time.
Only repositories Guildwise creates Recommended
Safest start. Your existing code is untouched.
Repositories I choose
Pick from your 14 repositories next.
All my repositories
Includes ones you create later.
Create new repositories in
sam-okafor (personal)
pawsome-studio (organization)
Some organizations ask an owner to approve GitHub’s sign-in tool once.
Finish
```

### fr-18-code-done: Connect your code: connected

- Route: `/start/github` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Change · Next: start your first project

On screen:

```text
Guildwise
Save and close
GitHub is connected
No keys were made and nothing was pasted. Access is stored on Sam’s PC only, and you can switch it off here or on GitHub.
sam-okafor
Guildwise creates new repositories here, and keeps to those.
Connected
Commits appear as
Sam Okafor, with “built with Guildwise” in the message Change
New repositories
Private, in sam-okafor
Agents
Never hold this access. Sam’s PC pushes for them after review.
Next: start your first project
```

### fr-19-hub-done: Setup hub: all done

- Route: `/start` (computer, 1360 px wide)
- Data: new organization
- Actions: Go to Home

On screen:

```text
Guildwise
You are set up.
Your team is working. Add your phone and watch so decisions reach you anywhere.
Connect this computer
Sam’s PC is connected and passed 6 checks.
Done
Sign in to your AI
Claude, signed in as sam@pawsome.studio. Room for 3 agents at once.
Done
Connect your code
GitHub, sam-okafor. New repositories are created for you.
Done
Start your first project
Pawsome Booking is running. 5 agents hired.
Done
Add your phone and watch
Optional. Approve from your wrist while the team keeps going.
1 min
Go to Home
What gets installed, and what stays with you
On your computer
The Guildwise app, a private space the agents work in, and only the tools your projects need.
Stays on your computer
Your code, your AI sign-in, your GitHub access, your passwords and keys.
With Guildwise
These screens, your board and cards, and messages to your phone. No AI runs on our side.
```

## New project

Pictures: GW2-boards-2-new-project.pdf

### np-01-describe: New project: one sentence

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Say it · Add a sketch or screenshot · Draft the plan · A website · An online shop · A phone app · A web app · An API · An automation · Research, no code · Office work, no code

On screen:

```text
Guildwise
Save and close
What do you want to build?
One sentence is enough. Ada, your chief of staff, drafts the plan: what it is built with, who works on it and what they need. You check it before anything starts.
Say it
Add a sketch or screenshot
Draft the plan
OR START FROM
A website
An online shop
A phone app
A web app
An API
An automation
Research, no code
Office work, no code
I already have code
Pick a repository. Atlas reads it, works out what it is built with and installs what it needs.
```

### np-02-plan: New project: Ada's plan

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Edit · TEAM Product crew: 5 agents and Atlas Change · Start the project

On screen:

```text
Guildwise
Save and close
G
Here is the plan for Pawsome Booking
“A booking site for my dog-grooming salon, with text reminders and a deposit at booking.” Edit
BUILT WITH
Next.js web app · Website with accounts, payments and a database
Change
CODE LIVES IN
New private repository, sam-okafor/pawsome-booking
Change
TEAM
Product crew: 5 agents and Atlas
Change
TOOLS TO INSTALL ON SAM’S PC
Node.js, pnpm, Postgres, Playwright · 4 items
Change
WHERE IT RUNS
A test copy on Sam’s PC now. A live site when you are ready.
Change
First cards
PAW-1
Book a slot: service, groomer, time
PAW-2
Deposit at booking
PAW-3
Text reminder the day before
PAW-4
Salon calendar for staff
Margaret writes these out in full and asks you when something is unclear.
Your AI plan
3 agents at once
Fits your Claude plan. No extra AI charge from Guildwise.
Start the project
About 3 minutes. You can keep using this computer.
```

### np-03-plan-stack: New project: choosing the stack

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Edit · TEAM Product crew: 5 agents and Atlas Change · Start the project

On screen:

```text
Guildwise
Save and close
G
Here is the plan for Pawsome Booking
“A booking site for my dog-grooming salon, with text reminders and a deposit at booking.” Edit
BUILT WITH
Next.js web app · Website with accounts, payments and a database
Close
Next.js web app Ada’s pick
Bookings need pages, sign-in, payments and a database. This is the most common way to build that, so your agents make fewer mistakes with it.
Astro site
Best when the site is mostly pages and a contact form. Bookings with payments would outgrow it.
Django web app
A good fit if you or your team know Python. Comes with staff admin screens for free.
Phone app (Expo)
Choose this when customers should install an app. A booking site reaches people faster.
I know what I want
CODE LIVES IN
New private repository, sam-okafor/pawsome-booking
Change
TEAM
Product crew: 5 agents and Atlas
Change
TOOLS TO INSTALL ON SAM’S PC
Node.js, pnpm, Postgres, Playwright · 4 items
Change
WHERE IT RUNS
A test copy on Sam’s PC now. A live site when you are ready.
Change
First cards
PAW-1
Book a slot: service, groomer, time
PAW-2
Deposit at booking
PAW-3
Text reminder the day before
PAW-4
Salon calendar for staff
Margaret writes these out in full and asks you when something is unclear.
Your AI plan
3 agents at once
Fits your Claude plan. No extra AI charge from Guildwise.
Start the project
About 3 minutes. You can keep using this computer.
```

### np-04-plan-team: New project: the team

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Edit · TEAM Product crew: 5 agents and Atlas Close · Start the project

On screen:

```text
Guildwise
Save and close
G
Here is the plan for Pawsome Booking
“A booking site for my dog-grooming salon, with text reminders and a deposit at booking.” Edit
BUILT WITH
Next.js web app · Website with accounts, payments and a database
Change
CODE LIVES IN
New private repository, sam-okafor/pawsome-booking
Change
TEAM
Product crew: 5 agents and Atlas
Close
Solo builder
One builder and a reviewer. For small sites and scripts.
M
L
E
Product crew Ada’s pick
Spec, design, build, review, test. The default for an app people will pay for.
M
O
L
E
B
Full crew More than your plan runs at once
Adds a second builder and a writer. Needs more AI capacity than you have connected.
M
O
L
Gr
E
M
Margaret Business analyst
Turns what you say into cards with clear acceptance checks.
O
Olga Architect
Chooses how it is built and splits big work into small cards.
L
Linus Builder
Writes the code for one card at a time.
E
Edsger Reviewer
Reads every change and pushes back.
B
Barbara Tester
Runs the app for real in a browser before you see it.
At
Atlas DevOps, comes with Sam’s PC
Looks after this computer: tools, test copies and releases. Hired automatically.
TOOLS TO INSTALL ON SAM’S PC
Node.js, pnpm, Postgres, Playwright · 4 items
Change
WHERE IT RUNS
A test copy on Sam’s PC now. A live site when you are ready.
Change
First cards
PAW-1
Book a slot: service, groomer, time
PAW-2
Deposit at booking
PAW-3
Text reminder the day before
PAW-4
Salon calendar for staff
Margaret writes these out in full and asks you when something is unclear.
Your AI plan
3 agents at once
Fits your Claude plan. No extra AI charge from Guildwise.
Start the project
About 3 minutes. You can keep using this computer.
```

### np-05-plan-tools: New project: tools to install

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Edit · TEAM Product crew: 5 agents and Atlas Change · Start the project

On screen:

```text
Guildwise
Save and close
G
Here is the plan for Pawsome Booking
“A booking site for my dog-grooming salon, with text reminders and a deposit at booking.” Edit
BUILT WITH
Next.js web app · Website with accounts, payments and a database
Change
CODE LIVES IN
New private repository, sam-okafor/pawsome-booking
Change
TEAM
Product crew: 5 agents and Atlas
Change
TOOLS TO INSTALL ON SAM’S PC
Node.js, pnpm, Postgres, Playwright · 4 items
Close
Node.js 22
58 MB
Trusted list
pnpm
9 MB
Trusted list
Postgres 17 (container)
160 MB
Trusted list
Playwright browser
140 MB
Trusted list
Installed inside the agents’ private space on Sam’s PC, not on your own account. Later, when an agent needs something else, Atlas asks you on the Desk.
WHERE IT RUNS
A test copy on Sam’s PC now. A live site when you are ready.
Change
First cards
PAW-1
Book a slot: service, groomer, time
PAW-2
Deposit at booking
PAW-3
Text reminder the day before
PAW-4
Salon calendar for staff
Margaret writes these out in full and asks you when something is unclear.
Your AI plan
3 agents at once
Fits your Claude plan. No extra AI charge from Guildwise.
Start the project
About 3 minutes. You can keep using this computer.
```

### np-06-running: New project: setting up

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Show a failed step

On screen:

```text
Guildwise
Save and close
Setting up Pawsome Booking
Each line is something you used to do by hand. Leave this page if you like; Home shows the progress.
Create the project
Pawsome Booking, key PAW
Create the repository on GitHub
sam-okafor/pawsome-booking, private
Install the tools
Node.js 22 · pnpm · Postgres 17 (container) · Playwright browser
Create the starter app
npx create-next-app@latest pawsome-booking --yes
Save the first version
First commit by Sam Okafor, built with Guildwise
Start a test copy
Runs on Sam’s PC, only you can open it
Hire the team
Margaret, Olga, Linus, Edsger, Barbara
Hand over to Margaret
She writes the first four cards
Prototype:
Show a failed step
```

### np-07-failed: New project: a step failed

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Try again · Skip, install it later · Ask Atlas to look · Show a failed step

On screen:

```text
Guildwise
Save and close
Setting up Pawsome Booking
Each line is something you used to do by hand. Leave this page if you like; Home shows the progress.
Create the project
Pawsome Booking, key PAW
Create the repository on GitHub
sam-okafor/pawsome-booking, private
Install the tools
Node.js 22 · pnpm · Postgres 17 (container) · Playwright browser
The browser for tests did not download.
The connection dropped at 61%. Nothing is broken; the other tools are installed.
Try again
Skip, install it later
Ask Atlas to look
Create the starter app
npx create-next-app@latest pawsome-booking --yes
Save the first version
First commit by Sam Okafor, built with Guildwise
Start a test copy
Runs on Sam’s PC, only you can open it
Hire the team
Margaret, Olga, Linus, Edsger, Barbara
Hand over to Margaret
She writes the first four cards
Prototype:
Show a failed step
```

### np-08-ready: New project: it is running

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Open Desk · Open the project · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Projects
New project
Pawsome Booking is running
Three minutes ago this was one sentence. The starter app is live on a test address and Margaret is writing the first card.
paw-test.sams-pc.guildwise.run
Pawsome Booking
Your starter app is running. The team builds from here.
Book a slot
Sign in
M
Margaret is writing PAW-1
Book a slot: service, groomer, time
Spec
At
Atlas is watching the test copy
Healthy · restarts by itself
Running
3 things already need you
Margaret has a question about deposits. Atlas asks for one tool and a test account.
Open Desk
Answer from your phone or watch
One scan. Then the team never waits for you to be at this desk.
What was set up
Code
github.com/sam-okafor/pawsome-booking
Built with
Next.js web app
Team
Margaret, Olga, Linus, Edsger, Barbara, Atlas
Tools
4 installed on Sam’s PC
Open the project
Home
```

### np-09-needs-setup: New project before setup is done

- Route: `/new` (computer, 1360 px wide)
- Data: new organization
- Actions: Save and close · Connect this computer Do this · Sign in to your AI Do this · Connect your code (optional for now) Do this

On screen:

```text
Guildwise
Save and close
Two things first
A project needs a computer for the agents to work on and an AI for them to think with.
Connect this computer
Do this
Sign in to your AI
Do this
Connect your code (optional for now)
Do this
```

## Working day

Pictures: GW2-boards-3-working-day.pdf

### w-01-home-empty: Home: empty organization

- Route: `/home` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk · Projects · Team · Journeys · Apps & forms · Setup not finished · Settings · Notifications · Ask Ada · Continue · Start your first project · Ada

On screen:

```text
Pawsome Studio
Owner · 0 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
Projects
Team
BUSINESS
Journeys
Apps & forms
Setup not finished
Settings
SO
Sam Okafor
Owner
Home
TUESDAY 15 DECEMBER
Good afternoon, Sam
Finish setting up
3 of 4 steps done
Continue
G
Your organization is empty, for now
Tell Ada what you want to build. She plans it, hires the team and gets a first version running on your computer.
Start your first project
```

### w-02-home-day1: Home: first project running

- Route: `/home` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Open Desk · Open project · All · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Home
TUESDAY 15 DECEMBER
Good afternoon, Sam
3
things need you
Is the booking deposit refundable?
Install the Stripe tool on Sam’s…
Let the team use your Stripe tes…
Open Desk
0/4
CARDS DONE
PAWSOME BOOKING
Booking
just started
Open project
AGENTS WORKING
2 of 7
Margaret, Atlas
AI PLAN TODAY
8% used
Claude
COMPUTERS
1 online
Sam’s PC
CARDS DONE THIS WEEK
0
First card is in spec
Projects
All
Pawsome Booking
PAW
Phase 1 · Booking · just started
Starting
Live now
2 working
M
Book a slot
PAW-1 · Margaret writes the spec
Spec
At
Test copy of Pawsome Booking
Atlas keeps it running
Running
```

### w-03-home-busy: Home: busy organization

- Route: `/home` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Open Desk · Open project · All · Research digest RDG Weekly issue 14 · Fri Ahead · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Home
TUESDAY 15 DECEMBER
Good morning, Sam
4
things need you
Should saved carts expire?
Merge GWP-209: passkey sign-in
Install Android build tools on B…
Open Desk
14/24
CARDS DONE
WEB SHOP
Checkout
ETA Wed 16 Dec
Open project
AGENTS WORKING
5 of 9
Grace, Edsger, Atlas…
AI PLAN TODAY
62% used
Claude · resets 05:00
COMPUTERS
2 of 3 online
Cloud VPS is offline
CARDS DONE THIS WEEK
9
2 more than last week
Projects
All
Web shop
SHOP
Phase 3 · Checkout · ETA Wed 16 Dec
1 question
Guildwise Platform
GWP
2.0.0 rework · ETA Fri 18 Dec
Approve
FADE fitness app
FADE
Phase 1 · Wearables · ETA Jan
On track
Research digest
RDG
Weekly issue 14 · Fri
Ahead
Live now
3 working
Gr
Passkey sign-in for people
GWP-212 · Grace builds
Build
E
Carts survive sign-in
SHOP-38 · Edsger reviews
Review
At
Release 1.4.3 to the test site
Atlas, health checks 4 of 5
Release
```

### w-04-desk-question: Desk: a question

- Route: `/desk/n1` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Refund until 24 h before · Never refund · Answer in my own words · All 3 · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
M
Margaret, business analyst · PAW · now
Is the booking deposit refundable?
Question
Margaret needs this for PAW-2. Most salons refund up to 24 hours before the appointment.
G
Ada recommends: Refund until 24 h before
It is what most businesses like yours do, and it is easy to change later.
Refund until 24 h before
Never refund
Answer in my own words
Routine
Easy to undo and stays inside the sandbox. Can be decided on: watch, phone or computer.
```

### w-05-desk-tool: Desk: tool install request

- Route: `/desk/n2` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Approve · Not now · All 3 · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
At
Atlas, devops · PAW · now
Install the Stripe tool on Sam’s PC
Tool install
Atlas needs it so Barbara can test payments without real money. From the trusted list, 24 MB.
G
Ada recommends: approve
It is on the trusted list and stays inside the agents’ private space.
Approve
Not now
Routine
Easy to undo and stays inside the sandbox. Can be decided on: watch, phone or computer.
```

### w-06-desk-access: Desk: access request, needs passkey

- Route: `/desk/n3` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Allow with passkey · Not now · Ask a question · All 3 · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
At
Atlas, devops · PAW · now
Let the team use your Stripe test account
Access
Atlas needs a test key so Barbara can try payments without real money. The key is stored on Sam’s PC only. Agents use it but never see it.
G
Ada recommends: approve
It is a test key, so no real money can move. You can take it away again in Settings.
Allow with passkey
Not now
Ask a question
Needs your passkey
Changes your main code, your live site or what the team can reach. Can be decided on: phone or computer, with a passkey.
```

### w-07-desk-passkey: Desk: passkey sheet

- Route: `/desk/n3` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Allow with passkey · Not now · Ask a question · All 3 · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
At
Atlas, devops · PAW · now
Let the team use your Stripe test account
Access
Atlas needs a test key so Barbara can try payments without real money. The key is stored on Sam’s PC only. Agents use it but never see it.
G
Ada recommends: approve
It is a test key, so no real money can move. You can take it away again in Settings.
Allow with passkey
Not now
Ask a question
Needs your passkey
Changes your main code, your live site or what the team can reach. Can be decided on: phone or computer, with a passkey.
```

### w-08-desk-empty: Desk: nothing needs you

- Route: `/desk` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · See what you decided · Ada

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
Nothing needs you
The team is working. New decisions reach your watch and phone.
See what you decided
```

### w-09-desk-busy: Desk: release to live

- Route: `/desk/d4` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · History · M Should saved carts expire? Margaret · SHOP · 12 min · E Merge GWP-209: passkey sign-in Edsger · GWP · 25 min · Release with passkey · Not now · Ask a question · All 4 · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
4 waiting
History
M
Should saved carts expire?
Margaret · SHOP · 12 min
E
Merge GWP-209: passkey sign-in
Edsger · GWP · 25 min
At
Install Android build tools on Build PC
Atlas · FADE · 1 h
At
Release Web shop 1.4.3 to the live site
Atlas · SHOP · 2 h
At
Atlas, devops · SHOP · 2 h
Release Web shop 1.4.3 to the live site
Release
Test site healthy for 2 hours. 6 cards since 1.4.2. You can go back to 1.4.2 in one step.
TEST SITE
Healthy 2 h
Atlas
CARDS
6 since last
All reviewed
GO BACK
One step
To the last version
G
Ada recommends: approve
Review and tests passed, and you can undo it in one step.
Release with passkey
Not now
Ask a question
Needs your passkey
Changes your main code, your live site or what the team can reach. Can be decided on: phone or computer, with a passkey.
You approve exactly version c41d07b
```

### w-10-projects: Projects

- Route: `/projects` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Projects
Projects
Everything your team is building.
New project
Web shop
SHOP
Phase 3 · Checkout · ETA Wed 16 Dec
Next.js web app
1 question
Guildwise Platform
GWP
2.0.0 rework · ETA Fri 18 Dec
TypeScript monorepo
Approve
FADE fitness app
FADE
Phase 1 · Wearables · ETA Jan
Phone app (Expo)
On track
Research digest
RDG
Weekly issue 14 · Fri
No code · research
Ahead
```

### w-11-projects-empty: Projects: empty

- Route: `/projects` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk · Projects · Team · Journeys · Apps & forms · Setup not finished · Settings · Notifications · Ask Ada · Start your first project · Ada

On screen:

```text
Pawsome Studio
Owner · 0 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
Projects
Team
BUSINESS
Journeys
Apps & forms
Setup not finished
Settings
SO
Sam Okafor
Owner
Projects
Projects
Everything your team is building.
New project
No projects yet
Describe what you want in a sentence. Ada picks what it is built with, hires the team and installs the tools.
Start your first project
```

### w-12-project: Project overview

- Route: `/project/PAW` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · New card · Overview · Board · Stack and tools · Where it runs · Open Desk · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Projects
Pawsome Booking
PAW
Pawsome Booking
New card
Overview
Board
Stack and tools
Where it runs
4%
Current phase
Booking
4 cards planned · first one in spec
WORKING NOW
M
Margaret
writes PAW-1
At
Atlas
runs the test copy
NEEDS YOU
3
Open Desk
paw-test.sams-pc.guildwise.run
Pawsome Booking
Your starter app is running. The team builds from here.
Book a slot
Sign in
Next up
PAW-1
Book a slot
PAW-2
Deposit at booking
PAW-3
Text reminder
PAW-4
Salon calendar
```

### w-13-project-board: Project board

- Route: `/project/PAW/board` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · New card · Overview · Board · Stack and tools · Where it runs · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Projects
Pawsome Booking
PAW
Pawsome Booking
New card
Overview
Board
Stack and tools
Where it runs
Spec
4
PAW-1
M
Book a slot
PAW-2
Deposit at booking
Needs you
PAW-3
Text reminder
PAW-4
Salon calendar
Build
0
Nothing here yet
Review
0
Nothing here yet
Test
0
Nothing here yet
Done
0
Nothing here yet
```

### w-14-project-stack: Project: stack and tools

- Route: `/project/PAW/setup` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · New card · Overview · Board · Stack and tools · Where it runs · Ask Ada to change it · Decide · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Projects
Pawsome Booking
PAW
Pawsome Booking
New card
Overview
Board
Stack and tools
Where it runs
Built with
Ask Ada to change it
Next.js web app
Bookings need pages, sign-in, payments and a database. This is the most common way to build that, so your agents make fewer mistakes with it.
Next.js 16 · TypeScript
Postgres (in a container on this computer)
Stripe test mode
Playwright tests
Tools on Sam’s PC
Atlas keeps these up to date
Node.js 22
58 MB
Installed
pnpm
9 MB
Installed
Postgres 17 (container)
160 MB
Installed
Playwright browser
140 MB
Installed
Stripe tool
Waiting for you
Decide
Code
Repository
sam-okafor/pawsome-booking
Access
GitHub sign-in on Sam’s PC. No keys.
Commits as
Sam Okafor
Main branch
Protected. Merges ask you, with a passkey.
Team on this project
Team
M
Margaret
O
Olga
L
Linus
E
Edsger
B
Barbara
```

### w-15-project-env: Project: where it runs

- Route: `/project/PAW/env` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · New card · Overview · Board · Stack and tools · Where it runs · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Projects
Pawsome Booking
PAW
Pawsome Booking
New card
Overview
Board
Stack and tools
Where it runs
Test copies
Ready
One per card, on Sam’s PC. You click through a change before approving it.
Test site
Later
A shared address for people you invite. Not set up yet.
Live site
Later
Atlas offers hosting choices with costs when version 1 is ready.
You do not need to decide hosting today. The team builds and tests on this computer until you say “go live”.
```

### w-16-team: Team

- Route: `/team` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Hire · Add an AI account · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Team
Team
Agents with a role, limits and a log of everything they did.
Hire
G
Ada suggests: nobody else yet
This crew fits Pawsome Booking. I will say when a card waits too long for someone.
AI PLAN CAPACITY
3 of 3 seats busy
6 agents take turns on 3 seats. Add an AI account for more at once.
G
Ada
Chief of staff
Plans the week, routes work, decides what she is allowed to and asks you the rest.
Planning the week
M
Margaret
Business analyst
Turns what you say into cards with clear acceptance checks.
Writing PAW-1
O
Olga
Architect
Chooses how it is built and splits big work into small cards.
Free
L
Linus
Builder
Writes the code for one card at a time.
Waiting for PAW-1
E
Edsger
Reviewer
Reads every change and pushes back.
Free
B
Barbara
Tester
Runs the app for real in a browser before you see it.
Free
At
Atlas
DevOps
Looks after this computer: tools, test copies and releases. Hired automatically.
Running the test copy
```

### w-17-team-empty: Team: you and Ada

- Route: `/team` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk · Projects · Team · Journeys · Apps & forms · Setup not finished · Settings · Notifications · Ask Ada · Hire · Start a project · Ada

On screen:

```text
Pawsome Studio
Owner · 0 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
Projects
Team
BUSINESS
Journeys
Apps & forms
Setup not finished
Settings
SO
Sam Okafor
Owner
Team
Team
Agents with a role, limits and a log of everything they did.
Hire
G
So far it is you and Ada
You do not need to work out who to hire. Start a project and Ada proposes the team it needs, sized to your AI plan.
Start a project
```

### w-18-team-hire: Team: hire sheet

- Route: `/team` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Hire · Hire a tester · Add an AI account · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Team
Team
Agents with a role, limits and a log of everything they did.
Hire
G
Ada suggests: a second tester
Cards waited 3.4 hours for Barbara this week. A junior tester would clear the queue.
Hire a tester
AI PLAN CAPACITY
3 of 3 seats busy
8 agents take turns on 3 seats. Add an AI account for more at once.
G
Ada
Chief of staff
Plans the week, routes work, decides what she is allowed to and asks you the rest.
Planning the week
M
Margaret
Business analyst
Turns what you say into cards with clear acceptance checks.
Waiting on you, SHOP-41
O
Olga
Architect
Chooses how it is built and splits big work into small cards.
Designing FADE-14
Gr
Grace
Senior builder
Takes the harder cards.
Building GWP-212
L
Linus
Builder
Writes the code for one card at a time.
Building SHOP-44
E
Edsger
Reviewer
Reads every change and pushes back.
Reviewing SHOP-38
B
Barbara
Tester
Runs the app for real in a browser before you see it.
Testing SHOP-37
H
Hopper
Writer
Docs, release notes and posts.
Release notes 1.4.3
At
Atlas
DevOps
Looks after this computer: tools, test copies and releases. Hired automatically.
Releasing to the test site
```

### w-19-ada: Ada

- Route: `/ada` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · What is the team doing? · Add a waiting list to the booking site · Can we go live this week? · Speak · Send · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Ada
G
Ada
Chief of staff. Plans, routes work, decides what she may and asks you the rest.
Good afternoon, Sam. 3 decisions are waiting on your Desk. What would you like to do?
What is the team doing?
Add a waiting list to the booking site
Can we go live this week?
```

### w-20-journeys: Journeys (carried from round 1)

- Route: `/journeys` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Describe an app · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Journeys
Journeys
Work that moves between people and agents: a quote, a new client, a support ticket.
Describe an app
This round changes setup, projects and approvals. The journey designer keeps its round 1 design, with the corrections listed in the design notes (list editor B, quote-to-paid as the example).
Quote to paid
12 runs this month · 2 waiting on clients
2 waiting
Support ticket triage
212 runs · agents handle 91%
Healthy
Bug report to release
7 runs · linked to Web shop
Healthy
```

### w-21-apps: Apps and forms (carried from round 1)

- Route: `/apps` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Describe an app · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Apps and forms
Apps and forms
Forms your clients and staff fill in. Each one starts a journey.
Describe an app
The form designer keeps its round 1 design with the corrections listed in the design notes.
Enquiry form
Public link and QR code · 31 answers
Live
Bug report
Team only · 7 answers
Live
Client onboarding
Draft
Draft
```

### w-22-desk-dark: Desk, dark theme

- Route: `/desk/n3` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Allow with passkey · Not now · Ask a question · All 3 · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Desk
Desk
Decisions that are yours. Everything else, the team handles.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
At
Atlas, devops · PAW · now
Let the team use your Stripe test account
Access
Atlas needs a test key so Barbara can try payments without real money. The key is stored on Sam’s PC only. Agents use it but never see it.
G
Ada recommends: approve
It is a test key, so no real money can move. You can take it away again in Settings.
Allow with passkey
Not now
Ask a question
Needs your passkey
Changes your main code, your live site or what the team can reach. Can be decided on: phone or computer, with a passkey.
```

## Settings

Pictures: GW2-boards-4-settings.pdf

### s-01-health: Settings: is everything working?

- Route: `/settings` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Check again · Open Computer · Open AI account · Open Code hosting · Open Tools · Open Phone and watch · Open Approval passkey · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Overview
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Is everything working?
One list of what your team depends on. Each line that is not green has a button that fixes it.
Check again
Computer
Sam’s PC online, private space ready
AI account
Claude signed in, 8% of today used
Code hosting
GitHub connected, checked 2 hours ago
Tools
All tools your projects need are installed
Phone and watch
Phone and watch get approvals
Approval passkey
Created on Sam’s PC
This page replaces the Workstations box in the sidebar and the doctor command.
```

### s-02-health-busy: Settings: health with a problem

- Route: `/settings` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Check again · Open Computer · Fix · Open AI account · Open Code hosting · Open Tools · Open Phone and watch · Open Approval passkey · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Settings
Overview
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Is everything working?
One list of what your team depends on. Each line that is not green has a button that fixes it.
Check again
Computer
Studio Mac and Build PC online
Cloud VPS
Offline for 2 days. 1 project release waits for it.
Fix
AI account
Claude signed in, 62% of today used
Code hosting
GitHub connected, checked 2 hours ago
Tools
All tools your projects need are installed
Phone and watch
Phone and watch get approvals
Approval passkey
Created on Studio Mac
This page replaces the Workstations box in the sidebar and the doctor command.
```

### s-03-computers: Settings: computers

- Route: `/settings/computers` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Add a computer · Safety settings · Pause all work here · Remove · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Computers
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Computers
Where your agents work. Each one has a private space the agents cannot leave.
Add a computer
Sam’s PC
Windows · 2 agents working
Online
Agents’ private space
Healthy
Careful by default
Balanced · 12 settings
Guildwise app
2.0.0, updates itself
Disk used by projects and tools
3.2 GB of 212 GB free
Safety settings
Pause all work here
Remove
```

### s-04-computers-offline: Settings: a computer is offline

- Route: `/settings/computers` (computer, 1360 px wide)
- Data: busy organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 4 · Projects · Team · Journeys · Apps & forms · 1 thing to check · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Add a computer · Safety settings · Pause all work here · Remove · Try to reconnect · Move its work to Studio Mac · Ada · Desk4

On screen:

```text
Northwind Labs
Owner · 4 projects
Ask Ada or search
Ctrl K
New project
Home
Desk
4
Projects
Team
BUSINESS
Journeys
Apps & forms
1 thing to check
Settings
SO
Sam Okafor
Owner
Settings
Computers
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Computers
Where your agents work. Each one has a private space the agents cannot leave.
Add a computer
Studio Mac
macOS · 3 agents working
Online
Agents’ private space
Healthy
Careful by default
Balanced · 12 settings
Guildwise app
2.0.0, updates itself
Disk used by projects and tools
3.2 GB of 212 GB free
Safety settings
Pause all work here
Remove
Build PC
Windows · 1 agent working
Online
Cloud VPS
Linux · last seen 2 days ago
Offline
The server stopped answering on Sunday.
Most often it was restarted and Guildwise did not start again. Web shop’s release to the test site waits for it.
Try to reconnect
Move its work to Studio Mac
```

### s-05-ai: Settings: AI accounts

- Route: `/settings/ai` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Add an AI account · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
AI accounts
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
AI accounts
The plans your agents think with. Sign-ins stay on your computers.
Add an AI account
Claude
sam@pawsome.studio · on Sam’s PC
Signed in
USED TODAY
8% of the plan’s daily allowance · resets 05:00 · 3 agents at once
When the plan runs out
Wait until it resets
Agents pause, you get one note. Nothing is charged.
Switch to my API key
Carry on and pay per use, up to a limit you set.
```

### s-06-code: Settings: code hosting

- Route: `/settings/code` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Change · Disconnect · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Code hosting
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Code hosting
Where your repositories live and how your team reaches them.
GitHub · sam-okafor
Signed in on Sam’s PC with GitHub’s own sign-in tool. Checked 2 hours ago.
Connected
Guildwise keeps to
Only repositories Guildwise creates Change
New repositories
Private, in sam-okafor
Commits appear as
Sam Okafor
Keys
None.
Disconnect
Repositories
sam-okafor/pawsome-booking
Pawsome Booking
```

### s-07-tools: Settings: tools

- Route: `/settings/tools` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Always ask me Each request comes to your Desk and watch. · Decide · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Tools
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Tools
What is installed for your agents, and who may install more. You do not install anything yourself.
When an agent needs a tool
Install from the trusted list, ask me for anything else Recommended
The tools the starter stacks need, about 30, checked and pinned by Guildwise.
Always ask me
Each request comes to your Desk and watch.
Never install
Agents work with what is there and tell you what is missing.
Installed on Sam’s PC
In the agents’ private space, not on your account
Node.js 22
Pawsome Booking
Up to date
pnpm
Pawsome Booking
Up to date
Postgres 17 (container)
Pawsome Booking
Up to date
Playwright browser
Pawsome Booking
Up to date
Install the Stripe tool on Sam’s PC
Waiting for you
Decide
```

### s-08-devices: Settings: phones and watches

- Route: `/settings/devices` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Add a device · Quiet hours · Send a test · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Phones and watches
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Phones and watches
Where decisions reach you, and what each device may decide.
Add a device
Sam’s PC
Passkey · may decide everything
Active
Sam’s phone
Passkey with fingerprint · may decide everything
Active
Sam’s Galaxy Watch
No passkey · routine decisions only
Active
What your wrist may decide
Routine decisions On unless you change it
Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.
Nothing: just tell me
The watch shows what is waiting. You decide on the phone.
Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.
Quiet hours
Hold routine decisions between 22:00 and 07:00. Anything blocking a release still comes through.
Send a test
```

### s-09-org: Settings: organization

- Route: `/settings/org` (computer, 1360 px wide)
- Data: new organization
- Actions: Ask Ada or search Ctrl K · New project · Home · Desk 3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Invite someone · Ada · Desk3

On screen:

```text
Pawsome Studio
Owner · 1 project
Ask Ada or search
Ctrl K
New project
Home
Desk
3
Projects
Team
BUSINESS
Journeys
Apps & forms
Everything is running
Settings
SO
Sam Okafor
Owner
Settings
Organization
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Organization
Name, people and what leaves your computer.
Name
Pawsome Studio
People
Sam Okafor, owner Invite someone
View
Software and business
Stored with Guildwise
Board, cards, decisions and their history. Not your code, sign-ins or keys.
```

## Phone and watch setup

Pictures: GW2-boards-5-phone-and-watch.pdf

Answering from the watch without a native app (proposed, waiting for approval): `docs/investigations/GWP-610-design-only-yes-no-or-a-spoken-answer-from-the-own.md`.

### d-01-pair: Add your phone and watch

- Route: `/start/devices` (computer, 1360 px wide)
- Data: new organization
- Actions: Prototype: I scanned it · Skip for now

On screen:

```text
Guildwise
Decide from your phone and your wrist
The team stops only when a decision is yours. Answer it wherever you are and they carry on.
1. Scan with your phone
Opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications.
Prototype: I scanned it
2. Approve from your watch
Routine decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey.
Skip for now
```

### d-02-pair-watch: Phone connected, pair the watch

- Route: `/start/devices` (computer, 1360 px wide)
- Data: new organization
- Actions: Turn on · Skip for now

On screen:

```text
Guildwise
Decide from your phone and your wrist
The team stops only when a decision is yours. Answer it wherever you are and they carry on.
1. Scan with your phone
Opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications.
Sam’s phone is connected.
2. Approve from your watch
Routine decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey.
Wear OS and Galaxy Watch
Buttons on your wrist, straight from your Android phone. Nothing to install.
Turn on
Apple Watch
Shows each decision. A tap opens it on your iPhone. Buttons on the watch itself come later.
Shows, tap to open
Skip for now
```

### d-03-policy: What your wrist may decide

- Route: `/start/devices` (computer, 1360 px wide)
- Data: new organization
- Actions: Send a test to my wrist · Done

On screen:

```text
Guildwise
Decide from your phone and your wrist
The team stops only when a decision is yours. Answer it wherever you are and they carry on.
1. Scan with your phone
Opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications.
Sam’s phone is connected.
2. Approve from your watch
Routine decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey.
Wear OS and Galaxy Watch
Buttons on your wrist, straight from your Android phone. Nothing to install.
On
Apple Watch
Shows each decision. A tap opens it on your iPhone. Buttons on the watch itself come later.
Shows, tap to open
What your wrist may decide
Routine decisions On unless you change it
Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.
Nothing: just tell me
The watch shows what is waiting. You decide on the phone.
Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.
Send a test to my wrist
Done
```

## Phone

Pictures: GW2-boards-5-phone-and-watch.pdf

### p-01-home: Phone: Home

- Route: `/home` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Open Desk · Open project · All · Ada · Desk 3

On screen:

```text
Home
TUESDAY 15 DECEMBER
Good afternoon, Sam
3
things need you
Is the booking deposit refundable?
Install the Stripe tool on Sam’s…
Let the team use your Stripe tes…
Open Desk
0/4
CARDS DONE
PAWSOME BOOKING
Booking
just started
Open project
AGENTS WORKING
2 of 7
Margaret, Atlas
AI PLAN TODAY
8% used
Claude
COMPUTERS
1 online
Sam’s PC
CARDS DONE THIS WEEK
0
First card is in spec
Projects
All
Pawsome Booking
PAW
Phase 1 · Booking · just started
Starting
Live now
2 working
M
Book a slot
PAW-1 · Margaret writes the spec
Spec
At
Test copy of Pawsome Booking
Atlas keeps it running
Running
Home
Projects
Ada
Desk
3
Team
```

### p-02-desk: Phone: Desk list

- Route: `/desk` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · MIs the booking deposit refundable?Margaret · PAW · now · AtInstall the Stripe tool on Sam’s PCAtlas · PAW · now · Refund until 24 h before · Never refund · Answer in my own words · M Is the booking deposit refundable? Margaret · PAW · now · At Install the Stripe tool on Sam’s PC Atlas · PAW · now · Ada · Desk 3

On screen:

```text
Desk
Desk
Decisions that are yours.
3 waiting
History
M
Is the booking deposit refundable?
Margaret · PAW · now
At
Install the Stripe tool on Sam’s PC
Atlas · PAW · now
At
Let the team use your Stripe test account
Atlas · PAW · now
Home
Projects
Ada
Desk
3
Team
```

### p-03-desk-item: Phone: a decision

- Route: `/desk/n1` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · MIs the booking deposit refundable?Margaret · PAW · now · AtInstall the Stripe tool on Sam’s PCAtlas · PAW · now · Refund until 24 h before · Never refund · Answer in my own words · All 3 · Ada · Desk 3

On screen:

```text
Desk
All 3
M
Margaret, business analyst · PAW · now
Is the booking deposit refundable?
Question
Margaret needs this for PAW-2. Most salons refund up to 24 hours before the appointment.
G
Ada recommends: Refund until 24 h before
It is what most businesses like yours do, and it is easy to change later.
Refund until 24 h before
Never refund
Answer in my own words
Routine
Easy to undo and stays inside the sandbox. Can be decided on: watch, phone or computer.
Home
Projects
Ada
Desk
3
Team
```

### p-04-desk-passkey: Phone: allow with fingerprint

- Route: `/desk/n3` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · History · MIs the booking deposit refundable?Margaret · PAW · now · AtInstall the Stripe tool on Sam’s PCAtlas · PAW · now · Allow with passkey · Not now · Ask a question · All 3 · Ada · Desk 3

On screen:

```text
Desk
All 3
At
Atlas, devops · PAW · now
Let the team use your Stripe test account
Access
Atlas needs a test key so Barbara can try payments without real money. The key is stored on Sam’s PC only. Agents use it but never see it.
G
Ada recommends: approve
It is a test key, so no real money can move. You can take it away again in Settings.
Allow with passkey
Not now
Ask a question
Needs your passkey
Changes your main code, your live site or what the team can reach. Can be decided on: phone or computer, with a passkey.
Home
Projects
Ada
Desk
3
Team
```

### p-05-lock: Phone: lock screen notification

- Route: `/home` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Open Desk · Open project · All · Ada · Desk 3 · Approve · Not now · Prototype: unlock

On screen:

```text
Home
TUESDAY 15 DECEMBER
Good afternoon, Sam
3
things need you
Is the booking deposit refundable?
Install the Stripe tool on Sam’s…
Let the team use your Stripe tes…
Open Desk
0/4
CARDS DONE
PAWSOME BOOKING
Booking
just started
Open project
AGENTS WORKING
2 of 7
Margaret, Atlas
AI PLAN TODAY
8% used
Claude
COMPUTERS
1 online
Sam’s PC
CARDS DONE THIS WEEK
0
First card is in spec
Projects
All
Pawsome Booking
PAW
Phase 1 · Booking · just started
Starting
Live now
2 working
M
Book a slot
PAW-1 · Margaret writes the spec
Spec
At
Test copy of Pawsome Booking
Atlas keeps it running
Running
Home
Projects
Ada
Desk
3
Team
Tuesday 15 December
14:32
Guildwise
now
Atlas: Install the Stripe tool on Sam’s PC
Atlas needs it so Barbara can test payments without real money.
Approve
Not now
Prototype: unlock
```

### p-06-lock-high: Phone: lock screen, needs passkey

- Route: `/home` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk1 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Open Desk · Open project · All · Ada · Desk 1 · Review · Not now · Prototype: unlock

On screen:

```text
Home
TUESDAY 15 DECEMBER
Good afternoon, Sam
1
thing needs you
Let the team use your Stripe tes…
Open Desk
0/4
CARDS DONE
PAWSOME BOOKING
Booking
just started
Open project
AGENTS WORKING
2 of 7
Margaret, Atlas
AI PLAN TODAY
8% used
Claude
COMPUTERS
1 online
Sam’s PC
CARDS DONE THIS WEEK
0
First card is in spec
Projects
All
Pawsome Booking
PAW
Phase 1 · Booking · just started
Starting
Live now
2 working
M
Book a slot
PAW-1 · Margaret writes the spec
Spec
At
Test copy of Pawsome Booking
Atlas keeps it running
Running
Home
Projects
Ada
Desk
1
Team
Tuesday 15 December
14:32
Guildwise
now
Atlas: Let the team use your Stripe test account
Atlas needs a test key so Barbara can try payments without real money.
Review
Not now
Prototype: unlock
```

### p-07-project: Phone: project

- Route: `/project/PAW` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · New card · Overview · Board · Stack and tools · Where it runs · Open Desk · Ada · Desk 3

On screen:

```text
Projects
Pawsome Booking
PAW
Pawsome Booking
New card
Overview
Board
Stack and tools
Where it runs
4%
Current phase
Booking
4 cards planned · first one in spec
WORKING NOW
M
Margaret
writes PAW-1
At
Atlas
runs the test copy
NEEDS YOU
3
Open Desk
paw-test.sams-pc.guildwise.run
Pawsome Booking
Your starter app is running. The team builds from here.
Book a slot
Sign in
Next up
PAW-1
Book a slot
PAW-2
Deposit at booking
PAW-3
Text reminder
PAW-4
Salon calendar
Home
Projects
Ada
Desk
3
Team
```

### p-08-team: Phone: Team

- Route: `/team` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Hire · Add an AI account · Ada · Desk 3

On screen:

```text
Team
Team
Agents with a role, limits and a log of everything they did.
Hire
G
Ada suggests: nobody else yet
This crew fits Pawsome Booking. I will say when a card waits too long for someone.
AI PLAN CAPACITY
3 of 3 seats busy
6 agents take turns on 3 seats. Add an AI account for more at once.
G
Ada
Chief of staff
Plans the week, routes work, decides what she is allowed to and asks you the rest.
Planning the week
M
Margaret
Business analyst
Turns what you say into cards with clear acceptance checks.
Writing PAW-1
O
Olga
Architect
Chooses how it is built and splits big work into small cards.
Free
L
Linus
Builder
Writes the code for one card at a time.
Waiting for PAW-1
E
Edsger
Reviewer
Reads every change and pushes back.
Free
B
Barbara
Tester
Runs the app for real in a browser before you see it.
Free
At
Atlas
DevOps
Looks after this computer: tools, test copies and releases. Hired automatically.
Running the test copy
Home
Projects
Ada
Desk
3
Team
```

### p-09-ada: Phone: Ada

- Route: `/ada` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · What is the team doing? · Add a waiting list to the booking site · Can we go live this week? · Speak · Send · Ada · Desk 3

On screen:

```text
Ada
G
Ada
Chief of staff. Plans, routes work, decides what she may and asks you the rest.
Good afternoon, Sam. 3 decisions are waiting on your Desk. What would you like to do?
What is the team doing?
Add a waiting list to the booking site
Can we go live this week?
Home
Projects
Ada
Desk
3
Team
```

### p-10-new: Phone: new project

- Route: `/new` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Say it · Add a sketch or screenshot · Draft the plan · A website · An online shop · A phone app · A web app · An API · An automation · Research, no code · Office work, no code · Ada · Desk 3

On screen:

```text
Projects
New project
What do you want to build?
One sentence is enough. Ada, your chief of staff, drafts the plan: what it is built with, who works on it and what they need. You check it before anything starts.
Say it
Add a sketch or screenshot
Draft the plan
OR START FROM
A website
An online shop
A phone app
A web app
An API
An automation
Research, no code
Office work, no code
I already have code
Pick a repository. Atlas reads it, works out what it is built with and installs what it needs.
Home
Projects
Ada
Desk
3
Team
```

### p-11-plan: Phone: Ada's plan

- Route: `/new` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Edit · TEAM Product crew: 5 agents and Atlas · Start the project · Ada · Desk 3

On screen:

```text
Projects
New project
G
Here is the plan for Pawsome Booking
“A waiting list for fully booked days.” Edit
BUILT WITH
Next.js web app · Website with accounts, payments and a database
CODE LIVES IN
New private repository, sam-okafor/pawsome-booking
TEAM
Product crew: 5 agents and Atlas
TOOLS TO INSTALL ON SAM’S PC
Node.js, pnpm, Postgres, Playwright · 4 items
WHERE IT RUNS
A test copy on Sam’s PC now. A live site when you are ready.
First cards
PAW-1
Book a slot: service, groomer, time
PAW-2
Deposit at booking
PAW-3
Text reminder the day before
PAW-4
Salon calendar for staff
Margaret writes these out in full and asks you when something is unclear.
Your AI plan
3 agents at once
Fits your Claude plan. No extra AI charge from Guildwise.
Start the project
About 3 minutes. You can keep using this computer.
Home
Projects
Ada
Desk
3
Team
```

### p-12-settings: Phone: health

- Route: `/settings` (phone, 390 px wide)
- Data: new organization
- Actions: Ask Ada or searchCtrl K · New project · Home · Desk3 · Projects · Team · Journeys · Apps & forms · Everything is running · Settings · Notifications · Ask Ada · Overview · Computers · AI accounts · Code hosting · Tools · Phones and watches · Organization · Check again · Open Computer · Open AI account · Open Code hosting · Open Tools · Open Phone and watch · Open Approval passkey · Ada · Desk 3

On screen:

```text
Settings
Overview
Overview
Computers
AI accounts
Code hosting
Tools
Phones and watches
Organization
Is everything working?
One list of what your team depends on. Each line that is not green has a button that fixes it.
Check again
Computer
Sam’s PC online, private space ready
AI account
Claude signed in, 8% of today used
Code hosting
GitHub connected, checked 2 hours ago
Tools
All tools your projects need are installed
Phone and watch
Phone and watch get approvals
Approval passkey
Created on Sam’s PC
This page replaces the Workstations box in the sidebar and the doctor command.
Home
Projects
Ada
Desk
3
Team
```

### p-13-start: Phone: setup hub

- Route: `/start` (phone, 390 px wide)
- Data: new organization

On screen:

```text
Four steps to a working team
About seven minutes. You can stop anywhere and carry on later. Nothing here needs a terminal.
1
Connect this computer
Install one app. It checks and fixes everything it needs.
Start
2
Sign in to your AI
Use the Claude, ChatGPT or Gemini plan you already pay for.
3
Connect your code
Sign in to GitHub once. No keys to make, no settings to find.
4
Start your first project
Say what you want. Ada picks the stack, the team and the tools.
Add your phone and watch
Optional. Approve from your wrist while the team keeps going.
What gets installed, and what stays with you
On your computer
The Guildwise app, a private space the agents work in, and only the tools your projects need.
Stays on your computer
Your code, your AI sign-in, your GitHub access, your passwords and keys.
With Guildwise
These screens, your board and cards, and messages to your phone. No AI runs on our side.
```

## Watch

Pictures: GW2-boards-5-phone-and-watch.pdf

### wt-01-face: Watch: face with complication

- Route: `/home` (watch)
- Data: new organization
- Actions: 3 need you

On screen:

```text
14:32
14:32
TUE 15
3 need you
```

### wt-02-question: Watch: answer a question

- Route: `/home` (watch)
- Data: new organization
- Actions: Refund until 24 h before · Never refund · Not now

On screen:

```text
Guildwise
14:32
Margaret · PAW
Is the booking deposit refundable?
Margaret needs this for PAW-2.
Refund until 24 h before
Never refund
Not now
```

### wt-03-tool: Watch: approve a tool

- Route: `/home` (watch)
- Data: new organization
- Actions: Approve · Not now

On screen:

```text
Guildwise
14:32
Atlas · PAW
Install the Stripe tool on Sam’s PC
Atlas needs it so Barbara can test payments without real money.
Approve
Not now
```

### wt-04-done: Watch: approved, undo

- Route: `/home` (watch)
- Data: new organization
- Actions: Undo · 30 s · Next (2)

On screen:

```text
Guildwise
14:32
Approved
Atlas carries on
Undo · 30 s
Next (2)
```

### wt-05-passkey: Watch: needs the phone

- Route: `/home` (watch)
- Data: new organization
- Actions: Open on phone · Not now

On screen:

```text
Guildwise
14:32
Atlas · PAW
Let the team use your Stripe test account
Atlas needs a test key so Barbara can try payments without real money.
Needs your passkey
Open on phone
Not now
```

### wt-06-clear: Watch: all clear

- Route: `/home` (watch)
- Data: new organization
- Actions: All clear

On screen:

```text
14:32
14:32
TUE 15
All clear
```
