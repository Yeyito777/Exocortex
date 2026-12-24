#!/usr/bin/env bun
/**
 * Seed a private Exocortex config dir with a "busy day" in a Paramount-like
 * conversation (Dec 9 2026, Toronto 07:00-21:45), for before/after screenshots
 * of the owner-chat change (DESIGN.md at the worktree root).
 *
 *   bun build-fixture.ts --worktree WT --config CFG --variant before|after
 *
 * WT is the checkout whose daemon code writes the store (and later serves it);
 * CFG becomes EXOCORTEX_CONFIG_DIR, so data/runtime/secrets/storage are all
 * private: CFG/secrets is an empty directory without the borrowed marker, so
 * no real login is reachable. The daemon for WT/CFG must be stopped. Any
 * existing instance data under CFG is wiped first.
 *
 * before: today's world (every final response narrates what the agent did).
 * after:  the same turns as recorded with the feature: owner turns' final
 *         message has metadata.ownerReply = true, all others false and terser,
 *         and three quiet turns send a message with send_user_message
 *         (sentMessageEntry below is the one place that shape lives).
 *
 * Prints the conversation ids as JSON (ids.json is also written into CFG).
 */
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const worktree = resolve(option("--worktree") ?? "");
const configDir = resolve(option("--config") ?? "");
const variant = option("--variant");
if (!option("--worktree") || !option("--config") || (variant !== "before" && variant !== "after")) {
  console.error("usage: build-fixture.ts --worktree WT --config CFG --variant before|after");
  process.exit(2);
}
const AFTER = variant === "after";
const wtName = basename(worktree);

// ── Private config dir (must exist before the store modules load) ─────────
const instanceData = join(configDir, "data", "instances", wtName);
rmSync(instanceData, { recursive: true, force: true });
for (const dir of ["secrets", "storage", "chrono", join("runtime", wtName)]) mkdirSync(join(configDir, dir), { recursive: true, mode: 0o700 });
if (existsSync(join(configDir, "secrets", ".borrowed-from-main"))) throw new Error("CFG/secrets is borrowed from main; refusing");
writeFileSync(join(configDir, "config.json"), JSON.stringify({
  theme: "whale",
  tui: { hideSensitiveInfo: true },
  defaults: { conversation: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false } },
}, null, 2));
process.env.EXOCORTEX_CONFIG_DIR = configDir;

const conv = await import(join(worktree, "daemon/src/conversations.ts"));

// ── Time and ids ──────────────────────────────────────────────────────────
const MODEL = "claude-opus-5-5";
/** Toronto wall time on Dec 9 2026 (EST, UTC-5). */
const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 9, h + 5, m, s);
const idAt = (ms: number, tag: string) => `${ms}-${tag}`;
const PARAMOUNT = idAt(at(6, 0) - 90 * 86_400_000, "pmount");
const SUB_FLIGHTS = idAt(at(8, 31), "flight");
const SUB_DENTIST = idAt(at(9, 12), "dentst");
const SUB_MOCK = idAt(at(14, 2), "mat137");
const ANYCRAFT = idAt(at(6, 0) - 20 * 86_400_000, "anycft");
const CSCNOTES = idAt(at(6, 0) - 40 * 86_400_000, "cscnts");
const STANDIN = idAt(at(6, 0) - 12 * 86_400_000, "standn");

type Msg = { role: "user" | "assistant" | "system"; content: unknown; metadata: Record<string, unknown> | null };
let toolSeq = 0;
const toolId = () => `toolu_fixture${String(++toolSeq).padStart(4, "0")}`;

// ── The one place the AFTER-only shapes live ───────────────────────────────
type Route = "terminal" | "phone";
const SEND_RESULT: Record<Route, string> = {
  terminal: "Sent. The user is at the terminal.",
  phone: "Sent; the user is away, so it also went to their phone.",
};
/** The transcript entry send_user_message leaves (display-only, system role). */
let chatIds = 0;
function sentMessageEntry(text: string, ms: number, route: Route): Msg {
  return { role: "system", content: text, metadata: { startedAt: ms, endedAt: ms, model: MODEL, tokens: 0, kind: "sent_message", sent: { route, id: chatId() } } };
}
/** Chat ids, as the daemon gives his messages and sent ones: what a reply or reaction names. */
function chatId(): string { return `d${(++chatIds).toString(36).padStart(4, "0")}`; }
/** Where the entry sits in the turn: right after the tool call's result. */
const SENT_ENTRY_AFTER_TOOL_RESULT = true;

// ── Turn builder ──────────────────────────────────────────────────────────
interface Step { thinking?: string; text?: string; tool: string; input: Record<string, unknown>; output: string }
interface Turn {
  at: number;
  /** User-role prompt: typed text, or a notification with its automation. */
  prompt: string;
  automation?: { kind: string; sourceId?: string };
  subagentNotificationId?: string;
  owner: boolean;
  steps: Step[];
  /** BEFORE final response (today: narrates what it did). */
  before: string;
  /** AFTER final response; owner turns reuse `before`. */
  after?: string;
  /** AFTER only: a message sent with send_user_message during the turn. */
  send?: { text: string; route: Route };
  /** Minutes the turn ran. */
  minutes?: number;
}

