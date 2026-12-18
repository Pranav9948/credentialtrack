# Stage 14.6: the learner page of the AI assistant

Built and tested on 2026-12-18, on this computer only, against the test database `credentialtrack_test`, with the fake test model. Amazon Bedrock was not called. Nothing is committed, pushed or deployed. **Waits for review before Stage 14.7.**

## What it does

- **Page** `/org/[slug]/assistant`, "Ask the assistant" in the organization menu for every active member (owner, admin, coordinator, assessor, learner).
- **Off by default:** without the switch, the page says so and shows no form. Owners, admins and coordinators get a link to the assistant settings; others are told to ask an owner or admin.
- **On:** a privacy note, the question field (300 characters, label, hint, counter), the questions left today and the time they start again, shown in the reader's own time zone.
- **Answer:** numbered statements, each linked to its source; sources show the material title and the page (PDF) or slide (PowerPoint), for example "Wound care handbook, slide 1". Only the title and page reach the browser: no material ids, storage keys, quotes or other text of the material.
- **Question sent to the AI:** after every question the model was given, the rebuilt question is shown, with the everyday words the privacy check left out, and a note that the rebuilding can change the wording or meaning. It is kept only in the page's memory: not in the address, browser storage, cookies, the database or any log. It is gone after a reload.
- **Clear states:** "Not found in your training material"; a separate refusal text for medical advice, patient details, certificates, personal information, confidential information, secrets, unclear questions and model refusals (the words that could not be checked are shown to the person who typed them); daily limit of the person or the organization with the local reset time; turned off; loading (busy region, status text, disabled button); not available; timeout after 40 seconds; network failure; session ended (sign-in link). Every failure state has "Try again", which asks the same question again.
- **Route** `POST /api/v1/orgs/[slug]/assistant/questions` (not a Server Action, whose arguments Next.js can print in development). The existing `apiRoute` wrapper checks the session, the same origin and the **active membership** before anything else; it never logs request bodies. The database then checks the membership, the switch, both daily limits and which approved material the person may open (Stage 14.5). A database that cannot be reached gives 503 "not available".

## Engine change

Stage 14.5 returned the rebuilt question only with an answer. Now every result after the model was asked carries it (not found, refused, unavailable), so the person always sees what the model got. The search now also says whether a number is a page or a slide (from the file type: PowerPoint gives "slide"). Nothing else changed in the engine.

## Files

| File                                                                                                                          | What                                                              |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [src/app/org/[slug]/assistant/page.tsx](../src/app/org/[slug]/assistant/page.tsx)                                             | New. Membership check, status                                     |
| [src/app/org/[slug]/assistant/assistant-view.tsx](../src/app/org/[slug]/assistant/assistant-view.tsx)                         | New. Page for each role, on and off                               |
| [src/app/org/[slug]/assistant/ask-form.tsx](../src/app/org/[slug]/assistant/ask-form.tsx)                                     | New. Form, request, all states                                    |
| [src/app/org/[slug]/assistant/format.ts](../src/app/org/[slug]/assistant/format.ts)                                           | New. Texts                                                        |
| [src/app/org/[slug]/assistant/error.tsx](../src/app/org/[slug]/assistant/error.tsx)                                           | New. Error page with Try again                                    |
| [src/app/api/v1/orgs/[slug]/assistant/questions/route.ts](../src/app/api/v1/orgs/[slug]/assistant/questions/route.ts)         | New. The route                                                    |
| [src/server/assistant/public-answer.ts](../src/server/assistant/public-answer.ts)                                             | New. What the browser may get                                     |
| [src/server/assistant/answer.ts](../src/server/assistant/answer.ts)                                                           | Changed. Rebuilt question on every result; page or slide          |
| [src/components/org-nav.tsx](../src/components/org-nav.tsx), [org-section-icons.tsx](../src/components/org-section-icons.tsx) | Changed. Menu entry and icon                                      |
| [tests/assistant/assistant-page.test.ts](../tests/assistant/assistant-page.test.ts)                                           | New. 33 tests without a database                                  |
| [tests/db/assistant-route.test.ts](../tests/db/assistant-route.test.ts)                                                       | New. 28 tests on the test database                                |
| tests/assistant/answering.test.ts, tests/db/assistant-engine.test.ts, tests/orgs/staff-nav.test.ts                            | Changed. Expect the rebuilt question; learners see the menu entry |

No new migration, no package, no permission change (the page uses the existing `org:view`). Migration 0059 is unchanged.

## Results

