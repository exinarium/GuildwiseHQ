# GWP-254 (2.0 D5): Team and hire: design

Status: design, ready for build once B3 (GWP-241) and D1 (GWP-234) have merged.
Design inputs: GW2-01-SPEC s4 (words) and s5.8, GW2-02-SCREENS w-16, w-17, w-18, p-08, GW2-04-BUILD-CARDS D5, the prototype.

## 1. The question

How do we build the 2.0 Team page (one tile per agent with what it is doing, Ada's suggestion, AI plan capacity) and the reduced hire sheet (role, name, project; model, effort and computer under "more") using only data the server already has, through the existing hire command, without breaking the old Agents page, its hire flows and the E2E specs that use them?

## 2. Findings

- The boards draw: Team header ("Team", "Agents with a role, limits and a log of everything they did.", "Hire"); an Ada panel ("Ada suggests: nobody else yet" or "Ada suggests: a second tester" with "Hire a tester"); a capacity stat ("AI PLAN CAPACITY", "{busy} of {seats} seats busy", "{n} agents take turns on {s} seats. Add an AI account for more at once."); a grid of tiles (face, name, role, does line, activity). w-17 is the empty state "So far it is you and Ada". w-18 is the hire sheet: Role tiles, Name, Works on, a collapsed "Model, effort, computer", a shield callout and "No extra charge. Shares your AI plan.". No board draws loading or failed states.
- The old Team page is `pages/Agents.tsx` (`/agents`, `/hr`). 29 E2E specs drive it and the "Hire agent" form by its labels. Reshaping that page or `HireDialog` would break them.
- Data already on the web: `useHrBoard` (agents, `blockedOn`), `useRunningShifts` (polls every 15 s), `useWorkstations` (polls every 5 s; runtimes carry `usage`, `limitedUntil`, and Claude accounts), `useDesk`, B3's `aiSeatsOf`/`useAiSeats`/`CREW_ROLE_LINES` and crew words. Live refresh is the websocket invalidation of `agents`, `hr`, `workstations`, `desk`, `projects`.
- Ada's suggestions the server already produces: `tester_bottleneck` Desk alerts and `ceo_recommendation` Desk approvals. The stored action class of a recommendation is not in the desk DTO: the one missing field.
- Hire command: `POST /api/agents` (`useHire`). No model/runtime/effort means the role's default model.

## 3. Choices

1. New page `/team` (`pages/Team.tsx`); `/agents`, `HireDialog`, pack hire and crew hire stay unchanged. The Team nav entry and phone tab point to `/team` and stay lit on `/agents` and `/hr`. Each tile name links to `/agents#<id>`; the header links to `/agents` ("Manage the team").
2. New `components/team/HireSheet.tsx` that submits through the same `useHire()` and so the same server command and permission checks.
3. Capacity is derived on the client from data already on the wire, in a pure `teamCapacity` in `@aom/shared` next to `aiSeatsOf`, so other screens reuse it. Nothing is stored and no model is asked.
4. Ada's suggestion comes from open Desk items (`tester_bottleneck`, `ceo_recommendation` with action class `agent.hire`). Server change: expose `data.actionClass` and `data.action` of `ceo_recommendation` items only.
5. Words not drawn go in `components/team/words.ts`, in a second block marked as waiting for the owner.

## 4. Design

- `teamCapacity({ seats, workstations, agents, runningShifts, now })` returns `waiting`, `none`, `unknown`, `limited` (every account the team uses is out; earliest reset or null) or `known` (`busy = min(running shifts, seats)`, `partialUntil` when some accounts are out). Limits count only on the computers and runtimes the team uses; a limit already past is not a limit.
- `activityOf` (pure), first match wins: needs a new computer; computer offline; paused (by Ada); waiting on you (blocked card); working (verb by role, card, elapsed; Ada "Planning the week"; DevOps or no card "Working"); waiting for a claimed card; Free.
- Team page: header, empty state (only Ada and DevOps), Ada panel and capacity panel side by side (stacked below `md`), tiles in one/two/three columns. Order: Ada first, roles in crew order, DevOps last. Loading: skeleton. Failed: error with retry.
- Hire sheet: Role tiles (main roles, others under "More roles"), Name (prefilled suggestion while untouched), Works on (All projects only for Owner and Admin). "Model, effort, computer" is a closed disclosure: Computer (least busy, connected first), Model, Effort. Defaults send no runtime, model or effort. The sandbox warning and acknowledgement sit outside "more". No computer: "Connect this computer". Failure: the server's message, values kept, sheet stays open.
- Phone: `Dialog` is already a bottom sheet below `sm`; tiles stack in one column; touch targets at least 44 px.

## 5. Risks

- E2E: `e2e/video/agents.spec.ts` clicks the Team nav entry and then expects the HR board; after this card it opens `/team`. The tester changes that spec (go to `/agents` or use "Manage the team").
- Capacity is the viewer's own computers (`GET /api/workstations`), so a Member sees their own AI sign-ins.
- The seat table is B3's default table; a later operator table changes only `useAiSeats`.
- Busy seats count running shifts, chat turns included.

## 6. Tests

Web: grid activity lines, order, live switch, empty/loading/failed, Ada cases, capacity states, sheet defaults, "more" values, failure keeps values, no computer, sandbox acknowledgement, Member without "All projects". Shared: `teamCapacity`. Server: the desk DTO test. Browser E2E is not run in the build stage.