const throughput = (n: number) => ({ provider: "anthropic", model: MODEL, rates: Array.from({ length: n }, (_, i) => 88 + ((i * 37 + n * 11) % 60)) });
/** Turn length: `minutes` when given, else 40-150 s varied by start time. */
const turnMs = (turn: Turn) => Math.round(turn.minutes !== undefined ? turn.minutes * 60_000 + ((turn.at / 60_000) % 50) * 1000 : 40_000 + (Math.floor(turn.at / 60_000) * 7919 % 110) * 1000);

function turnMessages(turn: Turn): Msg[] {
  const out: Msg[] = [];
  const start = turn.at;
  const end = start + turnMs(turn);
  const userMeta: Record<string, unknown> = { startedAt: start, endedAt: start, model: MODEL, tokens: 0 };
  if (turn.automation) {
    userMeta.automation = turn.automation;
    userMeta.queueEntryId = `fixture-${start}`;
  }
  if (turn.subagentNotificationId) userMeta.subagentNotificationId = turn.subagentNotificationId;
  if (turn.owner) userMeta.messageId = chatId();
  out.push({ role: "user", content: turn.prompt, metadata: userMeta });

  const steps = [...turn.steps];
  if (AFTER && turn.send) steps.push({ tool: "send_user_message", input: { message: turn.send.text }, output: SEND_RESULT[turn.send.route] });
  const span = end - start;
  steps.forEach((step, i) => {
    const stepEnd = start + Math.round(span * (i + 1) / (steps.length + 1));
    const id = toolId();
    const blocks: unknown[] = [];
    if (step.thinking) blocks.push({ type: "thinking", thinking: step.thinking, signature: "fixture" });
    if (step.text) blocks.push({ type: "text", text: step.text });
    blocks.push({ type: "tool_use", id, name: step.tool, input: step.input });
    out.push({ role: "assistant", content: blocks, metadata: { startedAt: start, endedAt: stepEnd, workTimerStartedAt: start, model: MODEL, tokens: 120 + 40 * i, generationThroughput: throughput(i + 1) } });
    out.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: step.output, is_error: false }], metadata: null });
    if (step.tool === "send_user_message" && turn.send && SENT_ENTRY_AFTER_TOOL_RESULT) {
      out.push(sentMessageEntry(turn.send.text, stepEnd, turn.send.route));
    }
  });
  const finalText = AFTER && !turn.owner ? (turn.after ?? turn.before) : turn.before;
  const finalMeta: Record<string, unknown> = { startedAt: start, endedAt: end, workTimerStartedAt: start, model: MODEL, tokens: 380 + 60 * steps.length, generationThroughput: throughput(steps.length + 1) };
  if (AFTER) finalMeta.ownerReply = turn.owner;
  out.push({ role: "assistant", content: [{ type: "text", text: finalText }], metadata: finalMeta });
  return out;
}

// ── Prompts ───────────────────────────────────────────────────────────────
const GMAIL_ACTION = "\n\nAction: New Gmail (personal) that passed the mail filter. Read it with `gmail -a personal show ID`, handle it per ~/Workspace/exocortex/config/storage/exo/life-admin.md (bills, receipts, bookings, account security) and stay quiet unless it needs him.";
const UTMAIL_ACTION = "\n\nAction: New UofT mail (UTmail) that passed the mail filter (Summary line above). Read it with /home/yeyito/Workspace/exocortex/helper-tools/utmail/utmail show ID, handle it per ~/Documents/UofT/reminders/COORDINATOR_POLICY.md (course announcements, room/time changes, Registrar/Vic/residence, awards/UHIP).";
const gmail = (from: string, subject: string, preview: string, msg: string) =>
  `[notification] Gmail/personal · new mail\nInbox · unread [thread:${msg}]\n→ ${from}: ${subject}\n${preview}\n[msg:${msg}]${GMAIL_ACTION}`;
const utmail = (from: string, subject: string, preview: string, msg: string) =>
  `[notification] Utmail · message\nInbox · Focused · unread [thread:AAQk${msg}]\n→ ${from}: ${subject}\n${preview}\n[msg:AAkA${msg}]${UTMAIL_ACTION}`;
const chrono = (id: string, body: string) => `[chrono wake: chrono:${id}]\n${body}`;
const hardWake = (id: string, task: string, due: number, body: string, output: string) =>
  `[chrono hard wake: chrono:${id}]\nScheduled command failed or reported an escalation condition.\nTask: ${task}\nDue: ${new Date(due).toISOString()}\n${body}\n\nCommand output:\n${output}`;
const subDone = (id: string, task: string, result: string) =>
  `[notification] Subagent completed: exo:${id}\nTask: ${task}\nWoken by: its own finish\n\nResult:\n${result}`;
const bash = (command: string, description: string, output: string, extra: Partial<Step> = {}): Step =>
  ({ tool: "Bash", input: { command, description }, output, ...extra });