| Check                                   | Result                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| Full suite, one worker                  | **191 files, 3,900 passed, 0 failed, 0 skipped**                                     |
| Deliberate code breaks, Stage 14.6      | 28 of 28 caught (one only after a test was corrected, see below), all undone         |
| Deliberate code breaks, 14.5 again      | 25 of 26 caught, the same harmless one as before                                     |
| Browser, development server             | 85 of 86; the one failure is development-only behaviour, checked in production       |
| Browser, production build               | 10 of 10 (the log check re-read from the right file, see below)                      |
| TypeScript, formatting, migration check | Pass                                                                                 |
| Lint                                    | 0 errors, the 2 older warnings                                                       |
| Production build                        | Pass (temporary `cpus: 2`; `cpus: 4` ran out of memory; config restored and checked) |
| Database security fingerprint           | 12 of 12 unchanged; no leftover test data                                            |

### Browser checks (headless Chrome, synthetic sessions)

Development server (it allows the fake model):

- **Every role** (owner, admin, coordinator, assessor, learner): page opens, menu entry current, privacy note, 20 questions left. Each role's question is answered with "Infection control guide, page 3" (PDF); the coordinator also gets "Wound care handbook, slide 1" (PowerPoint), the rebuilt question is shown, and the count goes down. The page holds no ids, storage keys or other material text, and there were no console errors.
- **Access:** the coordinator gets the other program's material, while the learner gets "Not found" for it. A learner without an enrolment gets "Not found".
- **Other organizations:** organization B's material never answers in A. B's page and route are refused for A's members (404), and nothing is counted.
- **On and off:** the organization that was never switched on shows the off message, with the settings link only for staff. Switching off while the page is open gives "turned off", and nothing is counted.
- **Refusals:** medical, certificate, person and patient questions each get their own message.
- **Privacy:** the rebuilt question differs from the original. Browser storage, the address and cookies stay empty, a reload removes everything, and the database rows and the audit log hold no text.
- **States:** loading, answer after loading, focus moving to the result, server unavailable, "Try again" answering, network failure, timeout after 40 s, and session ended.
- **Limits:** 1 left, the 20th answered, then 0 left with the form closed and the local reset time shown. A 21st request is refused. 6 requests at once with 3 left give exactly 3 answers.
- **Input:** an empty question shows a message, and the field is limited to 300 characters.
- **Accessibility:** label, described-by, page language, one main heading, every control named, live region. Keyboard only (typing and Ctrl+Enter) works, and the source markers have names.
- **Layout:** phone 390 px light and dark, desktop dark: no sideways scrolling, button at least 44 px high.
- **Database down:** error page, then "Try again" works once the database is back.
- **Server log:** no question, rebuilt question, answer or title, and no AWS or Bedrock call.

One admin run hit a Windows "spawn UNKNOWN" error inside the development server (a worker process could not start, low memory). The repeat run passed for every role.

Not passed in development: the database-down page contained the database error text ("connect ECONNREFUSED" and the local port). That is the development-only debug data of Next.js. In the **production build** the same page contains no such details (checked).

Production build (it refuses the test model on purpose):

- Page for learner and owner, off state, phone layout, page source without ids or material text, and the database-down page without details, followed by a working "Try again".
- The test model is refused: "not available", nothing counted, and a log line without values.
- The production server's output went to a different file than the check script read on the first try; the same check on the right output passed: only "API request", "model settings are wrong" and "database connection lost", no question text, no AWS.
- The browser request from port 3100 was refused by the same-origin check, because the build is fixed to the configured address (port 3000). That is correct behaviour.

### Code breaks

Caught:

- **Route:** staff permission instead of membership; organization not required; question logged; answer logged; raw engine result returned (with IDs and quotes); outage not mapped to 503; status missing.
- **Public answer:** IDs, quotes or unknown fields passed on; page dropped; slides shown as pages; rebuilt question dropped. Engine: rebuilt question missing after "not found". Search: slides not recognised.
- **Form:** question stored in the browser; form not closed at 0; rebuilt question hidden; no link to the source; words not shown; no length limit.
- **View:** form shown when off; settings link for everyone; privacy note missing.
- **Format:** page missing from the source label; generic medical refusal title.
- **Menu:** learners cannot see the entry.
- **Service:** empty question counted.

The generic medical title was missed at first, because the test compared that title with itself. A fixed check was added, and now it is caught.

## Limits

- The test model only repeats sentences. Real answer quality needs Bedrock (Stage 14.9).
- Privacy screening lowers the risk but does **not** guarantee privacy.
- The rebuilt question passes through the browser's memory and the HTTPS response. It is never stored, but a browser extension or a screen recording on the learner's own device could see it, as it could see the question being typed.
- The menu entry is shown to every member, also while the assistant is off. The page then explains that it is off.
- "Slide" is chosen from the file type (PowerPoint). It depends on the reader storing slide numbers in the page field, as it does today. Word files have no page numbers, so only the title is shown.
- The 40-second timeout of the page is a little longer than the server's 25 seconds for the model. A question that timed out on the page may still have been counted. The page says so.
- Browser checks of the answer flow used the development server, because production refuses the test model on purpose. The production build was checked for everything that does not need an answer.