// ── The day ───────────────────────────────────────────────────────────────
const turns: Turn[] = [
  {
    at: at(7, 0), owner: false, minutes: 4,
    automation: { kind: "chrono_wake", sourceId: "chrono:182d1e3c-d14a-409d-ab8f-9e7e5fd1bd61" },
    prompt: chrono("182d1e3c-d14a-409d-ab8f-9e7e5fd1bd61", "Run the MORNING pass from /home/yeyito/Documents/UofT/reminders/COORDINATOR_POLICY.md. Read that maintained policy first and honor newer owner instructions. Current owner context + calendar/day plan, official mail, active course homework/deadline/room checks. Send at most one useful chronological Paramount DM if actionable (school first). No assessment work."),
    steps: [
      bash("cal agenda --date 2026-12-09 --json | jq -r '.[] | \"\\(.start) \\(.title) \\(.location // \"\")\"'", "Today's calendar",
        "10:00 MAT137 tutorial BA 1130\n13:00 CSC110 lecture MS 2158\n23:59 ECO101 PS8 due (deadline)", { thinking: "Morning pass. Calendar first, then official mail since yesterday's evening delta, then deadlines in the next 48h." }),
      bash("~/Workspace/exocortex/helper-tools/utmail/utmail list --since 2026-12-08T21:45 --focused", "Official mail since the evening pass", "(no new focused mail)"),
      bash("echo \"- 07:03 Morning pass: MAT137 tut 10:00, CSC110 13:00, ECO101 PS8 due 23:59; no new official mail.\" >> ~/Documents/UofT/daily-checks/2026-12-09.md", "Log the morning pass", ""),
    ],
    before: "Morning pass done. Today: **MAT137 tutorial** 10:00 in BA 1130, **CSC110 lecture** 1pm, and **ECO101 PS8** is due at 11:59pm. No new official mail since last night. Logged to today's daily check.",
    after: "Morning pass logged: 3 items today (PS8 due 23:59); no new official mail. Sent the day plan.",
    send: { route: "phone", text: "Morning. Today: MAT137 tutorial 10am (BA 1130), CSC110 lecture 1pm, and **ECO101 PS8 due 11:59pm**." },
  },
  {
    at: at(7, 42), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-gmail-personal" },
    prompt: gmail("Substack <no-reply@substack.com>", "The Diff: Weekly roundup", "This week: compute prices, the new Fed chair and why every bank wants a stablecoin. Plus three links worth your time…", "19af0c2e81d7a301"),
    steps: [bash("gmail -a personal archive 19af0c2e81d7a301 19af0c11f0b2e9c4", "Archive two newsletters", "Archived 2 messages.", { thinking: "Two newsletters (Substack, Medium digest). Nothing actionable." })],
    before: "Archived 2 newsletters (Substack, Medium digest). Nothing needs you.",
    after: "Archived 2 newsletters.",
  },
  {
    at: at(8, 15), owner: true, minutes: 3,
    prompt: "what's my day look like? i'm thinking of skipping the 10am tutorial to finish PS8",
    steps: [bash("cal agenda --date 2026-12-09 --json | jq -r '.[] | .title'", "Today's calendar", "MAT137 tutorial\nCSC110 lecture\nECO101 PS8 due", { thinking: "He wants a day overview and is weighing skipping the MAT137 tutorial. Tutorial participation: check the grading map; MAT137 tutorials carry no attendance mark." }),
      bash("grep -n 'MAT137' ~/Documents/UofT/grading-map.md | head -5", "MAT137 tutorial weight", "14: MAT137 tutorials: no attendance or participation mark (syllabus §4)")],
    before: "Here's today:\n\n- **10:00** MAT137 tutorial (BA 1130). It carries no attendance mark, so skipping costs nothing but the practice.\n- **13:00** CSC110 lecture (MS 2158).\n- **23:59** ECO101 PS8 due.\n\nSkipping the tutorial for PS8 is reasonable. I'll leave the event on your calendar but won't remind you about it.",
  },
  {
    at: at(8, 31), owner: false,
    automation: { kind: "subagent_completion", sourceId: SUB_FLIGHTS }, subagentNotificationId: `${SUB_FLIGHTS}:1`,
    prompt: subDone(SUB_FLIGHTS, "Winter break flights YYZ→PTY", "Cheapest options for Dec 19, nothing booked:\n\n- Copa CM 471, 14:05 direct, $612 CAD (carry-on only), $668 with a bag.\n- Air Canada AC 1898 via YUL, 06:15, $589 CAD, 9h 40m.\n\nCopa direct is the better trip for $23 more with a bag. Needs his OK before booking."),
    steps: [bash("cat ~/Documents/finances/travel/2026-winter.md | tail -5", "Check travel budget", "Budget: $800 CAD return leg covered by parents (Dec 4 WhatsApp)", { thinking: "Flights are a booking that needs his OK (card use). Ask him; don't book." })],
    before: "Flight options for Dec 19 are in. **Copa CM 471** direct at 2:05pm is $668 CAD with a bag; Air Canada via Montreal is $589 but leaves at 6:15am and takes almost 10 hours. Want me to book the Copa flight?",
    after: "Flights: Copa direct $668 w/ bag vs AC via YUL $589. Asked him to choose.",
    send: { route: "terminal", text: "Flights home Dec 19: **Copa direct 2:05pm, $668** with a bag, or Air Canada via Montreal at 6:15am, $589, ~10h. Want me to book the Copa one?" },
  },
  {
    at: at(9, 3), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-utmail" },
    prompt: utmail("MAT137Y1 Y LEC0201 <notifications@instructure.com>", "Tutorial room change today: TUT0304", "Hi all, today's TUT0304 tutorial moves from BA 1130 to BA 1170 because of a projector fault. Same time…", "LwAAAAAAHYQDEapmEc2byACqAC9a01"),
    steps: [bash("cal event update 'MAT137 tutorial' --date 2026-12-09 --location 'BA 1170'", "Move the tutorial room", "Updated 1 event.", { thinking: "Room change for a tutorial he said he'd skip. Update the calendar, no need to tell him." })],
    before: "MAT137 tutorial moved to **BA 1170** today (same time). I updated the calendar event; you said you're skipping it, so no reminder.",
    after: "Tutorial room → BA 1170 on calendar; he's skipping it, no message.",
  },
  {
    at: at(10, 20), owner: false,
    automation: { kind: "chrono_hard_wake", sourceId: "chrono:b2e586e9-3306-4557-813d-04f8cbe78151" },
    prompt: hardWake("b2e586e9-3306-4557-813d-04f8cbe78151", "Parcels: tracking watch", at(10, 20), "Parcel tracking changed (output below). DM him for out for delivery, missed attempt, exception, held for pickup, delivered.", "Shipment updates:\nAnker USB-C hub (Amazon 702-4418827) [TBA318842210000] now: Out for delivery"),
    steps: [bash("jq '.[] | select(.tracking==\"TBA318842210000\") | .deliverTo' ~/Workspace/exocortex/config/storage/exo/watches/shipments.json", "Delivery address", "\"Burwash B4104-B (Vic Mailroom note)\"")],
    before: "Your **Anker USB-C hub** is out for delivery today. It goes to the Vic Mailroom (Room 011, 91 Charles St W, Mon–Fri 9–4).",
    after: "Hub out for delivery → Vic Mailroom. Tracking only, no message.",
  },
  {
    at: at(11, 5), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-gmail-personal" },
    prompt: gmail("TD Canada Trust <estatements@td.com>", "Your November eStatement is ready", "Your TD Student Chequing Account statement for the period ending November 30, 2026 is now available in EasyWeb…", "19af0d4a22e0f7b1"),
    steps: [bash("td-statement fetch --month 2026-11 --out ~/Documents/finances/td/2026-11.pdf && td-statement summary 2026-11", "File the statement", "Saved. Closing balance $1,284.12; 41 transactions; no fees.", { thinking: "Monthly statement: file it and glance for anything odd." })],
    before: "Filed your November TD statement in ~/Documents/finances/td. Closing balance $1,284.12, no fees, nothing unusual.",
    after: "TD Nov statement filed; nothing unusual.",
  },
  {
    at: at(11, 48), owner: false,
    automation: { kind: "subagent_completion", sourceId: SUB_DENTIST }, subagentNotificationId: `${SUB_DENTIST}:1`,
    prompt: subDone(SUB_DENTIST, "Book a dental cleaning before the break", "Booked a cleaning at Bloor West Dental for Thu Dec 17, 10:30am (UHIP doesn't cover it; Student Care plan covers 80%). Confirmation #BW-22817 in Gmail; event added to his calendar."),
    steps: [bash("cal agenda --date 2026-12-17 --json | jq -r '.[].title'", "Check Dec 17", "Dental cleaning — Bloor West Dental\nCSC110 final exam (deadline)", { thinking: "Dec 17 also has... wait, the CSC110 exam is Dec 16. Check conflicts." })],
    before: "Booked your dental cleaning: **Thu Dec 17, 10:30am** at Bloor West Dental. It's on your calendar; your student plan covers 80%.",
    after: "Dentist booked Dec 17 10:30, calendar updated.",
  },
  {
    at: at(12, 30), owner: true, minutes: 3,
    automation: { kind: "external_notification", sourceId: "55ebea02-discord-paramount" },
    prompt: "[notification] Discord/paramount · DM\nDirect message [ch:1031060518775038003]\n\n→ Yeyito <@310543961825738754> [owner]:\ncan you move my gym session tomorrow to 6pm? and remind me to bring the HDMI cable to the CSC lab\n[msg:1580201933418823711]\n\nAction: Discord notification for `paramount` (Route line says whether it's Yeyito). Yeyito has full owner authority; when he messages on Discord, answer on Discord.",
    steps: [
      bash("cal event update 'Gym' --date 2026-12-10 --start 18:00 --end 19:30", "Move gym to 6pm", "Updated 1 event.", { thinking: "Two asks: move the gym block and a reminder for the HDMI cable before the CSC lab (Thu 9:00)." }),
      { tool: "chrono", input: { action: "wake", at: "2026-12-10T08:30:00-05:00", message: "Remind Yeyito on Discord: bring the HDMI cable to the CSC lab.", title: "HDMI cable reminder" }, output: "Scheduled chrono:5c1e0f2a for 2026-12-10T13:30:00Z." },
      bash("discord -a paramount send 1031060518775038003 'Done: gym moved to 6–7:30pm tomorrow, and I’ll remind you about the HDMI cable at 8:30am.'", "Reply on Discord", "Sent."),
    ],
    before: "Done on Discord: gym moved to **6–7:30pm tomorrow**, and a reminder about the HDMI cable is set for 8:30am.",
  },
  {
    at: at(13, 10), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-gmail-personal" },
    prompt: gmail("GitHub <noreply@github.com>", "[Yeyito777/cube] Dependabot alert: esbuild", "A low severity vulnerability was found in esbuild <0.25.0 (dev dependency of tools/preview)…", "19af0e9b3c41d220"),
    steps: [bash("gh api repos/Yeyito777/cube/dependabot/alerts --jq '.[] | select(.state==\"open\") | .security_advisory.severity'", "Check open alerts", "low", { thinking: "Dev dependency, low severity. Note it; no action needed." })],
    before: "GitHub flagged a low-severity esbuild alert on cube (dev dependency only). Nothing needs you; I'll bump it next time I touch cube.",
    after: "cube: low-sev dev-dependency alert, deferred.",
  },
  {
    at: at(14, 40), owner: false,
    automation: { kind: "exo_send", sourceId: ANYCRAFT },
    prompt: "AnyCraft desert fixes round is merged and pushed (songbirds, far water seam, sounds reel). Main is 79f1c02; nothing needs the owner until he plays it tonight.",
    steps: [bash("echo \"- 14:41 AnyCraft desert fixes merged (79f1c02)\" >> ~/Workspace/exocortex/config/storage/exo/README.md", "Note the merge", "")],
    before: "AnyCraft's desert fixes round is merged (songbirds, far water, sounds reel). Nothing for you until you play it.",
    after: "Noted AnyCraft merge 79f1c02.",
  },
  {
    at: at(15, 30), owner: true, minutes: 2,
    prompt: "can you move my CSC110 office hours visit from thursday to friday 2pm",
    steps: [bash("cal event update 'CSC110 office hours' --date 2026-12-10 --move-to 2026-12-11 --start 14:00", "Move office hours to Friday", "Updated 1 event (Fri Dec 11 14:00–15:00, BA 4290).", { thinking: "Office hours visit: move it. Friday 2pm OH exist per the course page (BA 4290)." })],
    before: "Moved: CSC110 office hours visit is now **Friday Dec 11, 2–3pm** in BA 4290.",
  },
  {
    at: at(16, 5), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-utmail" },
    prompt: utmail("CSC110Y1 <notifications@instructure.com>", "Final exam room assignments posted", "The final exam rooms are now posted on Quercus. Check by last name: A–L in EX 100, M–Z in EX 200. Dec 16, 9:00am…", "LwAAAAAAHYQDEapmEc2byACqAC9a07"),
    steps: [bash("cal event update 'CSC110 final exam' --date 2026-12-16 --location 'EX 100' --alert 2d", "Exam room on the calendar", "Updated 1 event.", { thinking: "Linero → L → EX 100. Calendar with a 2-day alert; the evening-before logistics note comes from the deadline watcher." })],
    before: "CSC110 final exam room is posted: **EX 100**, Dec 16 at 9am. It's on your calendar with a 2-day reminder.",
    after: "CSC110 exam room EX 100 on calendar (2-day alert).",
  },
  {
    at: at(17, 20), owner: false,
    automation: { kind: "subagent_completion", sourceId: SUB_MOCK }, subagentNotificationId: `${SUB_MOCK}:1`,
    prompt: subDone(SUB_MOCK, "MAT137 week 13 skim mock", "Week 13 skim mock is ready at ~/Documents/UofT/MAT137/mocks/week13.md: 12 short questions on Taylor polynomials and error bounds, answers folded at the end."),
    steps: [bash("wc -l ~/Documents/UofT/MAT137/mocks/week13.md", "Check the mock file", "86 /home/yeyito/Documents/UofT/MAT137/mocks/week13.md")],
    before: "Your MAT137 week 13 skim mock is ready (12 questions on Taylor polynomials) in ~/Documents/UofT/MAT137/mocks/week13.md.",
    after: "MAT137 wk13 mock filed.",
  },
  {
    at: at(19, 30), owner: false,
    automation: { kind: "external_notification", sourceId: "9b0065c9-gmail-personal" },
    prompt: gmail("Meraki UofT <calendar@luma-mail.com>", "Winter Build Night — Jan 8", "You're invited: Winter Build Night at the Myhal Centre, Thursday January 8, 6–9pm. Food provided…", "19af1102be7d4c18"),
    steps: [bash("luma register winter-build-night --as personal", "Register for the Meraki event", "Registered. Ticket sent to Gmail.", { thinking: "Standing rule: register him for every Meraki event." }),
      bash("cal event create --title 'Meraki Winter Build Night' --date 2027-01-08 --start 18:00 --end 21:00 --location 'Myhal Centre'", "Add it to the calendar", "Created 1 event.")],
    before: "Registered you for Meraki's **Winter Build Night** (Thu Jan 8, 6–9pm, Myhal). It's on your calendar.",
    after: "Meraki Jan 8 registered + calendar.",
  },
  {
    at: at(20, 0), owner: false,
    automation: { kind: "chrono_hard_wake", sourceId: "chrono:6b933c69-01f5-4f72-b8d8-d8341603e441" },
    prompt: hardWake("6b933c69-01f5-4f72-b8d8-d8341603e441", "Deadline watcher", at(20, 0), "For each deadline listed: check its real status. If it's already submitted, mark the calendar deadline complete and stay silent. If it's genuinely open, send Yeyito ONE short message with the time and a link.", "Open calendar deadlines reaching their alert window:\nECO101 PS8 — due 2026-12-09 23:59 (Crowdmark)"),
    steps: [bash("crowdmark status eco101 ps8", "Check PS8 on Crowdmark", "ECO101 PS8: not submitted (0 of 6 pages uploaded)", { thinking: "PS8 still open with four hours left. One short message." })],
    before: "ECO101 PS8 is still open on Crowdmark, due **11:59pm** tonight: https://app.crowdmark.com/score/eco101-ps8",
    after: "PS8 still open at 20:00; reminded him.",
    send: { route: "terminal", text: "ECO101 PS8 is still open, due **11:59pm**: https://app.crowdmark.com/score/eco101-ps8" },
  },
  {
    at: at(21, 10), owner: true, minutes: 2,
    prompt: "submitted PS8. anything else today?",
    steps: [bash("crowdmark status eco101 ps8 && cal event complete 'ECO101 PS8 due' --date 2026-12-09", "Confirm and close the deadline", "ECO101 PS8: submitted 21:06 (6 of 6 pages)\nCompleted 1 event.", { thinking: "Confirm the submission, close the deadline, then tomorrow's changes." })],
    before: "Confirmed, PS8 went in at 9:06pm. Nothing else today.\n\nTomorrow: HDMI cable reminder at 8:30am, gym at **6pm** (moved). Office hours are now Friday 2pm, and I still need your call on the **Copa flight**.",
  },
  {
    at: at(21, 45), owner: false,
    automation: { kind: "chrono_wake", sourceId: "chrono:4a0738d0-79ba-419d-b073-b8557066534f" },
    prompt: chrono("4a0738d0-79ba-419d-b073-b8557066534f", "Run the EVENING DELTA pass from /home/yeyito/Documents/UofT/reminders/COORDINATOR_POLICY.md. Compare the morning log with subsequent owner messages, fresh relevant UTmail/Gmail/course changes, tomorrow's calendar and next-48-hour deadlines. Send at most one concise Paramount DM only for a meaningful change; otherwise stay silent."),
    steps: [bash("tail -12 ~/Documents/UofT/daily-checks/2026-12-09.md", "Today's log", "- 07:03 Morning pass…\n- 20:01 PS8 reminder\n- 21:11 PS8 submitted (owner)", { thinking: "Everything today was covered and he's caught up. Stay silent." }),
      bash("echo \"- 21:46 Evening delta: nothing new since 21:10; flights still awaiting his call.\" >> ~/Documents/UofT/daily-checks/2026-12-09.md", "Log the evening pass", "")],
    before: "Evening pass: nothing new since you checked in at 9:10. Still waiting on your call on the Copa flight.",
    after: "Evening delta logged; nothing new. Flights still pending his call.",
  },
];

// A quiet late evening, well over a screen in the Messages view: in Chat the
// newest history page is all quiet work, so the view must page older turns in.
const QUIET_TAIL: Array<[string, string, string, string]> = [
  ["mail", "Medium Daily Digest <noreply@medium.com>", "Archived the Medium digest.", "Archived Medium digest."],
  ["wake", "Hourly: check the cal daemon and today's daily-check log are healthy.", "Calendar daemon and the daily log are healthy.", "cal + log healthy."],
  ["mail", "Uber Eats <uber@uber.com>", "Filed the Uber Eats receipt ($23.40) under food.", "Uber Eats receipt filed."],
  ["mail", "Spotify <no-reply@spotify.com>", "Archived a Spotify promo.", "Archived Spotify promo."],
  ["wake", "Parcels: confirm tomorrow's pickups are still on the watch list.", "The USB-C hub is still on the watch; nothing changed.", "Parcel watch unchanged."],
  ["mail", "LinkedIn <messages-noreply@linkedin.com>", "Archived 3 LinkedIn notifications.", "Archived 3 LinkedIn."],
  ["mail", "Quercus <notifications@instructure.com>", "Quercus digest: no new announcements in your courses.", "Quercus digest: nothing new."],
  ["wake", "Backup check: confirm tonight's ~/Documents snapshot reached S3.", "Tonight's ~/Documents snapshot reached S3 (2.1 GB).", "Backup OK (2.1 GB)."],
  ["mail", "GitHub <noreply@github.com>", "GitHub: CI passed on Yeyito777/cube main; nothing to do.", "cube CI green."],
  ["mail", "Amazon.ca <shipment-tracking@amazon.ca>", "Amazon says the hub is out for delivery tomorrow too; tracking already covers it.", "Amazon dup notice; covered."],
  ["wake", "Hourly: check the cal daemon and today's daily-check log are healthy.", "Calendar daemon and the daily log are healthy.", "cal + log healthy."],
  ["mail", "Substack <no-reply@substack.com>", "Archived 2 Substack posts.", "Archived 2 Substack."],
  ["mail", "TTC <noreply@ttc.ca>", "TTC service notice for Line 1 this weekend; you're not travelling then.", "TTC weekend notice; n/a."],
  ["wake", "Usage check: Claude limits for tomorrow's planned work.", "Usage is at 41% of the week; tomorrow's plan fits.", "Usage 41%; fine."],
  ["mail", "Medium Daily Digest <noreply@medium.com>", "Archived another Medium digest.", "Archived Medium digest."],
  ["mail", "Discord <noreply@discord.com>", "Discord login from your Mac (known device); nothing to do.", "Discord login: known device."],
  ["wake", "Nightly: compact today's daily-check log into the weekly summary.", "Compacted today's log into the weekly summary.", "Weekly summary updated."],
  ["mail", "Google <no-reply@accounts.google.com>", "Google security alert: an app password was used by the gmail tool; expected.", "Google alert: expected (gmail tool)."],
  ["wake", "Hourly: check the cal daemon and today's daily-check log are healthy.", "Calendar daemon and the daily log are healthy.", "cal + log healthy."],
  ["mail", "Spotify <no-reply@spotify.com>", "Archived a Spotify promo.", "Archived Spotify promo."],
];
const QUIET_SUBJECTS: Record<string, string> = {
  "Medium Daily Digest": "Today's highlights", "Uber Eats": "Your Wednesday evening order with Uber Eats",
  "Spotify": "Your holiday playlist is here", "LinkedIn": "You appeared in 9 searches this week",
  "Quercus": "Recent Canvas notifications", "GitHub": "[Yeyito777/cube] Run passed: CI - main",
  "Amazon.ca": "Out for delivery: Anker USB-C hub", "Substack": "New posts from The Diff and Stratechery",
  "TTC": "Line 1 weekend closure: Dec 12-13", "Discord": "New login to Discord from macOS",
  "Google": "Security alert: app password used",
};
// --quiet-tail N (default 20) repeats the list to N quiet turns, spread from 21:52 to just before midnight.
const quietTail = Number(option("--quiet-tail") ?? QUIET_TAIL.length);
const quietStep = Math.floor((at(23, 59) - at(21, 52)) / Math.max(quietTail, 1) / 1000) * 1000;
Array.from({ length: quietTail }, (_, i) => QUIET_TAIL[i % QUIET_TAIL.length]!).forEach(([kind, source, before, after], i) => {
  const when = at(21, 52) + i * quietStep;
  const msg = `19af2${String(i).padStart(3, "0")}c0ffee${i}`;
  turns.push(kind === "mail"
    ? { at: when, owner: false, automation: { kind: "external_notification", sourceId: "9b0065c9-gmail-personal" },
        prompt: gmail(source, QUIET_SUBJECTS[source.split(" <")[0]!] ?? "Notification", "…", msg),
        steps: [bash(`gmail -a personal show ${msg} | head -20`, "Read the mail", "(mail body)")], before, after }
    : { at: when, owner: false, automation: { kind: "chrono_wake", sourceId: `chrono:quiet${i}` },
        prompt: chrono(`quiet${i}`, source), steps: [bash("true", "Check", "")], before, after });
});

// The day before (Dec 8), so the chat view has more history above today than
// a screen: owner exchanges with quiet work between them.
const prior: Turn[] = [];
const PRIOR_OWNER: Array<[number, number, string, string]> = [
  [9, 40, "did the CD arrive?", "Yes, the Flavor Foley CD was delivered to the Vic Mailroom at 11:03am yesterday. Pick it up Mon–Fri 9–4 (Room 011)."],
  [12, 5, "what's due this week", "This week:\n\n- **Wed Dec 9** ECO101 PS8, 11:59pm (Crowdmark)\n- **Fri Dec 11** CSC110 final review quiz, optional\n- **Wed Dec 16** CSC110 final exam, 9am\n\nNothing else is open."],
  [16, 30, "book me a haircut before I fly home", "Booked: **Sat Dec 12, 1:30pm** at Bloor Barbers (Spadina). It's on your calendar; $35, pay there."],
  [19, 15, "remind me to call mom on sunday", "Set: Sunday Dec 13 at 11am, a Discord reminder to call your mom."],
  [22, 40, "ok going to sleep, anything for tomorrow morning?", "Tomorrow: MAT137 tutorial at 10am, CSC110 at 1pm, and **ECO101 PS8 due 11:59pm**. Nothing you need to do before 10."],
];
const PRIOR_QUIET: Array<[number, number, string]> = [
  [8, 0, "Morning pass logged; no new official mail."], [10, 12, "Archived 2 newsletters."], [11, 30, "Parcel: CD delivered, watch closed."],
  [13, 45, "cal + log healthy."], [15, 2, "Filed Presto reload receipt."], [17, 20, "Quercus digest: nothing new."],
  [18, 40, "Backup OK (2.0 GB)."], [20, 55, "Archived Medium digest."], [21, 45, "Evening delta logged; PS8 tomorrow."],
];
for (const [h, m, prompt, reply] of PRIOR_OWNER) prior.push({ at: at(h, m) - 86_400_000, owner: true, minutes: 1, prompt, steps: [bash("cal agenda --json | head", "Check the calendar", "(agenda)")], before: reply });
for (const [h, m, line] of PRIOR_QUIET) prior.push({ at: at(h, m) - 86_400_000, owner: false, automation: { kind: "chrono_wake", sourceId: `chrono:prior${h}` },
  prompt: chrono(`prior${h}${m}`, "Scheduled pass (see COORDINATOR_POLICY.md)."), steps: [bash("true", "Check", "")], before: line });
prior.sort((a, b) => a.at - b.at);
if (!args.includes("--no-prior-day")) turns.unshift(...prior);

// ── Write the store ───────────────────────────────────────────────────────
conv.loadFromDisk();
const make = (id: string, title: string, created: number) => {
  const c = conv.create(id, "anthropic", MODEL, title, "high", false, null);
  c.createdAt = created;
  c.updatedAt = created;
  conv.markDirty(id);
  conv.flush(id);
  return c;
};

// Other top-level conversations first (older activity), then Paramount.
for (const [id, title, last] of [
  [STANDIN, "PMV5 stand-in", at(6, 10)],
  [CSCNOTES, "CSC110 exam review plan", at(5, 30) - 86_400_000],
  [ANYCRAFT, "AnyCraft desert fixes", at(14, 39)],
] as const) {
  make(id, title, last - 3600_000);
  conv.appendMessages(id, [
    { role: "user", content: `(${title}) status?`, metadata: { startedAt: last - 600_000, endedAt: last - 600_000, model: MODEL, tokens: 0 } },
    { role: "assistant", content: [{ type: "text", text: `${title}: on track.` }], metadata: { startedAt: last - 600_000, endedAt: last, model: MODEL, tokens: 64, ...(AFTER ? { ownerReply: true } : {}) } },
  ], { updatedAt: last });
}

make(PARAMOUNT, "Paramount", at(6, 0) - 90 * 86_400_000);
conv.pin(PARAMOUNT, true);
for (const turn of turns) conv.appendMessages(PARAMOUNT, turnMessages(turn), { updatedAt: turn.at + turnMs(turn) });

// Subagents: a task and a report each, parented to Paramount.
for (const [id, task, report, started, done] of [
  [SUB_FLIGHTS, "Winter break flights YYZ→PTY: find the cheapest sensible options for Dec 19, don't book.", "Copa CM 471 direct $668 with a bag; AC via YUL $589. Nothing booked.", at(8, 2), at(8, 31)],
  [SUB_DENTIST, "Book a dental cleaning before the break (any weekday morning, near campus).", "Booked Bloor West Dental Thu Dec 17 10:30; calendar updated.", at(9, 12), at(11, 48)],
  [SUB_MOCK, "MAT137 week 13 skim mock (self-check, not graded work).", "Week 13 mock ready at ~/Documents/UofT/MAT137/mocks/week13.md.", at(14, 2), at(17, 20)],
] as const) {
  make(id, task.split(":")[0]!.replace(/\.$/, ""), started);
  conv.setSubagentPolicy(id, { parentConversationId: PARAMOUNT, allowEdits: false, parentSystemInstructions: "", depth: 1, taskLabel: task });
  conv.appendMessages(id, [
    { role: "user", content: task, metadata: { startedAt: started, endedAt: started, model: MODEL, tokens: 0 } },
    { role: "assistant", content: [{ type: "text", text: report }], metadata: { startedAt: started, endedAt: done, model: MODEL, tokens: 220 } },
  ], { updatedAt: done });
}

// Subagents live in a "subagents" folder in his sidebar.
conv.createFolder("subagents", null, [SUB_FLIGHTS, SUB_DENTIST, SUB_MOCK].map(id => ({ type: "conversation", id })), false);

conv.markUnread(PARAMOUNT);
conv.flushAll();

const ids = { paramount: PARAMOUNT, subagents: [SUB_FLIGHTS, SUB_DENTIST, SUB_MOCK], others: [ANYCRAFT, CSCNOTES, STANDIN], variant, worktree, configDir, turns: turns.length };
writeFileSync(join(configDir, "ids.json"), JSON.stringify(ids, null, 2));
console.log(JSON.stringify(ids));
process.exit(0);
